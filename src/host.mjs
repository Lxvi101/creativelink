// Runs ExtendScript inside Illustrator, Photoshop or After Effects and returns the JSON the script wrote.
// macOS: AppleScript (`do javascript` for Ai/Ps, `DoScript` for Ae). Windows: COM / AfterFX -r (untested).
// Figma has no scripting bridge: it is reached through the hub (src/hub) and its plugin (figma/).
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";

const JSX_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "jsx");

export const APPS = {
  ai: { name: "Illustrator", bundleId: "com.adobe.illustrator", com: "Illustrator.Application", engine: "jsx", source: "illustrator" },
  ps: { name: "Photoshop", bundleId: "com.adobe.Photoshop", com: "Photoshop.Application", engine: "jsx", source: "photoshop" },
  ae: { name: "After Effects", bundleId: "com.adobe.AfterEffects.application", com: null, engine: "jsx", source: "aftereffects" },
  figma: { name: "Figma", bundleId: "com.figma.Desktop", com: null, engine: "plugin", source: "figma" },
};

export const APP_KEYS = Object.keys(APPS);

export function makeWorkDir() {
  return mkdtempSync(join(tmpdir(), "creativelink-"));
}

export function removeWorkDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${err.message}\n${stderr || ""}`.trim();
        reject(err);
      } else resolve(stdout);
    });
  });
}

/**
 * Compose lib + script, inject args, run it in the app, read back the result file.
 * @param {"ai"|"ps"|"ae"} app
 * @param {string} script  file name under jsx/
 * @param {object} args    passed to the script as CREATIVELINK_ARGS
 * @param {string} workDir per-run temp dir
 */
export async function runScript(app, script, args, workDir, { timeoutMs = 600_000 } = {}) {
  const target = APPS[app];
  if (!target || target.engine !== "jsx") throw new Error(`${app} has no ExtendScript engine`);
  const name = basename(script, ".jsx");
  const out = join(workDir, `${name}.out.json`);
  const fullArgs = { ...args, out, tmpDir: workDir };
  const source = [
    `var CREATIVELINK_ARGS = ${JSON.stringify(fullArgs)};`,
    readFileSync(join(JSX_DIR, "lib", "json.jsx"), "utf8"),
    readFileSync(join(JSX_DIR, "lib", "common.jsx"), "utf8"),
    readFileSync(join(JSX_DIR, "lib", `${app}.jsx`), "utf8"),
    readFileSync(isAbsolute(script) ? script : join(JSX_DIR, script), "utf8"),
    "creativelinkRun(main);",
  ].join("\n");
  const scriptPath = join(workDir, `${name}.run.jsx`);
  writeFileSync(scriptPath, source, "utf8");

  if (process.platform === "darwin") {
    if (!(await isRunning(app))) {
      const e = new Error(`${target.name} isn't running. Open it first.`);
      e.code = "NOT_RUNNING";
      throw e;
    }
    if (app === "ps") await assertPhotoshopReady();
    // The app id must be a literal so AppleScript can resolve the app's terminology at compile time.
    const verb = app === "ae" ? "DoScript" : "do javascript";
    const as = [
      "on run argv",
      "with timeout of 900 seconds",
      // try/catch: a syntax error would otherwise raise a modal alert (Ae) that blocks every later script
      `tell application id "${target.bundleId}" to ${verb} ("try{$.evalFile(new File(\\"" & (item 1 of argv) & "\\"))}catch(e){'CREATIVELINK_EVAL_ERROR: '+e+(e.line?' (line '+e.line+')':'')}")`,
      "end timeout",
      "end run",
    ];
    const flags = as.flatMap((l) => ["-e", l]);
    let reply;
    try {
      reply = String(await run("osascript", [...flags, scriptPath], timeoutMs));
    } catch (err) {
      // a dialog opened while the script ran: the Apple Event times out (-1712)
      if (app === "ps" && /-1712|timed out/i.test(err.message)) throw photoshopModalError(await photoshopHasDialog());
      throw err;
    }
    if (reply.indexOf("CREATIVELINK_EVAL_ERROR: ") >= 0 && !existsSync(out)) {
      const e = new Error(reply.slice(reply.indexOf("CREATIVELINK_EVAL_ERROR: ") + 20).trim());
      e.code = "SCRIPT_ERROR";
      throw e;
    }
  } else if (process.platform === "win32") {
    if (app === "ae") throw new Error("After Effects on Windows: run AfterFX.exe -r <script> (not wired up yet)");
    const ps = `$a = New-Object -ComObject "${target.com}"; [void]$a.DoJavaScriptFile("${scriptPath.replace(/"/g, '`"')}")`;
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], timeoutMs);
  } else {
    throw new Error("Only macOS and Windows can script Adobe apps.");
  }

  if (!existsSync(out)) {
    const hint = app === "ae" ? ' In After Effects, enable Settings > Scripting & Expressions > "Allow Scripts to Write Files and Access Network".' : "";
    throw new Error(`${target.name} script produced no output (${script}).${hint}`);
  }
  const result = JSON.parse(readFileSync(out, "utf8"));
  if (result && result.error) {
    const e = new Error(result.message || result.error);
    e.code = result.error;
    throw e;
  }
  return result;
}

// Photoshop doesn't answer scripts while a dialog (an alert, Save As, a filter dialog…) is open or it is busy:
// `do javascript` is queued and the Apple Event times out (-1712), as does any other Photoshop command. So ping
// it with a short timeout first; when that times out, System Events tells a dialog (a window with subrole
// AXDialog) from plain busyness. System Events needs Accessibility access; without it the message stays generic.
async function photoshopHasDialog() {
  try {
    const out = await run(
      "osascript",
      ["-e", `tell application "System Events" to tell (first process whose bundle identifier is "${APPS.ps.bundleId}") to get subrole of every window`],
      5_000
    );
    return /AXDialog|AXSystemDialog/.test(out);
  } catch {
    return false;
  }
}

function photoshopModalError(dialog) {
  const e = new Error(
    dialog
      ? "Photoshop has a dialog open. Close it and try again."
      : "Photoshop is busy (it isn't answering scripts). Finish or cancel what it is doing, close any open dialog and try again."
  );
  e.code = "MODAL";
  return e;
}

async function pingPhotoshop(timeoutSeconds) {
  const ping = ["with timeout of " + timeoutSeconds + " seconds", `tell application id "${APPS.ps.bundleId}" to do javascript "1"`, "end timeout"];
  try {
    await run("osascript", ping.flatMap((l) => ["-e", l]), (timeoutSeconds + 5) * 1000);
    return true;
  } catch (e) {
    if (/-1712|timed out/i.test(e.message) || e.killed) return false;
    throw e;
  }
}

// A dialog fails fast; plain busyness (still rendering after the last script, autosave…) gets a second, longer try.
async function assertPhotoshopReady() {
  if (await pingPhotoshop(3)) return;
  if (await photoshopHasDialog()) throw photoshopModalError(true);
  if (await pingPhotoshop(30)) return;
  throw photoshopModalError(await photoshopHasDialog());
}

/** True when the app is running (never launches it). */
export async function isRunning(app) {
  if (process.platform !== "darwin") return true;
  const out = await run("osascript", ["-e", `application id "${APPS[app].bundleId}" is running`], 10_000);
  return out.trim() === "true";
}

/** Key of the frontmost supported app on macOS ("ai", "ps", "ae", "figma") or null. */
export async function frontmostApp() {
  if (process.platform !== "darwin") return null;
  const id = (
    await run("osascript", ["-e", 'tell application "System Events" to get bundle identifier of first process whose frontmost is true'], 10_000)
  ).trim().toLowerCase();
  for (const key of APP_KEYS) if (id === APPS[key].bundleId.toLowerCase()) return key;
  return null;
}

/** Launch an app without stealing focus (dev/test helper; the CLI itself never launches apps). */
export async function launch(app) {
  if (process.platform !== "darwin") return;
  await run("open", ["-g", "-b", APPS[app].bundleId], 30_000);
}

export async function activate(app) {
  if (process.platform !== "darwin") return;
  await run("osascript", ["-e", `tell application id "${APPS[app].bundleId}" to activate`], 10_000);
}
