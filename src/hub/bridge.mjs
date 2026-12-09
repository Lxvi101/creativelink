// Figma bridge: the hub side of the plugin protocol (docs/ARCHITECTURE.md, "Figma bridge protocol").
// One active plugin connection (the newest wins), id-matched requests with timeouts, `command` -> transfer.
import { EventEmitter } from "node:events";
import { creativelinkError, PLUGIN_HINT } from "../transfer.mjs";

export const PROTOCOL_VERSION = "1.0.3";
const PING_MS = 20_000;

/**
 * Events: "change" (plugin connected/disconnected/renamed), "log" (text).
 * @param {object} o
 * @param {(msg: object) => Promise<object>} o.runCommand  runs a plugin `command` (a transfer) and returns its result
 * @param {(msg: object) => Promise<object>} [o.runSwitch] brings `msg.to` to the front (`action: "switch"`)
 * @param {() => object} o.getApps                         the current apps object, sent on connect
 */
export class FigmaBridge extends EventEmitter {
  constructor({ runCommand, runSwitch, getApps = () => ({}), timeoutMs = 120_000, pingMs = PING_MS } = {}) {
    super();
    this.runCommand = runCommand;
    this.runSwitch = runSwitch;
    this.getApps = getApps;
    this.timeoutMs = timeoutMs;
    this.clients = new Set();
    this.active = null;
    this.pending = new Map();
    this.seq = 0;
    this.pingTimer = setInterval(() => this._heartbeat(), pingMs);
    this.pingTimer.unref?.();
  }

  get connected() {
    return !!this.active;
  }

  /** { connected, name, version } of the active plugin. */
  get info() {
    const a = this.active;
    return { connected: !!a, name: a ? a.info.name : null, version: a ? a.info.version : null };
  }

  /** Take over a freshly accepted WebSocket. */
  attach(ws) {
    ws.info = { name: null, version: null };
    ws.alive = true;
    this.clients.add(ws);
    ws.on("pong", () => (ws.alive = true));
    ws.on("message", (data, isBinary) => {
      ws.alive = true;
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        this._send(ws, { type: "status", level: "error", text: "CreativeLink hub: message is not JSON" });
        return;
      }
      this._onMessage(ws, msg);
    });
    ws.on("close", () => {
      this.clients.delete(ws);
      this._rejectPending(ws, "DISCONNECTED", "The Figma plugin disconnected.");
      if (this.active === ws) {
        this.active = null;
        this.emit("log", "Figma plugin disconnected");
        this.emit("change");
      }
    });
  }

  /**
   * Send `{type: "request", id, op, ...payload}` to the active plugin and wait for its `response`.
   * Rejects with code NOT_CONNECTED, TIMEOUT, DISCONNECTED or the plugin's own error code.
   */
  request(op, payload = {}, { timeoutMs = this.timeoutMs } = {}) {
    const ws = this.active;
    if (!ws) return Promise.reject(creativelinkError("NOT_CONNECTED", `Figma isn't connected. ${PLUGIN_HINT}.`));
    const id = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(creativelinkError("TIMEOUT", `Figma didn't answer within ${Math.round(timeoutMs / 1000)} s (${op}).`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, ws, op });
      ws.send(JSON.stringify({ ...payload, type: "request", id, op }), (err) => {
        if (!err || !this.pending.has(id)) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(creativelinkError("DISCONNECTED", `Couldn't send to Figma: ${err.message}`));
      });
    });
  }

  /** Send a message to every connected socket (plugin and observers). */
  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.clients) ws.send(text);
  }

  status(level, text) {
    this.broadcast({ type: "status", level, text });
  }

  sendApps(apps = this.getApps()) {
    this.broadcast({ type: "apps", apps });
  }

  close() {
    clearInterval(this.pingTimer);
    for (const ws of this.clients) ws.close(1001, "CreativeLink hub stopped");
    for (const ws of this.clients) this._rejectPending(ws, "DISCONNECTED", "The CreativeLink hub stopped.");
  }

  // ---- internals -------------------------------------------------------------

  _send(ws, msg) {
    ws.send(JSON.stringify(msg));
  }

  _onMessage(ws, msg) {
    switch (msg && msg.type) {
      case "hello":
        return this._onHello(ws, msg);
      case "response":
        return this._onResponse(ws, msg);
      case "command":
        return this._onCommand(ws, msg);
      case "ping":
        return this._send(ws, { type: "pong" });
      default:
        this._send(ws, { type: "status", level: "warn", text: `CreativeLink hub: unknown message type "${msg && msg.type}"` });
    }
  }

  _onHello(ws, msg) {
    ws.info = { name: msg.name == null ? null : String(msg.name), version: msg.version == null ? null : String(msg.version) };
    this._send(ws, { type: "welcome", version: PROTOCOL_VERSION });
    if ((msg.app || "figma") === "figma") {
      const previous = this.active;
      this.active = ws;
      if (previous && previous !== ws) {
        this._rejectPending(previous, "DISCONNECTED", "Another Figma window connected to CreativeLink.");
        previous.close(4000, "Replaced by a newer Figma connection");
      }
      this.emit("log", `Figma plugin connected${ws.info.name ? ` (${ws.info.name})` : ""}`);
      this.emit("change");
    }
    this._send(ws, { type: "apps", apps: this.getApps() });
  }

  _onResponse(ws, msg) {
    const p = this.pending.get(msg.id);
    if (!p || p.ws !== ws) return; // late answer after a timeout, or from a replaced connection
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else {
      const err = msg.error || {};
      p.reject(creativelinkError(err.code || "FIGMA_ERROR", err.message || `Figma couldn't ${p.op}.`));
    }
  }

  async _onCommand(ws, msg) {
    const reply = (body) => ws.readyState === 1 && this._send(ws, { type: "result", id: msg.id, ...body });
    const run = msg.action === "transfer" ? this.runCommand : msg.action === "switch" ? this.runSwitch : null;
    if (!run) {
      return reply({ ok: false, error: { code: "BAD_ARGS", message: `Unknown action "${msg.action}"` }, warnings: [] });
    }
    try {
      const r = await run(msg);
      reply({ ok: true, summary: r.summary, created: r.created, warnings: r.warnings || [] });
    } catch (e) {
      reply({ ok: false, error: { code: e.code || "ERROR", message: e.message }, warnings: [] });
    }
  }

  _rejectPending(ws, code, message) {
    for (const [id, p] of this.pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(creativelinkError(code, message));
    }
  }

  _heartbeat() {
    for (const ws of this.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }
}
