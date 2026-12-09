// CLI side of the hub: talk to it over HTTP, start it in the background when needed, wait for the Figma plugin.
import { request } from "node:http";
import { spawn } from "node:child_process";
import { openSync, mkdirSync, closeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { creativelinkError, PLUGIN_HINT } from "../transfer.mjs";
import { DEFAULT_PORT } from "./server.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "creativelink.mjs");

export function hubPort() {
  return Number(process.env.CREATIVELINK_PORT) || DEFAULT_PORT;
}

export function hubLogFile() {
  return process.platform === "darwin" ? join(homedir(), "Library", "Logs", "creativelink-hub.log") : join(tmpdir(), "creativelink-hub.log");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal JSON-over-HTTP (node:http, so long transfers aren't cut off by fetch's 5-minute header timeout). */
export function httpJson(method, path, body, { port = hubPort(), timeoutMs = 30 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false, // one connection per call: nothing keeps the CLI alive afterwards
        headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text) });
          } catch {
            reject(creativelinkError("HUB_ERROR", `Port ${port} answered with something that isn't the CreativeLink hub.`));
          }
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(creativelinkError("TIMEOUT", "The CreativeLink hub didn't answer in time.")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

/** The hub's apps object, or null when no hub is listening. */
export async function hubApps({ port = hubPort(), timeoutMs = 1500 } = {}) {
  try {
    const { status, json } = await httpJson("GET", "/api/apps", undefined, { port, timeoutMs });
    return status === 200 && json && json.figma ? json : null;
  } catch {
    return null;
  }
}

/** Start `creativelink hub` detached (output appended to the log file) unless one is running. Returns the apps object. */
export async function ensureHub({ port = hubPort(), startTimeoutMs = 8000 } = {}) {
  const running = await hubApps({ port });
  if (running) return running;
  const log = hubLogFile();
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "a");
  let exited = null;
  const child = spawn(process.execPath, [BIN, "hub"], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, CREATIVELINK_PORT: String(port) },
  });
  closeSync(fd);
  child.on("exit", (code) => (exited = code));
  child.unref();
  const deadline = Date.now() + startTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(150);
    const apps = await hubApps({ port, timeoutMs: 1000 });
    if (apps) return apps;
    if (exited !== null) break;
  }
  throw creativelinkError("HUB_ERROR", `Couldn't start the CreativeLink hub on port ${port}. See ${log}.`);
}

/** Wait until the Figma plugin is connected to the hub. */
export async function waitForFigma({ port = hubPort(), timeoutMs = Number(process.env.CREATIVELINK_PLUGIN_WAIT_MS) || 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const apps = await hubApps({ port });
    if (apps && apps.figma && apps.figma.connected) return apps;
    if (Date.now() >= deadline) throw creativelinkError("NOT_CONNECTED", PLUGIN_HINT);
    await sleep(250);
  }
}

async function post(path, body, port) {
  const { json } = await httpJson("POST", path, body, { port });
  if (!json.ok) {
    const err = json.error || {};
    throw creativelinkError(err.code || "HUB_ERROR", err.message || "The hub reported an error.");
  }
  return json;
}

/** Run a transfer through the hub (starting it and waiting for Figma first). */
export async function hubTransfer(opts, { port = hubPort() } = {}) {
  await ensureHub({ port });
  await waitForFigma({ port });
  return post("/api/transfer", opts, port);
}

/** Read a document through the hub (for `creativelink dump figma`). */
export async function hubRead(opts, { port = hubPort() } = {}) {
  await ensureHub({ port });
  await waitForFigma({ port });
  return post("/api/read", opts, port);
}
