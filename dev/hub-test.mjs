// Hub, bridge, WebSocket and transfer-engine tests. No Adobe app or Figma is touched: engines are stubs.
// Run: node dev/hub-test.mjs   (Node 22+, for the global WebSocket client)
import "./test-env.mjs"; // hermetic settings (XDG_CONFIG_HOME in a temp dir)
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "../src/hub/ws.mjs";
import { startHub } from "../src/hub/server.mjs";
import {
  transfer,
  upgradeDocument,
  inlineImages,
  outlineImages,
  persistAssets,
  normalizeOptions,
  supports,
} from "../src/transfer.mjs";

if (typeof WebSocket !== "function") {
  console.error("These tests need Node 22+ (global WebSocket).");
  process.exit(1);
}

const TEST_PORT = 61899;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"); // fake PNG bytes are enough for transport tests
const tmp = (p = "creativelink-test-") => mkdtempSync(join(tmpdir(), p));

// ---- helpers ------------------------------------------------------------------------

function wsOpen(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(e.error || new Error("ws error"));
  });
}

function nextMessage(ws) {
  return new Promise((resolve) => ws.addEventListener("message", (ev) => resolve(ev.data), { once: true }));
}

function waitFor(cond, ms = 3000, label = "condition") {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const v = cond();
      if (v) return resolve(v);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/** Raw TCP client for frames the WebSocket API can't produce (fragments, unmasked, oversized, bad UTF-8). */
async function rawClient(port, path = "/ws", extraHeaders = "") {
  const sock = connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const key = randomBytes(16).toString("base64");
  sock.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
  );
  let buf = Buffer.alloc(0);
  const frames = [];
  let handshake = null;
  let ended = false;
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (!handshake) {
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      handshake = buf.subarray(0, i).toString();
      buf = buf.subarray(i + 4);
    }
    for (;;) {
      if (buf.length < 2) break;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) break;
      frames.push({ fin: !!(buf[0] & 0x80), opcode: buf[0] & 0x0f, payload: buf.subarray(off, off + len) });
      buf = buf.subarray(off + len);
    }
  });
  sock.on("close", () => (ended = true));
  await waitFor(() => handshake, 2000, "handshake");
  return {
    sock,
    frames,
    get handshake() {
      return handshake;
    },
    get ended() {
      return ended;
    },
    frame(opcode, payload, { fin = true, mask = true } = {}) {
      const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      const len = p.length;
      const head = [];
      head.push((fin ? 0x80 : 0) | opcode);
      let ext = Buffer.alloc(0);
      if (len < 126) head.push((mask ? 0x80 : 0) | len);
      else if (len < 65536) {
        head.push((mask ? 0x80 : 0) | 126);
        ext = Buffer.alloc(2);
        ext.writeUInt16BE(len);
      } else {
        head.push((mask ? 0x80 : 0) | 127);
        ext = Buffer.alloc(8);
        ext.writeBigUInt64BE(BigInt(len));
      }
      if (!mask) return Buffer.concat([Buffer.from(head), ext, p]);
      const key = randomBytes(4);
      const body = Buffer.from(p);
      for (let i = 0; i < body.length; i++) body[i] ^= key[i & 3];
      return Buffer.concat([Buffer.from(head), ext, key, body]);
    },
    send(opcode, payload, opts) {
      sock.write(this.frame(opcode, payload, opts));
    },
    closeFrame() {
      return frames.find((f) => f.opcode === 8);
    },
  };
}

function httpCall(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: { ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

/** A fake Figma plugin: says hello, records messages, answers requests with handlers[op](msg). */
async function fakePlugin(port, name = "Test file", handlers = {}) {
  const ws = await wsOpen(`ws://127.0.0.1:${port}/ws`);
  const inbox = [];
  const closed = new Promise((r) => ws.addEventListener("close", (ev) => r({ code: ev.code, reason: ev.reason })));
  ws.addEventListener("message", async (ev) => {
    const m = JSON.parse(ev.data);
    inbox.push(m);
    if (m.type === "request" && handlers[m.op]) {
      const answer = await handlers[m.op](m);
      if (answer !== undefined) ws.send(JSON.stringify({ type: "response", id: m.id, ...answer }));
    }
  });
  ws.send(JSON.stringify({ type: "hello", app: "figma", name, version: "1.0.3" }));
  await waitFor(() => inbox.find((m) => m.type === "welcome"), 2000, "welcome");
  return {
    ws,
    inbox,
    closed,
    next: (pred, ms) => waitFor(() => inbox.find(pred), ms, "plugin message"),
    send: (obj) => ws.send(JSON.stringify(obj)),
    close: () => ws.close(),
  };
}

/** Stub ExtendScript runner: records calls; `scripts[name](args, workDir)` returns the result. */
function stubEngines(scripts) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const runScript = async (app, script, args, workDir) => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      calls.push({ app, script, args, workDir });
      const fn = scripts[script];
      if (!fn) {
        const e = new Error(`no stub for ${script}`);
        e.code = "SCRIPT_ERROR";
        throw e;
      }
      return await fn(args, workDir);
    } finally {
      active--;
    }
  };
  return {
    runScript,
    calls,
    get maxActive() {
      return maxActive;
    },
  };
}

function v1Doc(workDir) {
  const img = join(workDir, "ai-1.png");
  writeFileSync(img, PNG);
  return {
    format: "creativelink/1",
    source: "illustrator",
    unit: "pt",
    document: "poster.ai",
    artboard: { name: "Artboard 1", width: 200, height: 100 },
    warnings: ["reader warning"],
    nodes: [
      { kind: "shape", name: "box", subpaths: [], fill: { type: "solid", rgb: [255, 0, 0], opacity: 1 }, stroke: null },
      {
        kind: "group",
        name: "g",
        children: [
          { kind: "group", name: "inner", children: [{ kind: "image", name: "pic", file: img, x: 0, y: 0, width: 10, height: 10 }] },
          { kind: "text", name: "t", text: "Hi", runs: [] },
        ],
      },
    ],
  };
}

// ---- WebSocket framing ------------------------------------------------------------------

describe("ws.mjs framing", () => {
  let server, wss, port;
  const serverSockets = [];
  before(async () => {
    server = createServer((req, res) => res.end("http"));
    wss = new WebSocketServer({ maxPayload: 32 * 1024 * 1024 });
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.on("message", (data, isBinary) => {
        if (!isBinary && data === "__big__") return ws.send("x".repeat(17 * 1024 * 1024 + 5));
        ws.send(data);
      });
    });
    server.on("upgrade", (req, sock, head) => wss.handleUpgrade(req, sock, head));
    await new Promise((r) => server.listen(TEST_PORT, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  });

  test("text echo across 7-bit, 16-bit and 64-bit lengths (up to > 16 MB)", async () => {
    const ws = await wsOpen(`ws://127.0.0.1:${port}/`);
    for (const size of [0, 1, 125, 126, 1000, 65535, 65536, 70 * 1024, 17 * 1024 * 1024 + 3]) {
      const text = "é" + "a".repeat(Math.max(0, size - 2)); // multi-byte UTF-8 at the start
      const got = nextMessage(ws);
      ws.send(text);
      const echo = await got;
      assert.equal(echo.length, text.length, `size ${size}`);
      assert.equal(echo, text, `size ${size}`);
    }
    ws.close();
  });

  test("binary echo (70 KB random)", async () => {
    const ws = await wsOpen(`ws://127.0.0.1:${port}/`);
    const data = randomBytes(70 * 1024);
    const got = nextMessage(ws);
    ws.send(data);
    assert.deepEqual(Buffer.from(await got), data);
    ws.close();
  });

  test("server-initiated message over 16 MB", async () => {
    const ws = await wsOpen(`ws://127.0.0.1:${port}/`);
    const got = nextMessage(ws);
    ws.send("__big__");
    const big = await got;
    assert.equal(big.length, 17 * 1024 * 1024 + 5);
    ws.close();
  });

  test("fragmented text with a ping between fragments, byte-by-byte delivery", async () => {
    const c = await rawClient(port, "/");
    assert.match(c.handshake, /^HTTP\/1\.1 101/);
    const bytes = Buffer.concat([
      c.frame(1, "Hel", { fin: false }),
      c.frame(9, "are you there"),
      c.frame(0, "lo, ", { fin: false }),
      c.frame(0, "wörld", { fin: true }),
    ]);
    for (const b of bytes) c.sock.write(Buffer.from([b])); // worst-case TCP chunking
    await waitFor(() => c.frames.filter((f) => f.opcode === 1).length === 1 && c.frames.find((f) => f.opcode === 10));
    const pong = c.frames.find((f) => f.opcode === 10);
    assert.equal(pong.payload.toString(), "are you there");
    assert.equal(c.frames.find((f) => f.opcode === 1).payload.toString(), "Hello, wörld");
    c.sock.destroy();
  });

  test("fragmented binary message over 64 KB with 64-bit-length fragments", async () => {
    const c = await rawClient(port, "/");
    const data = randomBytes(200 * 1024);
    c.send(2, data.subarray(0, 70000), { fin: false });
    c.send(0, data.subarray(70000, 140000), { fin: false });
    c.send(0, data.subarray(140000), { fin: true });
    await waitFor(() => c.frames.find((f) => f.opcode === 2));
    assert.deepEqual(c.frames.find((f) => f.opcode === 2).payload, data);
    c.sock.destroy();
  });

  test("server ping gets a pong from the client", async () => {
    const ws = await wsOpen(`ws://127.0.0.1:${port}/`);
    await waitFor(() => serverSockets.length);
    const server = serverSockets[serverSockets.length - 1];
    const pong = new Promise((r) => server.once("pong", r));
    server.ping("hb");
    assert.equal((await pong).toString(), "hb");
    ws.close();
  });

  test("close handshake echoes the code", async () => {
    const c = await rawClient(port, "/");
    const code = Buffer.alloc(2);
    code.writeUInt16BE(1000);
    c.send(8, Buffer.concat([code, Buffer.from("bye")]));
    await waitFor(() => c.closeFrame() && c.ended);
    assert.equal(c.closeFrame().payload.readUInt16BE(0), 1000);
  });

  test("protocol errors close with the right code", async () => {
    const cases = [
      ["unmasked frame", (c) => c.send(1, "x", { mask: false }), 1002],
      ["continuation without start", (c) => c.send(0, "x"), 1002],
      ["invalid UTF-8", (c) => c.send(1, Buffer.from([0xc3, 0x28])), 1007],
      ["unknown opcode", (c) => c.send(3, "x"), 1002],
      ["fragmented ping", (c) => c.send(9, "x", { fin: false }), 1002],
    ];
    for (const [label, act, expected] of cases) {
      const c = await rawClient(port, "/");
      act(c);
      await waitFor(() => c.closeFrame(), 2000, label);
      assert.equal(c.closeFrame().payload.readUInt16BE(0), expected, label);
      c.sock.destroy();
    }
  });

  test("message cap closes with 1009 before buffering the payload", async () => {
    const small = new WebSocketServer({ maxPayload: 1024 });
    const s2 = createServer();
    s2.on("upgrade", (req, sock, head) => small.handleUpgrade(req, sock, head));
    await new Promise((r) => s2.listen(0, "127.0.0.1", r));
    const c = await rawClient(s2.address().port, "/");
    c.send(1, "a".repeat(600), { fin: false });
    c.send(0, "a".repeat(600), { fin: true }); // 1200 > 1024 across fragments
    await waitFor(() => c.closeFrame());
    assert.equal(c.closeFrame().payload.readUInt16BE(0), 1009);
    c.sock.destroy();
    for (const ws of small.clients) ws.terminate();
    await new Promise((r) => s2.close(r));
  });

  test("bad handshakes are refused", async () => {
    const res = await httpCall(port, "GET", "/", undefined, { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13" });
    assert.equal(res.status, 400); // no key
    const res2 = await httpCall(port, "GET", "/", undefined, {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "8",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    });
    assert.equal(res2.status, 426);
  });

  test("sendAsync resolves after flushing (backpressure-friendly)", async () => {
    const ws = await wsOpen(`ws://127.0.0.1:${port}/`);
    await waitFor(() => serverSockets.length);
    const server = serverSockets[serverSockets.length - 1];
    let received = 0;
    ws.onmessage = (ev) => (received += ev.data.byteLength ?? ev.data.length);
    const chunk = Buffer.alloc(4 * 1024 * 1024, 1);
    for (let i = 0; i < 8; i++) await server.sendAsync(chunk);
    assert.equal(server.bufferedAmount, 0);
    await waitFor(() => received === 8 * chunk.length, 5000, "32 MB delivered");
    ws.close();
  });
});

// ---- transfer engine ------------------------------------------------------------------

describe("transfer engine", () => {
  test("v1 -> v2 upgrade turns fill/stroke into arrays", () => {
    const d = upgradeDocument(v1Doc(tmp()));
    assert.equal(d.format, "creativelink/2");
    assert.equal(d.kind, "layers");
    assert.deepEqual(d.nodes[0].fills, [{ type: "solid", rgb: [255, 0, 0], opacity: 1 }]);
    assert.deepEqual(d.nodes[0].strokes, []);
    assert.equal("fill" in d.nodes[0], false);
    assert.equal("stroke" in d.nodes[0], false);
    assert.equal("fills" in d.nodes[1].children[1], false, "text nodes don't get paint arrays");
    const v2 = { format: "creativelink/2", kind: "guides", guides: [] };
    assert.deepEqual(upgradeDocument(structuredClone(v2)), v2);
  });

  test("images inline (file -> data/ext) and outline (data/ext -> file) at any depth", () => {
    const work = tmp();
    const doc = upgradeDocument(v1Doc(work));
    const seqDir = join(work, "seq");
    mkdirSync(seqDir);
    const frames = [1, 2, 3].map((i) => {
      const f = join(seqDir, `f_000${i}.png`);
      writeFileSync(f, Buffer.concat([PNG, Buffer.from([i])]));
      return f;
    });
    doc.nodes.push({ kind: "group", name: "deep", children: [{ kind: "sequence", name: "seq", files: frames, frameRate: 24 }] });
    const warnings = [];
    inlineImages(doc, warnings);
    const img = doc.nodes[1].children[0].children[0];
    assert.equal(img.file, undefined);
    assert.equal(img.ext, "png");
    assert.deepEqual(Buffer.from(img.data, "base64"), PNG);
    const seq = doc.nodes[2].children[0];
    assert.equal(seq.files, undefined);
    assert.equal(seq.frameCount, 3);
    assert.deepEqual(Buffer.from(seq.data, "base64"), Buffer.concat([PNG, Buffer.from([1])]));
    assert.deepEqual(warnings, []);

    // and back again, as a Figma read would arrive
    const out = tmp();
    seq.frames = [{ data: seq.data, ext: "png" }, { data: "data:image/png;base64," + PNG.toString("base64"), ext: "png" }];
    delete seq.data;
    img.ext = "JPG";
    outlineImages(doc, out, warnings);
    assert.ok(img.file.startsWith(out) && img.file.endsWith(".jpg"));
    assert.deepEqual(readFileSync(img.file), PNG);
    assert.equal(img.data, undefined);
    assert.equal(seq.files.length, 2);
    assert.deepEqual(readFileSync(seq.files[1]), PNG);
    assert.equal(seq.frames, undefined);
  });

  test("missing image files become warnings, not crashes", () => {
    const doc = { format: "creativelink/2", kind: "layers", nodes: [{ kind: "image", name: "gone", file: "/nonexistent/x.png" }] };
    const warnings = [];
    inlineImages(doc, warnings);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /gone/);
  });

  test("persistAssets copies work-dir images for After Effects and keeps outside paths", () => {
    const work = tmp();
    const assets = tmp("creativelink-assets-");
    const inside = join(work, "a.png");
    writeFileSync(inside, PNG);
    mkdirSync(join(work, "seq"));
    writeFileSync(join(work, "seq", "f_0001.png"), PNG);
    const doc = {
      kind: "layers",
      nodes: [
        { kind: "image", file: inside },
        { kind: "image", file: "/elsewhere/b.png" },
        { kind: "group", children: [{ kind: "sequence", files: [join(work, "seq", "f_0001.png")] }] },
      ],
    };
    const dest = persistAssets(doc, work, assets, "ai2ae");
    assert.ok(dest.startsWith(assets));
    assert.ok(doc.nodes[0].file.startsWith(dest) && existsSync(doc.nodes[0].file));
    assert.equal(doc.nodes[1].file, "/elsewhere/b.png");
    assert.ok(doc.nodes[2].children[0].files[0].startsWith(join(dest, "seq")));
    assert.equal(persistAssets({ nodes: [] }, work, assets), null);
  });

  test("options: defaults, aliases and rejections", () => {
    assert.equal(normalizeOptions({ from: "ai", to: "ps" }).mode, "physical");
    assert.equal(normalizeOptions({ from: "ai", to: "ae" }).mode, "pixel");
    assert.equal(normalizeOptions({ from: "figma", to: "ps" }).mode, "pixel");
    assert.equal(normalizeOptions({ from: "ai", to: "ps", mode: "pixel" }).mode, "pixel");
    const r = normalizeOptions({ from: "ps", to: "ai", what: "raster" });
    assert.equal(r.what, "layers");
    assert.equal(r.raster, true);
    assert.equal(normalizeOptions({ from: "ai", to: "ae" }).comps, true);
    const codes = [
      [{ from: "ai", to: "ai" }, "SAME_APP"],
      [{ from: "ae", to: "ai", what: "swatches" }, "UNSUPPORTED"],
      [{ from: "ai", to: "figma", what: "file" }, "UNSUPPORTED"],
      [{ from: "ai", to: "ps", what: "sequence" }, "UNSUPPORTED"],
      [{ from: "xd", to: "ps" }, "BAD_ARGS"],
      [{ from: "ai", to: "ps", what: "nope" }, "BAD_ARGS"],
      [{ from: "ai", to: "ps", scale: "abc" }, "BAD_ARGS"],
      [{ from: "ai", to: "ae", groupMode: "x" }, "BAD_ARGS"],
    ];
    for (const [o, code] of codes) assert.throws(() => normalizeOptions(o), (e) => e.code === code, JSON.stringify(o));
    assert.equal(supports("ps", "ae", "sequence"), true);
    assert.equal(supports("figma", "ae", "file"), false);
  });

  test("Ai -> Ps: reads with Photoshop's ppi, builds from transfer.json, merges warnings, cleans up", async () => {
    let work;
    const e = stubEngines({
      "ps-info.jsx": () => ({ hasDocument: true, resolution: 300 }),
      "ai-read.jsx": (args, dir) => {
        work = dir;
        return v1Doc(dir);
      },
      "ps-build.jsx": (args) => {
        const doc = JSON.parse(readFileSync(args.input, "utf8"));
        assert.equal(doc.format, "creativelink/2");
        assert.ok(existsSync(doc.nodes[1].children[0].children[0].file), "Adobe targets get files");
        return { created: 4, document: "Untitled-1", warnings: ["builder warning"] };
      },
    });
    const r = await transfer({ from: "ai", to: "ps" }, { runScript: e.runScript });
    const read = e.calls.find((c) => c.script === "ai-read.jsx");
    assert.deepEqual(read.args, { what: "layers", raster: false, rasterScale: 300 / 72, mode: "physical", comps: false, textOnPath: false, target: "ps" });
    const build = e.calls.find((c) => c.script === "ps-build.jsx");
    assert.equal(build.args.mode, "physical");
    assert.equal(build.args.groupMode, undefined);
    assert.match(r.summary, /^Illustrator -> Photoshop: 4 layer\(s\) \(1 shape, 1 text, 1 image, 2 group\) in \d+\.\ds$/);
    assert.deepEqual(r.warnings, ["reader warning", "builder warning"]);
    assert.equal(r.created, 4);
    assert.equal(r.workDir, null);
    assert.equal(existsSync(work), false, "work dir removed");
  });

  test("--keep keeps the work dir; engine errors keep their code", async () => {
    const e = stubEngines({
      "ps-read.jsx": (args, dir) => ({ format: "creativelink/2", kind: "layers", artboard: {}, nodes: [] }),
      "ai-build.jsx": () => ({ created: 0 }),
    });
    const r = await transfer({ from: "ps", to: "ai", keep: true }, { runScript: e.runScript });
    assert.ok(r.workDir && existsSync(join(r.workDir, "transfer.json")));
    rmSync(r.workDir, { recursive: true });
    const failing = stubEngines({
      "ps-read.jsx": () => {
        const err = new Error("Select some layers in Photoshop first.");
        err.code = "NO_SELECTION";
        throw err;
      },
    });
    await assert.rejects(transfer({ from: "ps", to: "ae" }, { runScript: failing.runScript }), (err) => err.code === "NO_SELECTION");
  });

  test("a target Photoshop that isn't running fails before the source is read", async () => {
    const e = stubEngines({
      "ps-info.jsx": () => {
        throw Object.assign(new Error("Photoshop isn't running. Open it first."), { code: "NOT_RUNNING" });
      },
      "ai-read.jsx": () => assert.fail("should not read"),
    });
    await assert.rejects(transfer({ from: "ai", to: "ps" }, { runScript: e.runScript }), (err) => err.code === "NOT_RUNNING");
    assert.deepEqual(e.calls.map((c) => c.script), ["ps-info.jsx"]);
  });

  test("Figma involved without a bridge fails with NOT_CONNECTED", async () => {
    await assert.rejects(transfer({ from: "ai", to: "figma" }, { runScript: async () => ({}) }), (e) => e.code === "NOT_CONNECTED");
  });
});

// ---- hub: bridge, command path, HTTP -----------------------------------------------------

describe("hub", () => {
  let hub, port, engines, running, assetsDir;
  const logs = [];
  before(async () => {
    running = { ai: true, ps: true, ae: false };
    assetsDir = tmp("creativelink-assets-");
    engines = stubEngines({
      "ps-info.jsx": () => ({ hasDocument: true, resolution: 144 }),
      "ai-read.jsx": async (args, dir) => {
        await new Promise((r) => setTimeout(r, 30)); // give concurrent callers a chance to overlap
        return v1Doc(dir);
      },
      "ps-read.jsx": () => {
        const e = new Error("Select some layers in Photoshop first.");
        e.code = "NO_SELECTION";
        throw e;
      },
      "ps-build.jsx": (args) => ({ created: 4, warnings: [] }),
      "ae-build.jsx": (args) => {
        const doc = JSON.parse(readFileSync(args.input, "utf8"));
        const files = [];
        JSON.stringify(doc, (k, v) => (k === "file" && files.push(v), v));
        for (const f of files) assert.ok(existsSync(f), `Ae gets a real file: ${f}`);
        return { created: doc.nodes.length, document: "Comp 1", warnings: [`groupMode=${args.groupMode}`] };
      },
    });
    hub = await startHub({
      port: TEST_PORT + 1,
      pollMs: 50,
      figmaTimeoutMs: 2000,
      log: (l) => logs.push(l),
      deps: { runScript: engines.runScript, isRunning: async (a) => running[a], assetsDir },
    });
    port = hub.port;
  });
  after(async () => {
    await hub.close();
  });

  test("GET / serves the panel; /api/apps and /api/support answer", async () => {
    const page = await httpCall(port, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /<title>CreativeLink<\/title>/);
    const apps = await httpCall(port, "GET", "/api/apps");
    assert.deepEqual(apps.json, { ai: { running: true }, ps: { running: true }, ae: { running: false }, figma: { connected: false, name: null } });
    const sup = await httpCall(port, "GET", "/api/support");
    assert.deepEqual(sup.json.support.file.build, ["ai", "ps", "ae"]);
    assert.equal((await httpCall(port, "GET", "/nope")).status, 404);
  });

  test("HTTP guards: foreign origin, non-JSON body, bad Host", async () => {
    const r1 = await httpCall(port, "POST", "/api/transfer", { from: "ai", to: "ps" }, { Origin: "https://evil.example" });
    assert.equal(r1.status, 403);
    const r2 = await httpCall(port, "POST", "/api/transfer", "from=ai", { "Content-Type": "text/plain" });
    assert.equal(r2.status, 415);
    const r3 = await httpCall(port, "GET", "/api/apps", undefined, { Host: "evil.example:61813" });
    assert.equal(r3.status, 403);
    const c = await rawClient(port, "/ws", "Origin: https://evil.example\r\n").catch((e) => e);
    assert.match(c.handshake, /^HTTP\/1\.1 403/);
  });

  test("POST /api/transfer runs Ai -> Ps with stub engines", async () => {
    const r = await httpCall(port, "POST", "/api/transfer", { from: "ai", to: "ps", scale: 2 });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.match(r.json.summary, /^Illustrator -> Photoshop: 4 layer\(s\)/);
    assert.deepEqual(r.json.warnings, ["reader warning"]);
    const read = engines.calls.filter((c) => c.script === "ai-read.jsx").at(-1);
    assert.equal(read.args.rasterScale, (144 / 72) * 2);
  });

  test("POST /api/transfer reports engine errors with their code", async () => {
    const r = await httpCall(port, "POST", "/api/transfer", { from: "ps", to: "ai" });
    assert.deepEqual(r.json, { ok: false, error: { code: "NO_SELECTION", message: "Select some layers in Photoshop first." } });
    const r2 = await httpCall(port, "POST", "/api/transfer", { from: "ae", to: "ai", what: "swatches" });
    assert.equal(r2.json.error.code, "UNSUPPORTED");
  });

  test("transfers are serialized through one queue", async () => {
    const before = engines.maxActive;
    assert.ok(before <= 1);
    const results = await Promise.all([1, 2, 3].map(() => httpCall(port, "POST", "/api/transfer", { from: "ai", to: "ps" })));
    for (const r of results) assert.equal(r.json.ok, true);
    assert.equal(engines.maxActive, 1, "never more than one script at a time");
  });

  test("app polling pushes `apps` to the plugin when it changes", async () => {
    const p = await fakePlugin(port, "Polling");
    const first = await p.next((m) => m.type === "apps");
    assert.equal(first.apps.figma.connected, true);
    assert.equal(first.apps.figma.name, "Polling");
    running.ae = true;
    const changed = await p.next((m) => m.type === "apps" && m.apps.ae.running);
    assert.equal(changed.apps.ae.running, true);
    running.ae = false;
    await p.next((m) => m.type === "apps" && m === p.inbox.at(-1) && !m.apps.ae.running);
    p.close();
    await p.closed;
    await waitFor(() => !hub.apps.figma.connected);
  });

  test("bridge request/response, plugin errors and timeout", async () => {
    await assert.rejects(hub.bridge.request("read", {}), (e) => e.code === "NOT_CONNECTED" && /Plugins → Development → CreativeLink/.test(e.message));
    const p = await fakePlugin(port, "Req", {
      read: (m) => ({ ok: true, result: { echo: m.args } }),
      build: () => ({ ok: false, error: { code: "NO_DOCUMENT", message: "Open a Figma file" } }),
      slow: () => undefined, // never answers
    });
    assert.deepEqual(await hub.bridge.request("read", { args: { what: "guides" } }), { echo: { what: "guides" } });
    await assert.rejects(hub.bridge.request("build", { doc: {} }), (e) => e.code === "NO_DOCUMENT" && e.message === "Open a Figma file");
    const t0 = Date.now();
    await assert.rejects(hub.bridge.request("slow", {}, { timeoutMs: 150 }), (e) => e.code === "TIMEOUT");
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(hub.bridge.pending.size, 0);
    p.close();
    await p.closed;
  });

  test("the newest plugin connection wins; the old one is closed and its requests fail", async () => {
    const a = await fakePlugin(port, "Old", { slow: () => undefined });
    const pending = hub.bridge.request("slow", {}, { timeoutMs: 5000 }).then(() => null, (e) => e);
    const b = await fakePlugin(port, "New", { read: () => ({ ok: true, result: "from new" }) });
    assert.equal((await pending)?.code, "DISCONNECTED");
    const closed = await a.closed;
    assert.equal(closed.code, 4000);
    assert.equal(hub.bridge.info.name, "New");
    assert.equal(hub.apps.figma.name, "New");
    assert.equal(await hub.bridge.request("read", {}), "from new");
    b.close();
    await b.closed;
    await waitFor(() => !hub.bridge.connected);
    assert.equal(hub.apps.figma.connected, false);
  });

  test("plugin `command` -> transfer Figma -> Ae: images written out, persisted, result sent back", async () => {
    const figmaDoc = {
      format: "creativelink/2",
      kind: "layers",
      source: "figma",
      unit: "pt",
      artboard: { name: "Frame 1", width: 100, height: 100 },
      warnings: ["figma warning"],
      nodes: [{ kind: "group", name: "f", children: [{ kind: "image", name: "photo", data: PNG.toString("base64"), ext: "png", x: 0, y: 0, width: 5, height: 5 }] }],
    };
    let readArgs;
    const p = await fakePlugin(port, "Cmd", {
      read: (m) => {
        readArgs = m.args;
        return { ok: true, result: figmaDoc };
      },
    });
    running.ae = true;
    await waitFor(() => hub.apps.ae.running);
    p.send({ type: "command", id: "c1", action: "transfer", from: "figma", to: "ae", what: "layers", raster: false, groupMode: "merge" });
    const res = await p.next((m) => m.type === "result" && m.id === "c1", 5000);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(res.summary, /^Figma -> After Effects: 1 layer\(s\) \(0 shape, 0 text, 1 image, 1 group\)/);
    assert.deepEqual(res.warnings, ["figma warning", "groupMode=merge"]);
    assert.deepEqual(readArgs, { what: "layers", raster: false, rasterScale: 1, mode: "pixel", comps: false, textOnPath: true, target: "ae" });
    const build = engines.calls.filter((c) => c.script === "ae-build.jsx").at(-1);
    assert.equal(build.args.mode, "pixel");
    const status = await p.next((m) => m.type === "status" && m.text === res.summary);
    assert.equal(status.level, "warn");
    // jsx/ae-build.jsx copies footage into "CreativeLink Assets" itself; the engine no longer pre-copies
    const { readdirSync } = await import("node:fs");
    assert.equal(readdirSync(assetsDir).length, 0);
    // unknown actions and failing transfers answer too (no spinner left hanging)
    p.send({ type: "command", id: "c2", action: "explode" });
    assert.equal((await p.next((m) => m.id === "c2")).ok, false);
    p.send({ type: "command", id: "c3", action: "transfer", from: "figma", to: "figma" });
    assert.equal((await p.next((m) => m.id === "c3")).error.code, "SAME_APP");
    p.close();
    await p.closed;
    running.ae = false;
  });

  test("HTTP transfer to Figma inlines images and upgrades v1 before the plugin sees it", async () => {
    let built;
    const p = await fakePlugin(port, "Target", {
      build: (m) => {
        built = m;
        return { ok: true, result: { created: 3, document: "Target", warnings: ["figma font fallback"] } };
      },
    });
    const r = await httpCall(port, "POST", "/api/transfer", { from: "ai", to: "figma", raster: true });
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.match(r.json.summary, /^Illustrator -> Figma: 3 layer\(s\)/);
    assert.deepEqual(r.json.warnings, ["reader warning", "figma font fallback"]);
    const doc = built.doc;
    assert.equal(doc.format, "creativelink/2");
    assert.deepEqual(doc.nodes[0].strokes, []);
    const img = doc.nodes[1].children[0].children[0];
    assert.equal(img.file, undefined);
    assert.equal(img.ext, "png");
    assert.deepEqual(Buffer.from(img.data, "base64"), PNG);
    assert.equal(built.args.mode, "pixel");
    const read = engines.calls.filter((c) => c.script === "ai-read.jsx").at(-1);
    assert.equal(read.args.raster, true);
    p.close();
    await p.closed;
  });

  test("a plugin that disconnects mid-transfer fails the HTTP call instead of hanging", async () => {
    const p = await fakePlugin(port, "Flaky", {
      build: () => {
        p.ws.close();
        return undefined;
      },
    });
    const r = await httpCall(port, "POST", "/api/transfer", { from: "ai", to: "figma" });
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error.code, "DISCONNECTED");
  });

  test("POST /api/read returns a Figma document with images written to disk", async () => {
    const p = await fakePlugin(port, "Dump", {
      read: () => ({
        ok: true,
        result: { format: "creativelink/2", kind: "layers", nodes: [{ kind: "image", name: "i", data: PNG.toString("base64"), ext: "png" }] },
      }),
    });
    const r = await httpCall(port, "POST", "/api/read", { from: "figma" });
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.ok(existsSync(r.json.doc.nodes[0].file));
    rmSync(r.json.workDir, { recursive: true });
    p.close();
    await p.closed;
  });
});
