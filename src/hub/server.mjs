// CreativeLink hub: HTTP API + web panel + Figma WebSocket bridge on 127.0.0.1:61813.
// Transfers are serialized through one queue because the Adobe apps can't run concurrent scripts.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isRunning as hostIsRunning, activate as hostActivate, APPS } from "../host.mjs";
import { transfer as runTransfer, readDocument, runTool as runAeTool, creativelinkError, SUPPORT, KINDS } from "../transfer.mjs";
import { settingsFile as defaultSettingsFile, loadSettings, saveSettings, applySettings } from "../settings.mjs";
import { WebSocketServer, MAX_PAYLOAD } from "./ws.mjs";
import { FigmaBridge } from "./bridge.mjs";

export const DEFAULT_PORT = 61813;
const WEB_INDEX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "index.html");
const POLLED = ["ai", "ps", "ae"];
const BODY_LIMIT = 1024 * 1024;
const TRANSFER_FIELDS = ["from", "to", "what", "raster", "flatten", "mode", "scale", "keep", "groupMode", "comps", "update", "switch", "ae"];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function errorBody(e) {
  return { ok: false, error: { code: e.code || "ERROR", message: e.message || String(e) } };
}

/** A promise queue: run(fn) starts fn after everything queued before it has settled. */
export function createQueue() {
  let tail = Promise.resolve();
  let size = 0;
  return {
    get size() {
      return size;
    },
    run(fn) {
      size++;
      const p = tail.then(fn, fn).finally(() => size--);
      tail = p.catch(() => {});
      return p;
    },
  };
}

/**
 * Start the hub.
 * @param {object} [o]
 * @param {number} [o.port=61813]  0 picks a free port
 * @param {object} [o.deps]        test seams: { isRunning, activate, runScript, transfer, runTool, makeWorkDir, assetsDir }
 * @param {string} [o.settingsFile] settings JSON (default ~/.config/creativelink/config.json)
 * @param {number} [o.pollMs=3000] how often to check which Adobe apps run
 * @param {(line: string) => void} [o.log]
 * @returns {Promise<{port, url, server, bridge, apps, queue, close}>}
 */
export async function startHub({
  port = DEFAULT_PORT,
  host = "127.0.0.1",
  deps = {},
  pollMs = 3000,
  figmaTimeoutMs = 120_000,
  maxPayload = MAX_PAYLOAD,
  log = (line) => console.log(line),
  settingsFile = defaultSettingsFile(),
} = {}) {
  const isRunning = deps.isRunning || hostIsRunning;
  const activateApp = deps.activate || hostActivate;
  const transferFn = deps.transfer || runTransfer;
  const toolFn = deps.runTool || runAeTool;
  const settings = () => {
    try {
      return loadSettings(settingsFile);
    } catch (e) {
      say(`settings: ${e.message} (using defaults)`);
      return undefined;
    }
  };
  const apps = {
    ai: { running: false },
    ps: { running: false },
    ae: { running: false },
    figma: { connected: false, name: null },
  };
  const queue = createQueue();
  let boundPort = port;
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const say = (line) => log(`[${stamp()}] ${line}`);

  const bridge = new FigmaBridge({
    getApps: () => apps,
    timeoutMs: figmaTimeoutMs,
    runCommand: (msg) => queuedTransfer(pick(msg, TRANSFER_FIELDS), "figma plugin"),
    runSwitch: (msg) => switchTo(msg.to),
  });

  /** Bring an Adobe app to the front (the plugin's app-switch buttons). Never launches it. */
  async function switchTo(app) {
    const to = String(app || "").toLowerCase();
    if (!POLLED.includes(to)) throw creativelinkError("BAD_ARGS", `Can't switch to "${app}" (ai, ps, ae).`);
    if (!(await Promise.resolve(isRunning(to)).catch(() => false))) throw creativelinkError("NOT_RUNNING", `${APPS[to].name} isn't running.`);
    await activateApp(to);
    return { summary: `${APPS[to].name} is in front`, created: 0, warnings: [] };
  }
  const engineDeps = () => ({
    runScript: deps.runScript,
    makeWorkDir: deps.makeWorkDir,
    assetsDir: deps.assetsDir,
    figma: bridge,
  });

  function queuedTransfer(rawOpts, origin) {
    return queue.run(async () => {
      const opts = applySettings(rawOpts, settings());
      try {
        const r = await transferFn(opts, engineDeps());
        say(`${r.summary}  [${origin}]`);
        for (const w of r.warnings || []) say(`  warning: ${w}`);
        bridge.status(r.warnings && r.warnings.length ? "warn" : "info", r.summary);
        // like the CLI: only bring the target forward when it's already running, never launch it
        if (opts.switch && opts.to && opts.to !== "figma" && (await Promise.resolve(isRunning(opts.to)).catch(() => false))) {
          await Promise.resolve(activateApp(opts.to)).catch(() => {});
        }
        return r;
      } catch (e) {
        say(`${opts.from || "?"} -> ${opts.to || "?"} failed: ${e.code ? e.code + ": " : ""}${e.message}  [${origin}]`);
        bridge.status("error", e.message);
        throw e;
      }
    });
  }

  // ---- app status -------------------------------------------------------------

  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const states = await Promise.all(POLLED.map((a) => Promise.resolve(isRunning(a)).catch(() => false)));
      let changed = false;
      POLLED.forEach((a, i) => {
        if (apps[a].running !== !!states[i]) {
          apps[a].running = !!states[i];
          changed = true;
        }
      });
      if (changed) bridge.sendApps(apps);
    } finally {
      polling = false;
    }
  }
  bridge.on("change", () => {
    const info = bridge.info;
    apps.figma = { connected: info.connected, name: info.name };
    bridge.sendApps(apps);
  });
  bridge.on("log", say);
  await poll();
  const pollTimer = setInterval(poll, pollMs);
  pollTimer.unref?.();

  // ---- HTTP ---------------------------------------------------------------------

  const allowedHosts = () => new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
  const ownOrigins = () => new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]);
  // Blocks DNS rebinding: only requests addressed to the loopback host get through.
  const hostOk = (req) => !req.headers.host || allowedHosts().has(req.headers.host.toLowerCase());
  // Blocks other web pages from driving the hub. The Figma plugin UI is a sandboxed iframe ("null" origin).
  const wsOriginOk = (origin) =>
    !origin || origin === "null" || ownOrigins().has(origin) || /^https:\/\/([a-z0-9-]+\.)*figma\.com$/i.test(origin);

  function send(res, status, body, type = "application/json; charset=utf-8") {
    const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(data);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > BODY_LIMIT) {
          reject(creativelinkError("BAD_ARGS", "Request body too large."));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (!text.trim()) return resolve({});
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(creativelinkError("BAD_ARGS", "Request body is not valid JSON."));
        }
      });
      req.on("error", reject);
    });
  }

  async function postGuard(req, res) {
    const origin = req.headers.origin;
    if (origin && !ownOrigins().has(origin)) {
      send(res, 403, errorBody(creativelinkError("FORBIDDEN", "Cross-origin requests are not allowed.")));
      return null;
    }
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      send(res, 415, errorBody(creativelinkError("BAD_ARGS", "Send JSON (Content-Type: application/json).")));
      return null;
    }
    try {
      return await readJson(req);
    } catch (e) {
      send(res, 400, errorBody(e));
      return null;
    }
  }

  async function handle(req, res) {
    if (!hostOk(req)) return send(res, 403, errorBody(creativelinkError("FORBIDDEN", "Bad Host header.")));
    const path = new URL(req.url, "http://localhost").pathname;
    const route = `${req.method} ${path}`;
    switch (route) {
      case "GET /":
      case "GET /index.html": {
        let html;
        try {
          html = await readFile(WEB_INDEX);
        } catch {
          return send(res, 500, "web/index.html is missing", "text/plain; charset=utf-8");
        }
        res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:");
        return send(res, 200, html, "text/html; charset=utf-8");
      }
      case "GET /api/apps":
        return send(res, 200, apps);
      case "GET /api/support":
        return send(res, 200, { kinds: KINDS, support: SUPPORT });
      case "POST /api/transfer": {
        const body = await postGuard(req, res);
        if (!body) return;
        try {
          const r = await queuedTransfer(pick(body, TRANSFER_FIELDS), "http");
          return send(res, 200, {
            ok: true,
            summary: r.summary,
            created: r.created,
            counts: r.counts,
            warnings: r.warnings || [],
            kind: r.kind,
            from: r.from,
            to: r.to,
            workDir: r.workDir || undefined,
            assetsDir: r.assetsDir || undefined,
          });
        } catch (e) {
          return send(res, 200, errorBody(e));
        }
      }
      case "POST /api/tool": {
        const body = await postGuard(req, res);
        if (!body) return;
        try {
          const s = settings();
          const r = await queue.run(() => toolFn({ app: body.app, tool: body.tool, collapse: s ? s.ae.collapse : undefined }, engineDeps()));
          say(`${r.summary}  [http]`);
          for (const w of r.warnings || []) say(`  warning: ${w}`);
          return send(res, 200, { ok: true, summary: r.summary, warnings: r.warnings || [] });
        } catch (e) {
          say(`${body.app || "ae"} ${body.tool || "?"} failed: ${e.code ? e.code + ": " : ""}${e.message}  [http]`);
          return send(res, 200, errorBody(e));
        }
      }
      case "GET /api/settings": {
        try {
          return send(res, 200, { ok: true, settings: loadSettings(settingsFile), file: settingsFile });
        } catch (e) {
          return send(res, 200, errorBody(e));
        }
      }
      case "POST /api/settings": {
        const body = await postGuard(req, res);
        if (!body) return;
        try {
          return send(res, 200, { ok: true, settings: saveSettings(body.settings || {}, settingsFile), file: settingsFile });
        } catch (e) {
          return send(res, 200, errorBody(e));
        }
      }
      case "POST /api/read": {
        // `creativelink dump figma`: read only, images written to a kept work dir
        const body = await postGuard(req, res);
        if (!body) return;
        try {
          const r = await queue.run(() => readDocument(pick(body, TRANSFER_FIELDS), engineDeps()));
          return send(res, 200, { ok: true, doc: r.doc, workDir: r.workDir });
        } catch (e) {
          return send(res, 200, errorBody(e));
        }
      }
      case "GET /favicon.ico":
        res.writeHead(204);
        return res.end();
      default:
        return send(res, 404, errorBody(creativelinkError("NOT_FOUND", `No route for ${route}`)));
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) send(res, 500, errorBody(e));
      else res.destroy();
    });
  });

  const wss = new WebSocketServer({ maxPayload });
  wss.on("connection", (ws) => bridge.attach(ws));
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path !== "/ws" || !hostOk(req) || !wsOriginOk(req.headers.origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head);
  });
  server.on("clientError", (err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  boundPort = server.address().port;
  const url = `http://127.0.0.1:${boundPort}/`;

  async function close() {
    clearInterval(pollTimer);
    bridge.close();
    wss.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      for (const ws of wss.clients) ws.terminate();
    });
  }

  return { port: boundPort, url, server, bridge, apps, queue, close, transfer: queuedTransfer };
}
