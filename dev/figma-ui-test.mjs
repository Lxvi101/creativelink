#!/usr/bin/env node
// Tests the plugin UI's WebSocket client (figma/ui.html) against a tiny RFC 6455 mock hub on a
// random port (never 61813). The inline script runs in a vm context with a stub DOM; Node's
// built-in WebSocket does the networking.
// Run: node dev/figma-ui-test.mjs
import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML = readFileSync(join(ROOT, "figma", "ui.html"), "utf8");
const SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

let step = 0;
function ok(cond, msg) {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log(`  ok  ${++step}. ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- mock hub ----------------------------------------------------------------------------------

function encode(text) {
  const body = Buffer.from(text);
  let head;
  if (body.length < 126) head = Buffer.from([0x81, body.length]);
  else if (body.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([head, body]);
}

function startHub(port) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => res.writeHead(404).end());
    const hub = { server, clients: [], port: 0 };
    server.on("upgrade", (req, socket) => {
      if (req.url !== "/ws") return socket.destroy();
      const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const client = {
        socket,
        messages: [],
        read: 0,
        send: (obj) => socket.write(encode(JSON.stringify(obj))),
        close: () => {
          socket.write(Buffer.from([0x88, 0x00]));
          socket.end();
        },
      };
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (buf.length < 2) return;
          const op = buf[0] & 0x0f, masked = buf[1] & 0x80;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          const maskOff = off;
          if (masked) off += 4;
          if (buf.length < off + len) return;
          const payload = Buffer.from(buf.subarray(off, off + len));
          if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[maskOff + (i % 4)];
          buf = buf.subarray(off + len);
          if (op === 1) client.messages.push(JSON.parse(payload.toString("utf8")));
          else if (op === 8) { try { socket.write(Buffer.from([0x88, 0x00])); socket.end(); } catch {} }
          else if (op === 9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        }
      });
      socket.on("error", () => {});
      hub.clients.push(client);
    });
    server.listen(port, "127.0.0.1", () => {
      hub.port = server.address().port;
      resolve(hub);
    });
  });
}

async function nextMessage(client, pred = () => true, timeout = 3000) {
  const t0 = Date.now();
  for (;;) {
    while (client.read < client.messages.length) {
      const m = client.messages[client.read++];
      if (pred(m)) return m;
    }
    if (Date.now() - t0 > timeout) throw new Error("timed out waiting for a message from the UI");
    await sleep(10);
  }
}

async function waitFor(fn, timeout = 4000, what = "condition") {
  if (process.env.CI) timeout *= 10; // shared CI machines are much slower to start sockets
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeout) throw new Error("timed out waiting for " + what);
    await sleep(10);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// --- stub DOM ----------------------------------------------------------------------------------

function makeDom() {
  const byId = {};
  function el(tag, id) {
    return {
      tagName: tag, id, textContent: "", className: "", title: "", disabled: false, style: {},
      attrs: {}, children: [], listeners: {}, parentNode: null, scrollTop: 0, scrollHeight: 0,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) { this.children.splice(this.children.indexOf(c), 1); },
      get firstChild() { return this.children[0]; },
      get childNodes() { return this.children; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      click() { if (!this.disabled) (this.listeners.click || []).forEach((f) => f({})); },
    };
  }
  const document = {
    getElementById(id) {
      if (!byId[id]) {
        byId[id] = el("div", id);
        byId[id].parentNode = el("span");
      }
      return byId[id];
    },
    createElement: (tag) => el(tag),
  };
  return { document, byId };
}

function loadUi(url, extra = {}) {
  const dom = makeDom();
  const toMain = [];
  const window = { CREATIVELINK_WS_URL: url, ...extra };
  const ctx = vm.createContext({
    window, document: dom.document, parent: { postMessage: (m) => toMain.push(m.pluginMessage) },
    WebSocket, setTimeout, clearTimeout, Date, JSON, console, Blob, Promise, Uint8Array,
  });
  vm.runInContext(SCRIPT, ctx, { filename: "ui.html" });
  const fromMain = (m) => window.onmessage({ data: { pluginMessage: m } });
  const logText = () => dom.document.getElementById("log").children.map((li) => li.className + ":" + li.children[1].textContent);
  return { dom, toMain, fromMain, logText, $: (id) => dom.document.getElementById(id), window };
}

// --- the test ----------------------------------------------------------------------------------

const port = await freePort();
const ui = loadUi(`ws://127.0.0.1:${port}/ws`, { CREATIVELINK_MAX_MESSAGE: 4096 });
ok(same(ui.toMain[0], { type: "ready" }), "UI asks the main thread for the file name on load");
ok(ui.$("hub").textContent === "Looking for the CreativeLink hub" && ui.$("send-ae").disabled, "starts disconnected with buttons disabled");

ui.fromMain({ type: "init", name: "Poster.fig", version: "1.0.2" });
await sleep(1700); // nothing listening yet: the client keeps retrying
const hub = await startHub(port);
const t0 = Date.now();
await waitFor(() => hub.clients.length === 1, 3000, "the UI to connect");
const c = hub.clients[0];
ok(Date.now() - t0 <= 1700, `connects within one 1.5 s retry once the hub starts (${Date.now() - t0} ms)`);
ok(same(await nextMessage(c), { type: "hello", app: "figma", name: "Poster.fig", version: "1.0.2" }), "sends hello with the file name");

c.send({ type: "welcome", version: "1.0.2" });
c.send({ type: "apps", apps: { ai: { running: true }, ps: { running: false }, ae: { running: true }, figma: { connected: true, name: "Poster.fig" } } });
await waitFor(() => ui.$("hub").textContent === "Connected to CreativeLink" && ui.$("send-ps").disabled, 2000, "apps render");
ok(!ui.$("send-ae").disabled && !ui.$("pull-ai").disabled && ui.$("send-ps").disabled, "app status drives the buttons (Ps not running)");
ok(ui.$("dot-ae").className === "dot on" && ui.$("dot-ps").className === "dot", "app dots");
ok(ui.logText().some((l) => /Connected to the CreativeLink hub 1\.0\.2/.test(l)), "welcome is logged");

// hub → plugin request relayed to the main thread and the response relayed back
c.send({ type: "request", id: "r1", op: "read", args: { what: "layers", rasterScale: 2 } });
await waitFor(() => ui.toMain.some((m) => m.type === "request"), 2000, "relay");
const relayed = ui.toMain.find((m) => m.type === "request");
ok(same(relayed, { type: "request", id: "r1", op: "read", args: { what: "layers", rasterScale: 2 }, quiet: false }), "request is relayed to the main thread");
ok(ui.$("busy").className === "on", "busy bar while the main thread works");
ui.fromMain({ type: "response", id: "r1", ok: true, result: { format: "creativelink/2", kind: "layers", nodes: [] } });
ok(same(await nextMessage(c), { type: "response", id: "r1", ok: true, result: { format: "creativelink/2", kind: "layers", nodes: [] } }), "response goes back to the hub");
ok(ui.$("busy").className === "", "busy bar clears");

ui.fromMain({ type: "response", id: "r2", ok: false, error: { code: "NO_SELECTION", message: "Select something in Figma first." } });
ok(same(await nextMessage(c), { type: "response", id: "r2", ok: false, error: { code: "NO_SELECTION", message: "Select something in Figma first." } }), "error responses keep code and message");

ui.fromMain({ type: "response", id: "r3", ok: true, result: { data: "x".repeat(5000) } });
const big = await nextMessage(c);
ok(big.id === "r3" && !big.ok && big.error.code === "TOO_LARGE", "oversized results are refused with TOO_LARGE instead of breaking the socket");

// buttons → commands
ui.fromMain({ type: "selection", count: 3 });
ok(ui.$("send-label").textContent === "Send selection (3) to", "selection count shown");
ui.$("send-ae").click();
ok(same(await nextMessage(c), { type: "command", id: "c1", action: "transfer", from: "figma", to: "ae", what: "layers", raster: false, scale: 2, groupMode: "merge", comps: false, switch: true }),
  "Send to Ae sends a transfer command with the defaults (Merge, no frame precomps, 2x, switch)");
ok(ui.$("send-ai").disabled && ui.$("busy").className === "on", "buttons lock while a command is pending");

c.send({ type: "request", id: "r4", op: "read", args: { what: "layers" } });
await waitFor(() => ui.toMain.some((m) => m.type === "request" && m.id === "r4"), 2000, "second relay");
ok(ui.toMain.find((m) => m.id === "r4").quiet === true, "requests that belong to our own command are marked quiet (no double toast)");
ui.fromMain({ type: "response", id: "r4", ok: true, result: {} });
await nextMessage(c, (m) => m.id === "r4");

c.send({ type: "result", id: "c1", ok: true, summary: "Created 3 layers in After Effects", warnings: ["Font X missing"] });
await waitFor(() => !ui.$("send-ai").disabled, 2000, "result");
ok(ui.logText().includes("ok:Created 3 layers in After Effects") && ui.logText().includes("warn:Font X missing"), "result summary and warnings are logged");
ok(ui.toMain.some((m) => m.type === "notify" && m.text === "Created 3 layers in After Effects" && !m.error), "result is shown with figma.notify");

ui.$("what-raster").click();
ok(ui.$("what-raster").attrs["aria-pressed"] === "true" && ui.$("what-layers").attrs["aria-pressed"] === "false", "what selector");
ui.$("pull-ai").click();
ok(same(await nextMessage(c), { type: "command", id: "c2", action: "transfer", from: "ai", to: "figma", what: "layers", raster: true, scale: 2, flatten: true }), "Pull raster from Ai = layers with raster:true, flattened into one image by default");
c.send({ type: "result", id: "c2", ok: false, error: { code: "NO_SELECTION", message: "Select something in Illustrator first." } });
await waitFor(() => ui.toMain.some((m) => m.type === "notify" && m.error), 2000, "error result");
ok(ui.logText().includes("error:Select something in Illustrator first."), "failed results are logged as errors");

ui.$("what-swatches").click();
ok(ui.$("pull-ae").disabled && !ui.$("pull-ai").disabled, "can't pull swatches from Ae (it has no swatch reader)");
ui.$("what-guides").click();
ok(ui.$("ae-mode").className === "row2 dim", "the Ae layers choice dims when it doesn't apply");
ui.$("send-ai").click();
const guides = await nextMessage(c);
ok(same(guides, { type: "command", id: "c3", action: "transfer", from: "figma", to: "ai", what: "guides", raster: false, switch: true }), "other kinds pass through as what, without layer settings");
c.send({ type: "result", id: "c3", ok: true, summary: "2 guides" });
await waitFor(() => !ui.$("send-ae").disabled, 2000, "c3 result");

// settings: from the main thread on init, back to it on change, and into the next commands
ui.fromMain({ type: "init", name: "Poster.fig", settings: { groupMode: "single", comps: true, scale: 3, switch: false, flatten: false, bogus: 1 } });
ok(ui.$("mode-single").attrs["aria-pressed"] === "true" && ui.$("mode-merge").attrs["aria-pressed"] === "false", "stored group mode shown");
ok(ui.$("scale-3").attrs["aria-pressed"] === "true" && ui.$("set-comps").attrs["aria-checked"] === "true" && ui.$("set-switch").attrs["aria-checked"] === "false", "stored settings shown");
ok(ui.$("settings").style.display === "none", "settings start folded");
ui.$("settings-toggle").click();
ok(ui.$("settings").style.display === "" && ui.$("settings-toggle").attrs["aria-expanded"] === "true", "the Settings button unfolds them");
ui.$("what-layers").click();
ui.$("mode-split").click();
ok(same(ui.toMain[ui.toMain.length - 1], { type: "settings", settings: { groupMode: "split", comps: true, scale: 3, switch: false, flatten: false } }), "a change is sent to the main thread to store (unknown keys dropped)");
ui.$("scale-4").click();
ui.$("set-comps").click();
ui.$("set-switch").click();
ok(same(ui.toMain[ui.toMain.length - 1].settings, { groupMode: "split", comps: false, scale: 4, switch: true, flatten: false }), "toggles and scale buttons update the stored settings");
ui.$("send-ae").click();
ok(same(await nextMessage(c), { type: "command", id: "c4", action: "transfer", from: "figma", to: "ae", what: "layers", raster: false, scale: 4, groupMode: "split", comps: false, switch: true }), "the next send carries them");
c.send({ type: "result", id: "c4", ok: true, summary: "Created 1 layer in After Effects" });
await waitFor(() => !ui.$("send-ai").disabled, 2000, "c4 result");
ui.$("what-raster").click();
ui.$("send-ai").click();
ok(same(await nextMessage(c), { type: "command", id: "c5", action: "transfer", from: "figma", to: "ai", what: "layers", raster: true, scale: 4, switch: true }), "flatten off: one image per item; no Ae settings for Illustrator");
c.send({ type: "result", id: "c5", ok: true, summary: "Created 2 layers in Illustrator" });
await waitFor(() => !ui.$("send-ai").disabled, 2000, "c5 result");
ui.$("what-layers").click();

// app switch
ok(!ui.$("front-ae").disabled && ui.$("front-ps").disabled && /bring it to the front/.test(ui.$("front-ae").title), "running apps can be brought to the front, others can't");
const notesBefore = ui.toMain.filter((m) => m.type === "notify").length;
ui.$("front-ae").click();
ok(same(await nextMessage(c), { type: "command", id: "c6", action: "switch", to: "ae" }), "clicking an app sends a switch command");
ok(!ui.$("send-ai").disabled, "a switch doesn't lock the transfer buttons");
c.send({ type: "result", id: "c6", ok: true, summary: "After Effects is in front" });
await sleep(100);
ok(ui.toMain.filter((m) => m.type === "notify").length === notesBefore, "a successful switch is silent");
ui.$("front-ai").click();
await nextMessage(c, (m) => m.id === "c7");
c.send({ type: "result", id: "c7", ok: false, error: { code: "NOT_RUNNING", message: "Illustrator isn't running." } });
await waitFor(() => ui.logText().includes("error:Illustrator isn't running."), 2000, "switch error");
ok(true, "a failed switch is reported");

c.send({ type: "status", level: "warn", text: "Illustrator has a dialog open" });
await waitFor(() => ui.logText().includes("warn:Illustrator has a dialog open"), 2000, "status");
ok(ui.toMain.some((m) => m.type === "notify" && m.text === "Illustrator has a dialog open"), "warn/error status messages are toasted");

// file renamed while connected → hello again
ui.fromMain({ type: "init", name: "Poster v2.fig" });
ok((await nextMessage(c)).name === "Poster v2.fig", "a renamed file re-sends hello");

// connection drop → reconnect after 1.5 s, pending commands cleared
await sleep(150);
ui.$("send-ae").click();
await nextMessage(c, (m) => m.type === "command");
c.close();
const dropped = Date.now();
await waitFor(() => hub.clients.length === 2, 4000, "reconnect");
const gap = Date.now() - dropped;
ok(gap >= 1400 && gap < 2600, `reconnects about 1.5 s after a drop (${gap} ms)`);
ok(ui.logText().some((l) => /Lost the connection/.test(l)), "the drop is logged once");
ok(same(await nextMessage(hub.clients[1]), { type: "hello", app: "figma", name: "Poster v2.fig", version: "1.0.2" }), "hello again after reconnecting");
hub.clients[1].send({ type: "apps", apps: { ai: { running: true }, ps: { running: true }, ae: { running: true } } });
await waitFor(() => !ui.$("send-ps").disabled, 2000, "buttons back");
ok(!ui.$("send-ae").disabled, "the pending command was cleared by the drop");
await waitFor(() => !ui.$("front-ps").disabled, 2000, "apps after reconnecting");
ok(!ui.$("front-ps").disabled, "Ps can be brought to the front once it runs");

// command timeout (shortened for the test)
const ui2 = loadUi(`ws://127.0.0.1:${port}/ws`, { CREATIVELINK_COMMAND_TIMEOUT_MS: 300 });
ui2.fromMain({ type: "init", name: "Other.fig" });
await waitFor(() => hub.clients.length === 3, 3000, "second UI");
const c3 = hub.clients[2];
await nextMessage(c3);
c3.send({ type: "apps", apps: { ai: { running: true }, ps: { running: true }, ae: { running: true } } });
await waitFor(() => !ui2.$("send-ae").disabled, 2000, "ui2 ready");
ui2.$("send-ae").click();
await nextMessage(c3, (m) => m.type === "command");
await waitFor(() => ui2.logText().some((l) => /no answer after/.test(l)), 2000, "timeout");
ok(!ui2.$("send-ae").disabled, "a command with no answer times out and unlocks the buttons");

for (const cl of hub.clients) cl.socket.destroy();
hub.server.close();
console.log(`\n${step} checks passed`);
process.exit(0);
