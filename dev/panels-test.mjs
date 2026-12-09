#!/usr/bin/env node
// Tests the in-app panels without any Adobe app: the CEP manifest, the CEP panel's Node helper (panels/cep/js/hub.cjs)
// and page script (panels/cep/js/main.js, in a vm with a fake CEP host), panels/install.sh against temp folders and
// a stand-in for `defaults`, and the Photoshop UXP plugin's manifest and package.
// Run: node dev/panels-test.mjs
import vm from "node:vm";
import http from "node:http";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, symlinkSync, lstatSync, readlinkSync, rmSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PANELS = join(ROOT, "panels");
const require = createRequire(import.meta.url);
const hub = require(join(PANELS, "cep", "js", "hub.cjs"));

let step = 0;
function ok(cond, msg) {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log(`  ok  ${++step}. ${msg}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), "creativelink-panels-test-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

// --- CEP manifest ------------------------------------------------------------------------------------

console.log("CEP manifest");
{
  const xml = readFileSync(join(PANELS, "cep", "CSXS", "manifest.xml"), "utf8");
  const attr = (re) => (xml.match(re) || [])[1];
  ok(attr(/ExtensionBundleId="([^"]+)"/) === "creativelink.panel", "bundle id creativelink.panel");
  const ids = [...xml.matchAll(/<Extension Id="([^"]+)"/g)].map((m) => m[1]);
  ok(ids.length === 2 && ids[0] === ids[1] && ids[0] === "creativelink.panel.main", "the extension list and dispatch info name the same extension");
  const hosts = Object.fromEntries([...xml.matchAll(/<Host Name="([A-Z]+)" Version="\[([\d.]+),([\d.]+)\]"/g)].map((m) => [m[1], [Number(m[2]), Number(m[3])]]));
  ok(same(Object.keys(hosts), ["AEFT", "ILST", "PHXS", "PHSP"]), "hosts: After Effects, Illustrator, Photoshop");
  const inRange = (h, v) => hosts[h][0] <= v && v <= hosts[h][1];
  ok(inRange("AEFT", 27) && inRange("ILST", 31) && inRange("PHXS", 28) && inRange("PHSP", 28), "the 2027 apps (Ae 27, Ai 31, Ps 28) are in range");
  ok(Number(attr(/<RequiredRuntime Name="CSXS" Version="([\d.]+)"/)) <= 12, "requires CSXS 12 or older (all 2027 apps ship CEP 12)");
  ok(xml.includes("<Parameter>--enable-nodejs</Parameter>") && xml.includes("<Parameter>--mixed-context</Parameter>"), "Node is enabled (needed to start the hub)");
  ok(attr(/<Menu>([^<]+)<\/Menu>/) === "CreativeLink" && attr(/<Type>([^<]+)<\/Type>/) === "Panel", "a panel called CreativeLink under Window > Extensions");
  ok(existsSync(join(PANELS, "cep", attr(/<MainPath>\.\/([^<]+)<\/MainPath>/))), "MainPath exists");
  const page = readFileSync(join(PANELS, "cep", "index.html"), "utf8");
  ok(page.includes('src="js/main.js"') && page.includes('id="start"') && page.includes("Start CreativeLink"), "the page loads main.js and has the Start CreativeLink button");
}

// --- hub.cjs ------------------------------------------------------------------------------------------

console.log("CEP panel Node helper (hub.cjs)");
{
  ok(hub.hostKey("AEFT") === "ae" && hub.hostKey("ILST") === "ai" && hub.hostKey("PHXS") === "ps" && hub.hostKey("PHSP") === "ps" && hub.hostKey("PPRO") === null, "CEP app names map to CreativeLink apps");
  ok(hub.skinHex({ appSkinInfo: { panelBackgroundColor: { color: { red: 5, green: 10.4, blue: 255 } } } }) === "050aff", "panel colour as zero-padded hex");
  ok(hub.skinHex({}) === null, "no colour without a skin");
  ok(hub.panelUrl(61813, "ae", "323232") === "http://127.0.0.1:61813/?host=ae&bg=323232", "panel URL for the host");
  ok(hub.panelUrl(61813, "ps", "nope") === "http://127.0.0.1:61813/?host=ps", "bad colours are dropped");

  // creativelinkRoot through a symlink, like the installed extension
  const link = join(tmp, "creativelink.panel");
  symlinkSync(join(PANELS, "cep"), link);
  ok(hub.creativelinkRoot(link) === ROOT, "finds the CreativeLink folder through the installed symlink");
  ok(hub.creativelinkRoot(tmp) === null, "and nothing elsewhere");

  // findNode
  const files = new Set(["/opt/homebrew/bin/node", "/h/.nvm/versions/node/v24.1.0/bin/node", "/h/.nvm/versions/node/v16.20.0/bin/node", "/rec/node"]);
  const versions = { "/opt/homebrew/bin/node": "v16.0.0", "/h/.nvm/versions/node/v24.1.0/bin/node": "v24.1.0", "/h/.nvm/versions/node/v16.20.0/bin/node": "v16.20.0", "/rec/node": "v20.0.0" };
  const fake = {
    env: { PATH: "/usr/bin:/bin" }, home: "/h", platform: "darwin",
    exists: (p) => files.has(p),
    readdir: (d) => (d === "/h/.nvm/versions/node" ? ["v16.20.0", "v24.1.0", "default"] : []),
    version: (p) => versions[p],
    shell: () => null,
  };
  ok(hub.findNode({ ...fake, local: { node: "/rec/node" } }) === "/rec/node", "prefers the node recorded by install.sh");
  ok(hub.findNode(fake) === "/h/.nvm/versions/node/v24.1.0/bin/node", "skips node < 18 and picks the newest nvm version");
  ok(hub.findNode({ ...fake, exists: (p) => p === "/rec/node", shell: () => "/rec/node" }) === "/rec/node", "falls back to a login shell's node");
  ok(hub.findNode({ ...fake, exists: () => false }) === null, "null when there's no usable node");

  // probe against a fake hub and something that isn't CreativeLink
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(req.headers.host.endsWith(":" + server.address().port) ? JSON.stringify({ ai: { running: true }, figma: { connected: false } }) : "{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const other = http.createServer((req, res) => res.end("<html>"));
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  ok((await hub.probe(server.address().port)).ai.running === true, "probe returns the hub's apps");
  ok((await hub.probe(other.address().port)) === null, "probe ignores servers that aren't CreativeLink");
  const closed = other.address().port;
  await new Promise((r) => other.close(r));
  ok((await hub.probe(closed)) === null, "probe returns null when nothing listens");

  // spawnHub: a real detached spawn of a stand-in bin/creativelink.mjs
  const fakeRoot = join(tmp, "fake-creativelink");
  mkdirSync(join(fakeRoot, "bin"), { recursive: true });
  const out = join(tmp, "spawned.json");
  writeFileSync(join(fakeRoot, "bin", "creativelink.mjs"),
    `import { writeFileSync } from "node:fs"; console.log("hub log line"); writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), port: process.env.CREATIVELINK_PORT, cwd: process.cwd() }));\n`);
  const log = join(tmp, "logs", "hub.log");
  const child = hub.spawnHub({ node: process.execPath, root: fakeRoot, port: 61999, log });
  for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(50);
  const got = JSON.parse(readFileSync(out, "utf8"));
  ok(same(got.argv, ["hub"]) && got.port === "61999" && got.cwd.endsWith("fake-creativelink"), "spawnHub runs `node bin/creativelink.mjs hub` in the CreativeLink folder with CREATIVELINK_PORT");
  for (let i = 0; i < 40 && !readFileSync(log, "utf8").includes("hub log line"); i++) await sleep(50);
  ok(readFileSync(log, "utf8").includes("hub log line") && child.spawnargs[0] === process.execPath, "its output goes to the hub log");

  // startHub, with fakes for the slow parts
  let spawned = null;
  let up = false;
  const r = await hub.startHub(link, {
    node: "/x/node", log: "/tmp/l.log",
    spawnHub: (o) => { spawned = o; setTimeout(() => (up = true), 100); },
    probe: async () => (up ? { figma: {} } : null),
  });
  ok(r.ok && spawned.root === ROOT && spawned.node === "/x/node" && spawned.port === 61813, "startHub starts the hub for this CreativeLink folder and waits for it");
  const noNode = await hub.startHub(link, { find: { exists: () => false, shell: () => null, env: {} }, spawnHub: () => { throw new Error("no"); } });
  ok(!noNode.ok && /Node\.js 18/.test(noNode.message), "startHub explains a missing Node.js");
  const noRoot = await hub.startHub(tmp, { node: "/x/node" });
  ok(!noRoot.ok && /Can't find CreativeLink/.test(noRoot.message), "startHub explains a panel that isn't inside CreativeLink");
  const down = await hub.startHub(link, { node: "/x/node", spawnHub: () => {}, probe: async () => null, timeoutMs: 300 });
  ok(!down.ok && down.message === "The hub didn't start." && down.log, "startHub reports a hub that never answers, with the log path");
  server.close();
}

// --- main.js in a fake CEP host -----------------------------------------------------------------------

console.log("CEP panel page (main.js)");
{
  const SCRIPT = readFileSync(join(PANELS, "cep", "js", "main.js"), "utf8");
  function element(id) {
    return {
      id, hidden: id === "frame" || id === "offline" || id === "start-error", textContent: "", disabled: false, src: "",
      listeners: {}, posted: [],
      addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
      click() { for (const fn of this.listeners.click || []) fn({}); },
      get contentWindow() { const self = this; return { postMessage: (m, origin) => self.posted.push({ m, origin }) }; },
    };
  }
  const els = Object.fromEntries(["frame", "checking", "offline", "offline-text", "start", "start-error"].map((id) => [id, element(id)]));
  let hubUp = false;
  const calls = [];
  const fakeHub = {
    ...hub,
    readLocal: () => ({}),
    probe: async () => (hubUp ? { figma: {} } : null),
    startHub: async (dir, o) => { calls.push({ dir, o }); hubUp = true; return { ok: true }; },
  };
  let bg = { red: 50, green: 50, blue: 50 };
  const cepListeners = {};
  const invoked = [];
  const intervals = [];
  const cepHost = {
    getHostEnvironment: () => JSON.stringify({ appName: "AEFT", appVersion: "27.0", appSkinInfo: { panelBackgroundColor: { color: bg } } }),
    addEventListener: (t, fn) => (cepListeners[t] = fn),
    invokeSync: (name, arg) => invoked.push([name, arg]),
  };
  const docEl = { attrs: {}, props: {}, setAttribute(k, v) { this.attrs[k] = v; }, style: { setProperty(k, v) { docEl.props[k] = v; } } };
  const window = { __adobe_cep__: cepHost, require: (p) => { if (!p.endsWith("/js/hub.cjs")) throw new Error(p); return fakeHub; } };
  const ctx = vm.createContext({
    window, location: { pathname: "/Users/x/Library/Application%20Support/Adobe/CEP/extensions/creativelink.panel/index.html", reload() {} },
    document: { getElementById: (id) => els[id], documentElement: docEl, title: "" },
    setInterval: (fn, ms) => intervals.push(fn), console, process, Promise, JSON,
  });
  vm.runInContext(SCRIPT, ctx, { filename: "panels/cep/js/main.js" });
  const tick = async () => { for (const fn of intervals) fn(); await sleep(20); };
  await sleep(20);
  ok(ctx.document.title === "CreativeLink :: AEFT", "window title names the host (shows in remote-debug lists)");
  ok(docEl.attrs["data-theme"] === "dark" && docEl.props["--bg"] === "#323232", "follows the app's panel colour");
  ok(!els.offline.hidden && els.checking.hidden && els.frame.hidden, "hub not running: shows the offline screen");
  ok(invoked.some(([n, xml]) => n === "setPanelFlyoutMenu" && xml.includes("Reload panel")), "installs a panel menu (Reload panel, Open in browser)");
  els.start.click();
  ok(els.start.disabled && els.start.textContent === "Starting…", "Start CreativeLink shows progress");
  await sleep(30);
  ok(calls.length === 1 && calls[0].dir === "/Users/x/Library/Application Support/Adobe/CEP/extensions/creativelink.panel" && calls[0].o.port === 61813, "Start CreativeLink starts the hub for this extension folder");
  ok(!els.frame.hidden && els.offline.hidden && els.frame.src === "http://127.0.0.1:61813/?host=ae&bg=323232", "then shows the web panel for After Effects in the app's colours");
  bg = { red: 240, green: 240, blue: 240 };
  cepListeners["com.adobe.csxs.events.ThemeColorChanged"]();
  ok(same(els.frame.posted.at(-1), { m: { type: "creativelink:theme", bg: "f0f0f0" }, origin: "http://127.0.0.1:61813" }) && docEl.attrs["data-theme"] === "light",
    "theme changes are passed to the web panel, only to the hub's origin");
  hubUp = false;
  await tick();
  ok(!els.frame.hidden, "one failed check (hub restarting) keeps the panel");
  await tick();
  ok(els.frame.hidden && !els.offline.hidden, "two in a row show the offline screen again");
  hubUp = true;
  els.frame.src = "";
  await tick();
  ok(!els.frame.hidden && els.frame.src.startsWith("http://127.0.0.1:61813/?host=ae"), "and the panel comes back when the hub does");
}

// --- install.sh ---------------------------------------------------------------------------------------

console.log("panels/install.sh");
{
  const cepDir = join(tmp, "CEP", "extensions");
  const stateDir = join(tmp, "state");
  const prefs = join(tmp, "prefs.json");
  // a stand-in for macOS `defaults` that keeps values in a JSON file
  const fakeDefaults = join(tmp, "defaults");
  writeFileSync(fakeDefaults, `#!/usr/bin/env node
const fs = require("fs"); const f = ${JSON.stringify(prefs)};
const db = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
const [cmd, domain, key, value] = process.argv.slice(2);
const k = domain + " " + key;
if (cmd === "read") { if (!(k in db)) { console.error("does not exist"); process.exit(1); } console.log(db[k]); }
else if (cmd === "write") db[k] = value;
else if (cmd === "delete") { if (!(k in db)) process.exit(1); delete db[k]; }
fs.writeFileSync(f, JSON.stringify(db));
`);
  chmodSync(fakeDefaults, 0o755);
  writeFileSync(prefs, JSON.stringify({ "com.adobe.CSXS.11 PlayerDebugMode": "0" }));
  const env = {
    ...process.env, CREATIVELINK_CEP_DIR: cepDir, CREATIVELINK_STATE_DIR: stateDir, CREATIVELINK_DEFAULTS: fakeDefaults,
    CREATIVELINK_CSXS_VERSIONS: "11 12", CREATIVELINK_NODE: "/opt/fake/node", CREATIVELINK_DIST_DIR: join(tmp, "dist"),
  };
  const sh = (...args) => execFileSync(join(PANELS, "install.sh"), args, { env, encoding: "utf8" });
  const db = () => JSON.parse(readFileSync(prefs, "utf8"));
  const link = join(cepDir, "creativelink.panel");
  const localJson = join(PANELS, "cep", "local.json");
  const debugFile = join(PANELS, "cep", ".debug");
  const hadLocal = existsSync(localJson) ? readFileSync(localJson) : null;
  const hadDebug = existsSync(debugFile) ? readFileSync(debugFile) : null;
  try {
    let out = sh("install", "--debug");
    ok(lstatSync(link).isSymbolicLink() && readlinkSync(link) === join(PANELS, "cep"), "install links panels/cep into the CEP extensions folder");
    ok(db()["com.adobe.CSXS.11 PlayerDebugMode"] === "1" && db()["com.adobe.CSXS.12 PlayerDebugMode"] === "1", "and sets PlayerDebugMode = 1 for each CEP version");
    ok(same(JSON.parse(readFileSync(localJson, "utf8")), { node: "/opt/fake/node" }), "records which node starts the hub");
    ok(readFileSync(debugFile, "utf8").includes('Port="13880"'), "--debug writes the remote debugging ports");
    ok(/Window > Extensions > CreativeLink/.test(out) && /Extensions \(legacy\)/.test(out), "tells you where to find the panel");
    sh("install");
    ok(readFileSync(join(stateDir, "cep-player-debug-mode.txt"), "utf8") === "11 0\n12 -\n", "re-installing keeps the values from before the first install");
    ok(!existsSync(debugFile), "re-installing without --debug turns remote debugging off again");
    out = sh("status");
    ok(out.includes("CEP 12 PlayerDebugMode: 1") && out.includes("-> " + join(PANELS, "cep")), "status shows the link and debug modes");
    out = sh("uninstall");
    ok(!existsSync(link), "uninstall removes the link");
    ok(db()["com.adobe.CSXS.11 PlayerDebugMode"] === "0" && !("com.adobe.CSXS.12 PlayerDebugMode" in db()), "and restores PlayerDebugMode (11 back to 0, 12 unset again)");
    ok(!existsSync(localJson) && !existsSync(debugFile) && !existsSync(stateDir), "and removes what install wrote");
    sh("uninstall");
    ok(db()["com.adobe.CSXS.11 PlayerDebugMode"] === "0", "a second uninstall changes nothing");
    mkdirSync(link, { recursive: true });
    let refused = false;
    try {
      execFileSync(join(PANELS, "install.sh"), ["install"], { env, stdio: "pipe" });
    } catch (e) {
      refused = /isn't a link made by this script/.test(String(e.stderr));
    }
    ok(refused && lstatSync(link).isDirectory(), "install won't replace a folder it didn't create");
    rmSync(link, { recursive: true });

    out = sh("package-uxp");
    const ccx = join(tmp, "dist", "creativelink-photoshop.ccx");
    const listing = execFileSync("unzip", ["-l", ccx], { encoding: "utf8" });
    ok(/\smanifest\.json\n/.test(listing) && /\sindex\.js\n/.test(listing) && /\slocal\.json\n/.test(listing), "package-uxp builds a .ccx with the manifest at its root");
    const local = JSON.parse(execFileSync("unzip", ["-p", ccx, "local.json"], { encoding: "utf8" }));
    ok(local.root === ROOT, "the package knows where CreativeLink lives (for Start CreativeLink)");

    // install-uxp / uninstall-uxp go through Adobe's plugin installer (a stand-in here)
    const upiaLog = join(tmp, "upia.log");
    const fakeUpia = join(tmp, "upia");
    writeFileSync(fakeUpia, `#!/bin/sh\necho "$@" >> ${JSON.stringify(upiaLog)}\n`);
    chmodSync(fakeUpia, 0o755);
    const upiaEnv = { ...env, CREATIVELINK_UPIA: fakeUpia };
    execFileSync(join(PANELS, "install.sh"), ["install-uxp"], { env: upiaEnv });
    execFileSync(join(PANELS, "install.sh"), ["uninstall-uxp"], { env: upiaEnv });
    ok(readFileSync(upiaLog, "utf8") === `--remove CreativeLink\n--install ${realpathSync(ccx)}\n--remove CreativeLink\n`, "install-uxp replaces the plugin with Adobe's plugin installer; uninstall-uxp removes it");
  } finally {
    if (hadLocal) writeFileSync(localJson, hadLocal);
    else rmSync(localJson, { force: true });
    if (hadDebug) writeFileSync(debugFile, hadDebug);
    else rmSync(debugFile, { force: true });
  }
}

// --- UXP plugin -------------------------------------------------------------------------------------------

console.log("Photoshop UXP plugin");
{
  const m = JSON.parse(readFileSync(join(PANELS, "uxp", "manifest.json"), "utf8"));
  ok(m.manifestVersion === 5 && m.host.app === "PS" && m.main === "index.html", "manifest v5 for Photoshop");
  ok(m.entrypoints.length === 1 && m.entrypoints[0].type === "panel" && m.entrypoints[0].label.default === "CreativeLink", "one panel entrypoint");
  // Photoshop 28's UXP refuses IP-literal URLs ("Manifest entry not found") even when listed; localhost works
  const js = readFileSync(join(PANELS, "uxp", "index.js"), "utf8");
  ok(m.requiredPermissions.network.domains.includes("http://localhost:61813") && js.includes('const HUB = "http://localhost:61813"'), "talks to the hub as localhost, which its network permission allows");
  ok(m.requiredPermissions.launchProcess.extensions.includes(".command") && existsSync(join(PANELS, "start-hub.command")), "may open start-hub.command");
  execFileSync(process.execPath, ["--check", join(PANELS, "uxp", "index.js")]);
  ok(true, "index.js parses");
}

console.log(`\n${step} checks passed`);
process.exit(0);
