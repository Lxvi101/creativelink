// Onboarding: `creativelink setup` finds Illustrator, Photoshop, After Effects and Figma and connects each one:
// macOS automation permission, After Effects' "Allow Scripts to Write Files and Access Network", the in-app
// panels (CEP for Ae/Ai, UXP plugin for Ps), the Figma plugin, and the background service. Every step reports
// ok / skipped / action needed, and it is safe to run again at any time.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { APPS, isRunning } from "./host.mjs";
import { installService, serviceStatus } from "./service.mjs";
import { VERSION, installedHome } from "./update.mjs";
import { loadSettings, saveSettings } from "./settings.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PANELS = join(ROOT, "panels", "install.sh");
// panels point at ~/.creativelink/current in an installed copy, so they follow updates
const panelEnv = () => ({ ...process.env, ...(installedHome() ? { CREATIVELINK_ROOT: join(installedHome(), "current") } : {}) });

function run(cmd, args, opts = {}) {
  return new Promise((res) =>
    execFile(cmd, args, { timeout: 120_000, ...opts }, (err, stdout, stderr) => res({ ok: !err, code: err ? err.code : 0, out: `${stdout || ""}${stderr || ""}`.trim() })),
  );
}

/** Installed Adobe apps (newest non-beta per kind) and Figma: { ai: { name, path, version }, ... }. */
export function detectApps(appsDir = process.env.CREATIVELINK_APPS_DIR || "/Applications") {
  const found = {};
  let entries = [];
  try {
    entries = readdirSync(appsDir);
  } catch {}
  const kinds = [
    ["ai", /^Adobe Illustrator (\d{4})$/, "Adobe Illustrator"],
    ["ps", /^Adobe Photoshop (\d{4})$/, "Adobe Photoshop"],
    ["ae", /^Adobe After Effects (\d{4})$/, "Adobe After Effects"],
  ];
  for (const [key, re, base] of kinds) {
    const years = entries.map((e) => re.exec(e)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
    if (years.length) {
      const dir = join(appsDir, `${base} ${years[0]}`);
      found[key] = { name: `${base} ${years[0]}`, path: dir, year: years[0] };
    }
  }
  if (entries.includes("Figma.app")) found.figma = { name: "Figma", path: join(appsDir, "Figma.app") };
  return found;
}

// ---- After Effects: Allow Scripts to Write Files and Access Network --------------------------------------
const AE_PREF_SECTION = "Main Pref Section v2";
const AE_PREF_KEY = "Pref_SCRIPTING_FILE_NETWORK_SECURITY";

/** Turn the preference on in every After Effects prefs file (used when Ae isn't running). Returns files changed. */
export function enableAeScriptingInPrefs(prefsRoot = join(homedir(), "Library", "Preferences", "Adobe", "After Effects")) {
  const changed = [];
  let versions = [];
  try {
    versions = readdirSync(prefsRoot);
  } catch {
    return changed;
  }
  for (const v of versions) {
    const file = join(prefsRoot, v, `Adobe After Effects ${v} Prefs.txt`);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "latin1");
    const nl = text.includes("\r") && !text.includes("\n") ? "\r" : "\n";
    const keyRe = new RegExp(`("${AE_PREF_KEY}"\\s*=\\s*)"?0?0?"?`);
    let next;
    if (keyRe.test(text)) next = text.replace(new RegExp(`"${AE_PREF_KEY}"\\s*=\\s*"[^"]*"`), `"${AE_PREF_KEY}" = "1"`);
    else {
      const header = `["${AE_PREF_SECTION}"]`;
      const at = text.indexOf(header);
      if (at < 0) continue;
      const end = at + header.length;
      next = `${text.slice(0, end)}${nl}\t"${AE_PREF_KEY}" = "1"${text.slice(end)}`;
    }
    if (next !== text) {
      writeFileSync(file, next, "latin1");
      changed.push(file);
    }
  }
  return changed;
}

async function aeScriptingStep() {
  if (await isRunning("ae").catch(() => false)) {
    // a running After Effects keeps its own copy of the prefs: set it through scripting
    const js = `app.preferences.savePrefAsString("${AE_PREF_SECTION}", "${AE_PREF_KEY}", "1", PREFType.PREF_Type_MACHINE_SPECIFIC); app.preferences.saveToDisk(); app.preferences.reload(); app.preferences.getPrefAsString("${AE_PREF_SECTION}", "${AE_PREF_KEY}", PREFType.PREF_Type_MACHINE_SPECIFIC);`;
    const r = await run("osascript", ["-e", "with timeout of 30 seconds", "-e", `tell application id "${APPS.ae.bundleId}" to DoScript "${js.replace(/"/g, '\\"')}"`, "-e", "end timeout"]);
    if (r.ok) return { status: "ok", text: "scripts may write files and use the network" };
    return { status: "action", text: "turn on Settings → Scripting & Expressions → Allow Scripts to Write Files and Access Network", detail: r.out };
  }
  const changed = enableAeScriptingInPrefs();
  return { status: "ok", text: changed.length ? "scripts may write files and use the network (set in its preferences)" : "already allowed to write files and use the network" };
}

// ---- macOS automation permission ---------------------------------------------------------------------
async function automationStep(key) {
  if (!(await isRunning(key).catch(() => false))) return { status: "skip", text: "not running: macOS asks for permission the first time CreativeLink talks to it" };
  const r = await run("osascript", ["-e", "with timeout of 20 seconds", "-e", `tell application id "${APPS[key].bundleId}" to get name`, "-e", "end timeout"]);
  if (r.ok) return { status: "ok", text: "CreativeLink may control it" };
  if (/-1743|not authori[sz]ed/i.test(r.out))
    return { status: "action", text: "allow it in System Settings → Privacy & Security → Automation (your terminal → this app)" };
  return { status: "action", text: `couldn't reach it (${r.out.split("\n").pop()})` };
}

// ---- panels ---------------------------------------------------------------------------------------------
async function cepStep() {
  const r = await run("/bin/sh", [PANELS, "install"], { env: panelEnv() });
  if (!r.ok) return { status: "action", text: "couldn't install the panel", detail: r.out };
  return { status: "ok", text: "panel installed: Window → Extensions → CreativeLink (restart the app if it's open)" };
}

async function uxpStep() {
  const r = await run("/bin/sh", [PANELS, "install-uxp"], { env: panelEnv() });
  if (!r.ok) return { status: "action", text: "couldn't install the Photoshop plugin", detail: r.out };
  return { status: "ok", text: "plugin installed: Plugins → CreativeLink" };
}

async function figmaStep(ask, opts) {
  const manifest = join(installedHome() ? join(installedHome(), "current") : ROOT, "figma", "manifest.json");
  const settings = loadSettings();
  if (settings.setup && settings.setup.figma === "done" && !opts.figma) {
    return { status: "ok", text: "plugin imported earlier (run `creativelink setup --figma` to see the steps again)" };
  }
  await run("/bin/sh", ["-c", `printf '%s' "$0" | pbcopy`, manifest]);
  const lines = [
    "Figma doesn't let other programs install plugins, so this one step is yours (once):",
    "  1. Open any design file in the Figma desktop app.",
    "  2. Menu → Plugins → Development → Import plugin from manifest…",
    `  3. Press ⌘⇧G, paste (the path is on your clipboard) and press Return: ${manifest}`,
    "  Then run it from Plugins → Development → CreativeLink. It connects by itself.",
  ];
  if (!opts.yes && !opts.afterUpdate) {
    console.log(lines.join("\n"));
    await run("open", ["-a", "Figma"]);
    const answer = await ask("  Done? [Y/n] ");
    if (!/^n/i.test(answer)) {
      saveSettings({ setup: { figma: "done" } });
      return { status: "ok", text: "plugin imported" };
    }
  }
  return { status: "action", text: `import ${manifest} in Figma (Plugins → Development → Import plugin from manifest…)` };
}

async function serviceStep() {
  try {
    const s = await installService();
    return s.running || s.loaded ? { status: "ok", text: "runs at login (panels, Figma and automatic updates)" } : { status: "action", text: "installed but not running yet", detail: s.plist };
  } catch (e) {
    return { status: "action", text: "couldn't start the background service", detail: e.message };
  }
}

const MARK = { ok: "✓", skip: "–", action: "!" };

/**
 * Run the onboarding. opts: { yes, afterUpdate, figma, noService, log }
 * @returns {Promise<{ steps: Array<{ app, step, status, text, detail? }>, actions: number }>}
 */
export async function runSetup(opts = {}) {
  const log = opts.log || ((s) => console.log(s));
  const interactive = !opts.yes && !opts.afterUpdate && process.stdin.isTTY;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (q) => (rl ? rl.question(q) : "");
  const steps = [];
  const add = (app, step, r) => {
    steps.push({ app, step, ...r });
    log(`  ${MARK[r.status]} ${app.padEnd(15)} ${step}: ${r.text}`);
    if (r.detail && r.status !== "ok") log(`      ${r.detail.split("\n").slice(-2).join(" ")}`);
  };
  try {
    if (!opts.afterUpdate) log(`CreativeLink ${VERSION}: connecting your apps\n`);
    const apps = detectApps();
    const names = { ai: "Illustrator", ps: "Photoshop", ae: "After Effects", figma: "Figma" };
    if (!Object.keys(apps).length) log("  No Adobe apps or Figma found in /Applications. Install one, then run `creativelink setup` again.");

    if (opts.afterUpdate) {
      // only what an update can change: panel links and the Photoshop plugin
      if (apps.ae || apps.ai) add("Ae / Ai", "panel", await cepStep());
      if (apps.ps) add("Photoshop", "plugin", await uxpStep());
      return { steps, actions: steps.filter((s) => s.status === "action").length };
    }

    for (const key of ["ai", "ps", "ae"]) {
      if (!apps[key]) {
        add(names[key], "found", { status: "skip", text: "not installed" });
        continue;
      }
      add(names[key], "found", { status: "ok", text: apps[key].name });
      add(names[key], "permission", await automationStep(key));
      if (key === "ae") add(names[key], "scripting", await aeScriptingStep());
    }
    if (apps.ae || apps.ai) add(apps.ae && apps.ai ? "Ae / Ai" : apps.ae ? "After Effects" : "Illustrator", "panel", await cepStep());
    if (apps.ps) add("Photoshop", "plugin", await uxpStep());
    if (apps.figma) add("Figma", "plugin", await figmaStep(ask, opts));
    else add("Figma", "found", { status: "skip", text: "desktop app not installed (the browser version can't reach your Mac)" });
    if (!opts.noService) add("CreativeLink", "service", await serviceStep());

    saveSettings({ setup: { version: VERSION, completedAt: new Date().toISOString() } });
    const actions = steps.filter((s) => s.status === "action").length;
    log(
      actions
        ? `\n${actions} step(s) need you (marked !). Run \`creativelink setup\` again any time.`
        : "\nAll set. Select something in one app and run `creativelink send <app>`, or use the panels.",
    );
    return { steps, actions };
  } finally {
    if (rl) rl.close();
  }
}

export { serviceStatus };
