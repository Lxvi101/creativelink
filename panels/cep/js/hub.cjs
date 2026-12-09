"use strict";
// Node side of the CreativeLink CEP panel: find CreativeLink and Node.js, check the hub, start it. The panel page loads this
// with require() (the manifest enables Node with --enable-nodejs --mixed-context). No DOM code here, so
// dev/panels-test.mjs can test it in plain Node.
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const cp = require("child_process");

const DEFAULT_PORT = 61813;
const MIN_NODE_MAJOR = 18;
const HOSTS = { AEFT: "ae", ILST: "ai", PHXS: "ps", PHSP: "ps" };

/** CEP appName (AEFT, ILST, PHXS, PHSP) -> CreativeLink app key. */
function hostKey(appName) {
  return HOSTS[String(appName || "").toUpperCase()] || null;
}

/** The host's panel background as "rrggbb" from a CEP host environment (zero-padded, unlike some CEP helpers). */
function skinHex(env) {
  try {
    const c = env.appSkinInfo.panelBackgroundColor.color;
    return [c.red, c.green, c.blue]
      .map((v) => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, "0"))
      .join("");
  } catch (e) {
    return null;
  }
}

function hubUrl(port) {
  return `http://127.0.0.1:${port || DEFAULT_PORT}/`;
}

/** The hub's web panel in the in-app layout for this host. */
function panelUrl(port, host, bg) {
  const q = [];
  if (host) q.push("host=" + encodeURIComponent(host));
  if (bg && /^[0-9a-f]{6}$/i.test(bg)) q.push("bg=" + bg);
  return hubUrl(port) + (q.length ? "?" + q.join("&") : "");
}

/** Optional settings written by panels/install.sh next to the manifest: { node, port }. */
function readLocal(extDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(extDir, "local.json"), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch (e) {
    return {};
  }
}

/** The CreativeLink checkout this panel belongs to: the extension folder is <creativelink>/panels/cep (installed as a symlink). */
function creativelinkRoot(extDir, local) {
  const candidates = [];
  if (local && local.root) candidates.push(local.root);
  try {
    candidates.push(path.resolve(fs.realpathSync(extDir), "..", ".."));
  } catch (e) {}
  for (const c of candidates) if (fs.existsSync(path.join(c, "bin", "creativelink.mjs"))) return c;
  return null;
}

function logFile(home = os.homedir(), platform = process.platform) {
  return platform === "darwin" ? path.join(home, "Library", "Logs", "creativelink-hub.log") : path.join(os.tmpdir(), "creativelink-hub.log");
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, "").split(".").map(Number);
  const pb = String(b).replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/** Version managers keep one node per version; newest first. */
function managedNodes(home, readdir) {
  const out = [];
  const scan = (dir, suffix) => {
    let names = [];
    try {
      names = readdir(dir);
    } catch (e) {
      return;
    }
    names
      .filter((n) => /^v?\d+\.\d+\.\d+$/.test(n))
      .sort((a, b) => compareVersions(b, a))
      .forEach((n) => out.push(path.join(dir, n, suffix)));
  };
  scan(path.join(home, ".nvm", "versions", "node"), path.join("bin", "node"));
  scan(path.join(home, "Library", "Application Support", "fnm", "node-versions"), path.join("installation", "bin", "node"));
  scan(path.join(home, ".local", "share", "fnm", "node-versions"), path.join("installation", "bin", "node"));
  return out;
}

function nodeVersion(node) {
  try {
    return cp.execFileSync(node, ["--version"], { timeout: 4000, encoding: "utf8" }).trim();
  } catch (e) {
    return null;
  }
}

function loginShellNode(env) {
  try {
    const shell = env.SHELL || "/bin/zsh";
    const out = cp.execFileSync(shell, ["-lc", "command -v node"], { timeout: 5000, encoding: "utf8" }).trim().split("\n").pop();
    return out && out.startsWith("/") ? out : null;
  } catch (e) {
    return null;
  }
}

/**
 * Find a Node.js >= 18 to run the hub with. Adobe apps start panels with a minimal PATH, so look where installers
 * and version managers put node, then ask a login shell. CEP's own process.execPath is the CEP engine, not node.
 */
function findNode({
  local = {},
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  exists = fs.existsSync,
  readdir = fs.readdirSync,
  version = nodeVersion,
  shell = loginShellNode,
} = {}) {
  const exe = platform === "win32" ? "node.exe" : "node";
  const cands = [];
  if (local.node) cands.push(local.node);
  if (env.CREATIVELINK_NODE) cands.push(env.CREATIVELINK_NODE);
  for (const dir of String(env.PATH || "").split(platform === "win32" ? ";" : ":")) if (dir) cands.push(path.join(dir, exe));
  if (platform === "win32") {
    cands.push(path.join(env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"));
  } else {
    cands.push("/opt/homebrew/bin/node", "/usr/local/bin/node", path.join(home, ".volta", "bin", "node"));
    cands.push(...managedNodes(home, readdir));
    cands.push(path.join(home, ".asdf", "shims", "node"), "/usr/bin/node");
  }
  const seen = new Set();
  const good = (c) => {
    if (!c || seen.has(c) || !exists(c)) return false;
    seen.add(c);
    const v = version(c);
    return !!v && Number(String(v).replace(/^v/, "").split(".")[0]) >= MIN_NODE_MAJOR;
  };
  for (const c of cands) if (good(c)) return c;
  const fromShell = platform === "win32" ? null : shell(env);
  return good(fromShell) ? fromShell : null;
}

/** GET /api/apps; resolves the apps object when a CreativeLink hub answers, else null. */
function probe(port = DEFAULT_PORT, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/apps", timeout: timeoutMs, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(res.statusCode === 200 && j && j.figma ? j : null);
        } catch (e) {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

async function waitUntilUp(port = DEFAULT_PORT, timeoutMs = 10000, probeFn = probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const apps = await probeFn(port, 1000);
    if (apps) return apps;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Spawn `node bin/creativelink.mjs hub` detached, so it outlives the panel and the app. Output goes to the log file. */
function spawnHub({ node, root, port = DEFAULT_PORT, log = logFile(), spawn = cp.spawn }) {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, "a");
  try {
    const sep = process.platform === "win32" ? ";" : ":";
    const child = spawn(node, [path.join(root, "bin", "creativelink.mjs"), "hub"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      env: Object.assign({}, process.env, { CREATIVELINK_PORT: String(port), PATH: path.dirname(node) + sep + (process.env.PATH || "") }),
    });
    if (child.unref) child.unref();
    return child;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The panel's "Start CreativeLink" button: find CreativeLink and node, start the hub, wait for it to answer.
 * Resolves { ok: true, apps, node, root, log } or { ok: false, message, log }.
 */
async function startHub(extDir, opts = {}) {
  const local = opts.local || readLocal(extDir);
  const port = Number(opts.port || local.port) || DEFAULT_PORT;
  const log = opts.log || logFile();
  const root = opts.root || creativelinkRoot(extDir, local);
  if (!root) return { ok: false, log, message: "Can't find CreativeLink next to this panel. Run panels/install.sh from your CreativeLink folder again." };
  const node = opts.node || findNode(Object.assign({ local }, opts.find || {}));
  if (!node) return { ok: false, log, message: `CreativeLink needs Node.js ${MIN_NODE_MAJOR} or newer. Install it, then run panels/install.sh again.` };
  try {
    (opts.spawnHub || spawnHub)({ node, root, port, log, spawn: opts.spawn });
  } catch (e) {
    return { ok: false, log, message: `Couldn't start the hub: ${e.message}` };
  }
  const apps = await waitUntilUp(port, opts.timeoutMs || 10000, opts.probe || probe);
  if (!apps) return { ok: false, log, node, root, message: "The hub didn't start." };
  return { ok: true, apps, node, root, log };
}

module.exports = {
  DEFAULT_PORT,
  hostKey,
  skinHex,
  hubUrl,
  panelUrl,
  readLocal,
  creativelinkRoot,
  logFile,
  findNode,
  probe,
  waitUntilUp,
  spawnHub,
  startHub,
};
