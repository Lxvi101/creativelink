// Dependency-free RFC 6455 WebSocket server for node:http "upgrade" events.
// Server side only: client frames must be masked, server frames never are. No extensions.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { endianness } from "node:os";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_PAYLOAD = 256 * 1024 * 1024;
const CLOSE_TIMEOUT_MS = 5000;
const EMPTY = Buffer.alloc(0);
const LE = endianness() === "LE";

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
export const CONNECTING = 0;
export const OPEN = 1;
export const CLOSING = 2;
export const CLOSED = 3;

// parser states
const HEADER = 0;
const LEN16 = 1;
const LEN64 = 2;
const MASK = 3;
const DATA = 4;

export function acceptKey(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

class FrameError extends Error {
  constructor(code, message) {
    super(message);
    this.closeCode = code;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function validCloseCode(code) {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** XOR the payload with the 4-byte mask in place, a word at a time for large payloads. */
function unmask(buf, mask) {
  const n = buf.length;
  let i = 0;
  if (n >= 32) {
    const lead = (4 - (buf.byteOffset & 3)) & 3;
    for (; i < lead; i++) buf[i] ^= mask[i & 3];
    const words = (n - lead) >>> 2;
    const b0 = mask[lead & 3],
      b1 = mask[(lead + 1) & 3],
      b2 = mask[(lead + 2) & 3],
      b3 = mask[(lead + 3) & 3];
    const m = LE ? b0 | (b1 << 8) | (b2 << 16) | (b3 << 24) : (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset + lead, words);
    for (let w = 0; w < words; w++) u32[w] ^= m;
    i = lead + words * 4;
  }
  for (; i < n; i++) buf[i] ^= mask[i & 3];
}

/**
 * One server-side WebSocket connection.
 * Events: "message" (data: string | Buffer, isBinary), "ping" (Buffer), "pong" (Buffer), "close" (code, reason), "error".
 */
export class WebSocket extends EventEmitter {
  constructor(socket, { maxPayload = MAX_PAYLOAD } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.readyState = OPEN;
    this._chunks = [];
    this._buffered = 0;
    this._state = HEADER;
    this._frame = null;
    this._fragments = [];
    this._fragLength = 0;
    this._fragOpcode = 0;
    this._closeSent = false;
    this._closeCode = 1006;
    this._closeReason = "";
    this._closeTimer = null;
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("end", () => {
      // peer half-closed without a close frame
      if (!socket.destroyed) socket.end();
    });
    socket.on("error", (e) => {
      if (this.listenerCount("error")) this.emit("error", e);
    });
    socket.on("close", () => this._onSocketClose());
  }

  /** Bytes queued in the socket and not yet handed to the OS. */
  get bufferedAmount() {
    return this.socket.writableLength;
  }

  /** Send a text (string) or binary (Buffer/ArrayBuffer/view) message. cb(err) fires once it is flushed. */
  send(data, cb) {
    if (this.readyState !== OPEN) {
      if (cb) process.nextTick(cb, new Error("WebSocket is not open"));
      return false;
    }
    let opcode = OP.BINARY;
    let payload;
    if (typeof data === "string") {
      opcode = OP.TEXT;
      payload = Buffer.from(data, "utf8");
    } else if (Buffer.isBuffer(data)) payload = data;
    else if (data instanceof ArrayBuffer) payload = Buffer.from(data);
    else if (ArrayBuffer.isView(data)) payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else throw new TypeError("send() takes a string or binary data");
    return this._sendFrame(opcode, payload, cb);
  }

  /** Promise form of send(): resolves when the message is flushed, so awaiting callers never overfill the socket. */
  sendAsync(data) {
    return new Promise((resolve, reject) => this.send(data, (err) => (err ? reject(err) : resolve())));
  }

  ping(data = EMPTY) {
    if (this.readyState !== OPEN) return false;
    const payload = typeof data === "string" ? Buffer.from(data) : data;
    if (payload.length > 125) throw new RangeError("ping payload is limited to 125 bytes");
    return this._sendFrame(OP.PING, payload);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === CLOSED || this.readyState === CLOSING) return;
    this._sendClose(code, reason);
    this.readyState = CLOSING;
    this._closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
    this._closeTimer.unref?.();
  }

  terminate() {
    this.readyState = CLOSING;
    this.socket.destroy();
  }

  // ---- sending -------------------------------------------------------------

  _sendFrame(opcode, payload, cb) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[1] = 127;
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }
    header[0] = 0x80 | opcode;
    const s = this.socket;
    if (s.destroyed || !s.writable) {
      if (cb) process.nextTick(cb, new Error("socket closed"));
      return false;
    }
    if (len < 16384) return s.write(len ? Buffer.concat([header, payload]) : header, cb);
    // large payloads: no copy, header and body go out together
    s.cork();
    s.write(header);
    const ok = s.write(payload, cb);
    s.uncork();
    return ok;
  }

  _sendClose(code, reason) {
    if (this._closeSent) return;
    this._closeSent = true;
    let payload = EMPTY;
    if (code !== undefined && code !== 1005) {
      const r = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
      payload = Buffer.allocUnsafe(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
    }
    this._sendFrame(OP.CLOSE, payload);
  }

  // ---- receiving -----------------------------------------------------------

  _onData(chunk) {
    if (this.readyState === CLOSED) return;
    this._chunks.push(chunk);
    this._buffered += chunk.length;
    try {
      this._parse();
    } catch (e) {
      if (!(e instanceof FrameError)) throw e;
      this._fail(e.closeCode, e.message);
    }
  }

  _take(n) {
    if (n === 0) return EMPTY;
    const first = this._chunks[0];
    if (n === first.length) {
      this._buffered -= n;
      return this._chunks.shift();
    }
    if (n < first.length) {
      this._chunks[0] = first.subarray(n);
      this._buffered -= n;
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this._chunks[0];
      const k = Math.min(c.length, n - off);
      c.copy(out, off, 0, k);
      off += k;
      if (k === c.length) this._chunks.shift();
      else this._chunks[0] = c.subarray(k);
    }
    this._buffered -= n;
    return out;
  }

  _parse() {
    for (;;) {
      if (this.readyState === CLOSED || this._halted) return;
      if (this._state === HEADER) {
        if (this._buffered < 2) return;
        const h = this._take(2);
        const fin = (h[0] & 0x80) !== 0;
        const opcode = h[0] & 0x0f;
        if (h[0] & 0x70) throw new FrameError(1002, "reserved bits set");
        if (!(h[1] & 0x80)) throw new FrameError(1002, "client frames must be masked");
        const len7 = h[1] & 0x7f;
        if (opcode >= 0x8) {
          if (opcode > OP.PONG) throw new FrameError(1002, `unknown opcode ${opcode}`);
          if (!fin) throw new FrameError(1002, "fragmented control frame");
          if (len7 > 125) throw new FrameError(1002, "control frame too long");
        } else if (opcode > OP.BINARY) {
          throw new FrameError(1002, `unknown opcode ${opcode}`);
        } else if (opcode === OP.CONT && !this._fragOpcode) {
          throw new FrameError(1002, "continuation frame without a message");
        } else if (opcode !== OP.CONT && this._fragOpcode) {
          throw new FrameError(1002, "new message before the previous one finished");
        }
        this._frame = { fin, opcode, length: len7, mask: null };
        this._state = len7 === 126 ? LEN16 : len7 === 127 ? LEN64 : MASK;
      }
      if (this._state === LEN16) {
        if (this._buffered < 2) return;
        this._frame.length = this._take(2).readUInt16BE(0);
        this._state = MASK;
      }
      if (this._state === LEN64) {
        if (this._buffered < 8) return;
        const b = this._take(8);
        const hi = b.readUInt32BE(0);
        if (hi & 0x80000000) throw new FrameError(1002, "invalid 64-bit length");
        if (hi > 0x1fffff) throw new FrameError(1009, "message too big");
        this._frame.length = hi * 0x100000000 + b.readUInt32BE(4);
        this._state = MASK;
      }
      if (this._state === MASK) {
        const f = this._frame;
        if (f.opcode < 0x8 && this._fragLength + f.length > this.maxPayload) {
          throw new FrameError(1009, `message exceeds ${this.maxPayload} bytes`);
        }
        if (this._buffered < 4) return;
        f.mask = this._take(4);
        this._state = DATA;
      }
      if (this._state === DATA) {
        const f = this._frame;
        if (this._buffered < f.length) return;
        const payload = this._take(f.length);
        if (payload.length) unmask(payload, f.mask);
        this._state = HEADER;
        this._frame = null;
        this._onFrame(f, payload);
      }
    }
  }

  _onFrame(f, payload) {
    switch (f.opcode) {
      case OP.TEXT:
      case OP.BINARY:
      case OP.CONT: {
        if (f.opcode !== OP.CONT) this._fragOpcode = f.opcode;
        if (f.fin && this._fragments.length === 0) return this._deliver(this._fragOpcode, payload);
        this._fragments.push(payload);
        this._fragLength += payload.length;
        if (!f.fin) return;
        const whole = Buffer.concat(this._fragments, this._fragLength);
        return this._deliver(this._fragOpcode, whole);
      }
      case OP.CLOSE: {
        let code = 1005;
        let reason = "";
        if (payload.length === 1) throw new FrameError(1002, "invalid close payload");
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          if (!validCloseCode(code)) throw new FrameError(1002, `invalid close code ${code}`);
          try {
            reason = utf8.decode(payload.subarray(2));
          } catch {
            throw new FrameError(1007, "invalid UTF-8 in close reason");
          }
        }
        this._halted = true;
        this._closeCode = code;
        this._closeReason = reason;
        if (!this._closeSent) this._sendClose(code === 1005 ? 1000 : code, "");
        this.readyState = CLOSING;
        // the server closes the TCP connection first (RFC 6455 §7.1.1)
        this.socket.end();
        if (!this._closeTimer) {
          this._closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
          this._closeTimer.unref?.();
        }
        return;
      }
      case OP.PING:
        if (this.readyState === OPEN) this._sendFrame(OP.PONG, payload);
        this.emit("ping", payload);
        return;
      case OP.PONG:
        this.emit("pong", payload);
        return;
    }
  }

  _deliver(opcode, data) {
    this._fragments = [];
    this._fragLength = 0;
    this._fragOpcode = 0;
    if (opcode === OP.TEXT) {
      let text;
      try {
        text = utf8.decode(data);
      } catch {
        throw new FrameError(1007, "invalid UTF-8 in text message");
      }
      this.emit("message", text, false);
    } else {
      this.emit("message", data, true);
    }
  }

  _fail(code, reason) {
    if (this.readyState === CLOSED) return;
    this._closeCode = code;
    this._closeReason = reason;
    this._chunks = [];
    this._buffered = 0;
    this._sendClose(code, reason);
    this.readyState = CLOSING;
    this._halted = true; // stop parsing
    this.socket.end();
    if (!this._closeTimer) {
      this._closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
      this._closeTimer.unref?.();
    }
  }

  _onSocketClose() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    clearTimeout(this._closeTimer);
    this._chunks = [];
    this._fragments = [];
    this.emit("close", this._closeCode, this._closeReason);
  }
}

/**
 * Accepts upgrade requests and emits "connection" (ws, req).
 *   server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head));
 */
export class WebSocketServer extends EventEmitter {
  constructor({ maxPayload = MAX_PAYLOAD } = {}) {
    super();
    this.maxPayload = maxPayload;
    this.clients = new Set();
  }

  handleUpgrade(req, socket, head) {
    const reject = (status, text, extra = "") => {
      socket.end(
        `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\n${extra}` +
          `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
      );
      return null;
    };
    const key = req.headers["sec-websocket-key"];
    if (req.method !== "GET") return reject(405, "Method Not Allowed");
    if (String(req.headers.upgrade || "").toLowerCase() !== "websocket") return reject(400, "Bad Request");
    if (!/(^|,)\s*upgrade\s*(,|$)/i.test(String(req.headers.connection || ""))) return reject(400, "Bad Request");
    if (req.headers["sec-websocket-version"] !== "13") return reject(426, "Upgrade Required", "Sec-WebSocket-Version: 13\r\n");
    if (!key || Buffer.from(key, "base64").length !== 16) return reject(400, "Bad Request");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    const ws = new WebSocket(socket, { maxPayload: this.maxPayload });
    this.clients.add(ws);
    ws.on("close", () => this.clients.delete(ws));
    this.emit("connection", ws, req);
    // bytes that arrived with the handshake belong to the first frames
    if (head && head.length) ws._onData(Buffer.from(head));
    return ws;
  }

  close(code = 1001, reason = "Server shutting down") {
    for (const ws of this.clients) ws.close(code, reason);
  }
}
