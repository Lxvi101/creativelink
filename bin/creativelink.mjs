#!/usr/bin/env node
// creativelink: move artwork between Illustrator, Photoshop, After Effects and Figma as native, editable layers.
import { writeFileSync, readFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { frontmostApp, activate, isRunning, APPS, APP_KEYS } from "../src/host.mjs";
import { transfer, readDocument, runTool, creativelinkError } from "../src/transfer.mjs";
import { hubPort, hubApps, hubTransfer, hubRead, hubLogFile } from "../src/hub/client.mjs";
import { VERSION, REPO, installedHome, checkForUpdate, installUpdate, autoUpdate, readUpdateState } from "../src/update.mjs";
import { settingsFile, loadSettings, saveSettings, settingFromPath, applySettings, AE_TOOLS } from "../src/settings.mjs";

const PKG = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

const HELP = `creativelink - move artwork between Illustrator, Photoshop, After Effects and Figma

Usage:
  creativelink send [to]        Send from the frontmost app to <to>, or to its default target
  creativelink <from>2<to>      Send between two apps: ai2ps, ps2ai, ai2ae, ae2ai, ps2ae, ae2ps,
                                ai2figma, figma2ai, ps2figma, figma2ps, ae2figma, figma2ae
  creativelink setup            Connect your apps (permissions, panels, Figma plugin, background service)
  creativelink update           Install the newest release (--check only looks)
  creativelink status           Show which apps are running, the service and the version
  creativelink hub              Run the hub (web panel + Figma bridge) in the foreground
  creativelink service <start|stop|status>
                                The background service that runs the hub at login
  creativelink ae <tool>        After Effects group tools on the selected layers:
                                precomp, decomp, toggle (group visibility), delete (group layers)
  creativelink config [set <key> <value>]
                                Show or change settings, e.g. "creativelink config set ae.groupMode single"
  creativelink dump <app> [file]
                                Write what the app would send as CreativeLink JSON (debugging)
  creativelink uninstall        Remove the panels, the service and the installed app

Apps: ai (Illustrator), ps (Photoshop), ae (After Effects), figma (Figma, via the hub and its plugin)

Options:
  --what <kind>   layers (default), artboard, guides, swatches, file, sequence
  --raster        Send layers as images
  --pixel         1 pt = 1 px in Photoshop (default whenever Ae or Figma is involved)
  --physical      Keep print size in Photoshop (default for Ai <-> Ps)
  --scale <n>     Raster export scale (default: the "scale" setting, 1)
  --flatten       Send the whole selection as one image (implies --raster)
  --merge         After Effects: one shape layer per top-level group (the default)
  --split         After Effects: one layer per shape, groups as parent nulls
  --single        After Effects: everything in one shape layer
  --update        After Effects: restyle the selected layers/properties instead of adding layers
  --switch        Bring the target app to the front afterwards
  --keep          Keep the temp folder (JSON + images)
  --json          Print the result as JSON
  --to <app>      dump only: size rasters for this target
  --yes           setup / uninstall: don't ask

Settings live in ${configFile().replace(homedir(), "~")}.
Web panel: http://127.0.0.1:${hubPort()}/ while the hub runs.
`;

const ALIASES = {
  ai: "ai", illustrator: "ai",
  ps: "ps", photoshop: "ps",
  ae: "ae", aftereffects: "ae", "after-effects": "ae", aftereffect: "ae",
  figma: "figma", fig: "figma",
};
const BOOL_FLAGS = new Set(["yes", "check", "figma", "after-update", "auto", "quiet", "raster", "flatten", "pixel", "physical", "merge", "split", "single", "update", "switch", "keep", "json", "help", "version"]);
const VALUE_FLAGS = new Set(["what", "scale", "to"]);
const DEFAULT_TARGETS = { ai: "ps", ps: "ai", ae: "ai", figma: "ae" };

function usage(message) {
  return creativelinkError("USAGE", message);
}

function appKey(name) {
  const k = ALIASES[String(name || "").toLowerCase()];
  if (!k) throw usage(`Unknown app "${name}" (ai, ps, ae, figma).`);
  return k;
}

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") opts.help = true;
    else if (a.startsWith("--")) {
      let [name, value] = a.slice(2).split(/=(.*)/s, 2);
      if (BOOL_FLAGS.has(name)) {
        if (value !== undefined) throw usage(`--${name} takes no value.`);
        opts[name] = true;
      } else if (VALUE_FLAGS.has(name)) {
        if (value === undefined) value = argv[++i];
        if (value === undefined || value.startsWith("--")) throw usage(`--${name} needs a value.`);
        opts[name] = value;
      } else throw usage(`Unknown option --${name}.`);
    } else opts._.push(a);
  }
  if (opts.pixel && opts.physical) throw usage("Use either --pixel or --physical.");
  if ([opts.merge, opts.split, opts.single].filter(Boolean).length > 1) throw usage("Use only one of --merge, --split and --single.");
  return opts;
}

// ---- config --------------------------------------------------------------------

export function configFile() {
  return settingsFile();
}

/** Default "send" targets per source app; creates the config file with defaults on first use. */
export function loadDefaultTargets(file = configFile()) {
  return { ...DEFAULT_TARGETS, ...loadSettings(file).targets };
}

// ---- transfers -------------------------------------------------------------------

function transferOptions(from, to, opts, settings) {
  let groupMode;
  if (opts.merge) groupMode = "merge";
  else if (opts.split) groupMode = "split";
  else if (opts.single) groupMode = "single";
  return applySettings(
    {
      from,
      to,
      what: opts.what,
      raster: !!opts.raster,
      flatten: !!opts.flatten,
      mode: opts.pixel ? "pixel" : opts.physical ? "physical" : undefined,
      scale: opts.scale,
      keep: !!opts.keep,
      groupMode,
      update: !!opts.update,
      switch: opts.switch ? true : undefined,
    },
    settings,
  );
}

async function runTransfer(from, to, opts) {
  const o = transferOptions(from, to, opts, loadSettings());
  const viaHub = from === "figma" || to === "figma";
  const result = viaHub ? await hubTransfer(o) : await transfer(o);
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } else {
    console.log(result.summary);
    for (const w of result.warnings || []) console.warn(`  warning: ${w}`);
    if (result.assetsDir) console.log(`  images saved in ${result.assetsDir}`);
    if (opts.keep && result.workDir) console.log(`  temp files kept in ${result.workDir}`);
  }
  // never launch an app: only bring it forward when it's already running (Figma may live in a browser)
  if (o.switch && (await isRunning(to).catch(() => false))) await activate(to);
}

async function send(opts) {
  const from = await frontmostApp();
  if (!from) throw creativelinkError("NO_SOURCE", "Bring Illustrator, Photoshop, After Effects or Figma to the front first.");
  const to = opts._[1] ? appKey(opts._[1]) : loadDefaultTargets()[from];
  return runTransfer(from, to, opts);
}

async function dump(opts) {
  const app = appKey(opts._[1]);
  const o = { ...transferOptions(app, opts.to ? appKey(opts.to) : undefined, opts, loadSettings()), keep: true };
  const { doc, workDir } = app === "figma" ? await hubRead(o) : await readDocument(o);
  const json = JSON.stringify(doc, null, 2);
  if (opts._[2]) writeFileSync(opts._[2], json);
  else console.log(json);
  console.error(`images (if any) are in ${workDir}`);
}

async function status(opts) {
  const port = hubPort();
  const [running, hub] = await Promise.all([
    Promise.all(APP_KEYS.map((a) => isRunning(a).catch(() => false))),
    hubApps({ port }),
  ]);
  const apps = {};
  APP_KEYS.forEach((a, i) => (apps[a] = { running: running[i] }));
  apps.figma.connected = !!(hub && hub.figma.connected);
  apps.figma.name = hub ? hub.figma.name : null;
  const targets = loadDefaultTargets();
  const { serviceStatus } = await import("../src/service.mjs");
  const svc = await serviceStatus().catch(() => ({}));
  const upd = readUpdateState();
  const info = { version: VERSION, installed: !!installedHome(), apps, hub: { running: !!hub, url: `http://127.0.0.1:${port}/` }, service: svc, latest: upd.latest ? upd.latest.version : null, defaultTargets: targets, config: configFile() };
  if (opts.json) return console.log(JSON.stringify(info, null, 2));
  const row = (label, text) => console.log(`${label.padEnd(15)}${text}`);
  for (const a of ["ai", "ps", "ae"]) row(APPS[a].name, apps[a].running ? "running" : "not running");
  const fig = apps.figma.connected
    ? `plugin connected${apps.figma.name ? ` ("${apps.figma.name}")` : ""}`
    : hub
      ? "plugin not connected (Plugins → Development → CreativeLink)"
      : "plugin not connected (hub not running)";
  row("Figma", fig);
  row("Hub", hub ? `running at ${info.hub.url}` : "not running (starts on the first Figma transfer, or run: creativelink hub)");
  row("Send targets", APP_KEYS.map((a) => `${a} -> ${targets[a]}`).join(", "));
  row("Service", svc.running ? `running (pid ${svc.pid})` : svc.installed ? "installed, not running" : "not installed (creativelink setup)");
  row("Version", `${VERSION}${info.latest && info.latest !== VERSION ? ` (${info.latest} available: creativelink update)` : ""}${info.installed ? "" : " (checkout)"}`);
}

async function aeTool(opts) {
  const tool = String(opts._[1] || "").toLowerCase();
  if (!AE_TOOLS.includes(tool)) throw usage(`Usage: creativelink ae <${AE_TOOLS.join("|")}>`);
  const r = await runTool({ app: "ae", tool, collapse: loadSettings().ae.collapse });
  if (opts.json) return console.log(JSON.stringify({ ok: true, summary: r.summary, warnings: r.warnings }, null, 2));
  console.log(r.summary);
  for (const w of r.warnings) console.warn(`  warning: ${w}`);
}

function config(opts) {
  const file = configFile();
  if (opts._[1] === "set") {
    if (opts._.length !== 4) throw usage('Usage: creativelink config set <key> <value>, e.g. "creativelink config set ae.groupMode single"');
    const before = JSON.stringify(loadSettings(file));
    const next = saveSettings(settingFromPath(opts._[2], opts._[3]), file);
    if (JSON.stringify(next) === before) throw usage(`"${opts._[2]}" can't be set to "${opts._[3]}".`);
    return console.log(JSON.stringify(next, null, 2));
  }
  if (opts._[1] && opts._[1] !== "get") throw usage("Usage: creativelink config [set <key> <value>]");
  const s = loadSettings(file);
  if (opts.json) return console.log(JSON.stringify({ file, settings: s }, null, 2));
  console.log(`${file.replace(homedir(), "~")}\n${JSON.stringify(s, null, 2)}`);
}

async function setup(opts) {
  const { runSetup } = await import("../src/setup.mjs");
  const r = await runSetup({ yes: !!opts.yes, afterUpdate: !!opts["after-update"], figma: !!opts.figma });
  if (opts.json) console.log(JSON.stringify({ ok: true, ...r }, null, 2));
}

async function update(opts) {
  const info = await checkForUpdate({ force: !opts.auto });
  if (opts.check || !info.available) {
    if (opts.auto) return;
    if (info.error) throw creativelinkError("UPDATE_CHECK", `Couldn't check for updates: ${info.error}`);
    console.log(info.available ? `CreativeLink ${info.latest} is available (you have ${info.current}). Run: creativelink update` : `CreativeLink ${info.current} is up to date.`);
    return;
  }
  if (!installedHome()) {
    if (opts.auto) return;
    console.log(`CreativeLink ${info.latest} is available (you have ${info.current}). This copy runs from a checkout of ${REPO}; update it with git pull.`);
    return;
  }
  const r = await installUpdate(info.release, { log: opts.auto ? () => {} : (l) => console.log(l) });
  if (opts.auto) return;
  console.log(`CreativeLink ${r.version} is installed${r.previous ? ` (was ${r.previous})` : ""}.`);
  const { serviceStatus, restartService } = await import("../src/service.mjs");
  if ((await serviceStatus()).loaded) {
    await restartService();
    console.log("The background service restarted with the new version.");
  }
}

async function service(opts) {
  const svc = await import("../src/service.mjs");
  const what = opts._[1] || "status";
  if (what === "start") await svc.installService();
  else if (what === "stop") await svc.removeService();
  else if (what !== "status") throw usage("Usage: creativelink service <start|stop|status>");
  const s = await svc.serviceStatus();
  if (opts.json) return console.log(JSON.stringify(s, null, 2));
  console.log(s.running ? `Running (pid ${s.pid}); log: ${s.log.replace(homedir(), "~")}` : s.installed ? "Installed but not running" : "Not installed (creativelink service start)");
}

async function uninstall(opts) {
  if (!opts.yes && process.stdin.isTTY) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question("Remove CreativeLink, its panels and its background service? Your settings stay. [y/N] ");
    rl.close();
    if (!/^y/i.test(a)) return;
  }
  const { execFileSync } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  const svc = await import("../src/service.mjs");
  await svc.removeService();
  const panels = join(dirname(fileURLToPath(import.meta.url)), "..", "panels", "install.sh");
  for (const step of ["uninstall", "uninstall-uxp"]) {
    try {
      execFileSync("/bin/sh", [panels, step], { stdio: "ignore", timeout: 120_000 });
    } catch {}
  }
  const home = installedHome();
  for (const link of ["/usr/local/bin/creativelink", join(homedir(), ".local", "bin", "creativelink")]) {
    try {
      if (realpathSync(link).startsWith(realpathSync(home || "/nonexistent"))) rmSync(link, { force: true });
    } catch {}
  }
  if (home) rmSync(home, { recursive: true, force: true });
  console.log(`CreativeLink is removed. Settings stay in ${configFile().replace(homedir(), "~")}.`);
}

async function hub() {
  const { startHub } = await import("../src/hub/server.mjs");
  const port = hubPort();
  let h;
  try {
    h = await startHub({ port });
  } catch (e) {
    if (e.code === "EADDRINUSE") {
      const other = await hubApps({ port });
      throw creativelinkError("HUB_RUNNING", other ? `The hub is already running at http://127.0.0.1:${port}/` : `Port ${port} is in use by another program.`);
    }
    throw e;
  }
  console.log(`CreativeLink hub ${PKG.version} at ${h.url} (Figma plugin: ws://127.0.0.1:${h.port}/ws). Ctrl-C to stop.`);
  const stop = async () => {
    await h.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Automatic updates (installed copies): check shortly after start, then every 6 hours. Under the background
  // service the hub then exits and launchd starts the new version; run by hand it just says so.
  const tick = async () => {
    let s;
    try {
      s = loadSettings();
    } catch {
      return;
    }
    if (s.autoUpdate === false || !installedHome()) return;
    const r = await autoUpdate({ log: (line) => console.log(`[update] ${line}`) });
    if (!r.updated) return;
    console.log(`[update] CreativeLink ${r.version} is installed.`);
    if (process.env.CREATIVELINK_SERVICE) {
      await h.close();
      process.exit(0);
    } else console.log("[update] Restart the hub to use it.");
  };
  setTimeout(tick, 30_000).unref?.();
  setInterval(tick, 6 * 3600_000).unref?.();
  await new Promise(() => {}); // run until stopped
}

async function main(argv) {
  const opts = parseArgs(argv);
  const cmd = opts._[0];
  if (opts.version) return console.log(PKG.version);
  if (!cmd || opts.help || cmd === "help") return console.log(HELP);
  const pair = /^(ai|ps|ae|figma)2(ai|ps|ae|figma)$/.exec(cmd);
  if (pair) return runTransfer(pair[1], pair[2], opts);
  if (cmd === "send") return send(opts);
  if (cmd === "dump") return dump(opts);
  if (cmd === "status") return status(opts);
  if (cmd === "hub") return hub();
  if (cmd === "ae") return aeTool(opts);
  if (cmd === "setup") return setup(opts);
  if (cmd === "update") return update(opts);
  if (cmd === "service") return service(opts);
  if (cmd === "uninstall") return uninstall(opts);
  if (cmd === "version") return console.log(PKG.version);
  if (cmd === "config") return config(opts);
  throw usage(`Unknown command "${cmd}". Run creativelink --help.`);
}

function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1] || "").href;
  }
}

// Installed copies look for updates in the background after ordinary commands (at most every 6 hours),
// in a detached process so the command itself never waits for the network.
async function maybeBackgroundUpdate(argv) {
  const cmd = argv[0];
  if (!cmd || ["update", "hub", "setup", "uninstall", "service"].includes(cmd) || process.env.CREATIVELINK_NO_UPDATE) return;
  if (!installedHome()) return;
  let s;
  try {
    s = loadSettings();
  } catch {
    return;
  }
  if (s.autoUpdate === false) return;
  const st = readUpdateState();
  if (st.checkedAt && Date.now() - st.checkedAt < 6 * 3600_000) return;
  const { spawn } = await import("node:child_process");
  spawn(process.execPath, [fileURLToPath(import.meta.url), "update", "--auto"], { detached: true, stdio: "ignore" }).unref();
}

if (isMain()) {
  const argv = process.argv.slice(2);
  main(argv)
    .catch((e) => {
      if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: { code: e.code || "ERROR", message: e.message } }, null, 2));
      else console.error(`creativelink: ${e.message}`);
      process.exitCode = e.code === "USAGE" ? 2 : 1;
    })
    .finally(() => maybeBackgroundUpdate(argv).catch(() => {}));
}
