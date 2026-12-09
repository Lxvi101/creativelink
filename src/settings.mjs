// User settings (~/.config/creativelink/config.json): default "send" targets plus transfer preferences.
// Shared by the CLI and the hub (web panel, in-app panels, Figma plugin commands).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

export const APP_IDS = ["ai", "ps", "ae", "figma"];
export const GROUP_MODES = ["merge", "split", "single"];
export const AE_TOOLS = ["precomp", "decomp", "toggle", "delete"];

export const DEFAULT_SETTINGS = Object.freeze({
  targets: { ai: "ps", ps: "ai", ae: "ai", figma: "ae" },
  scale: 1, // raster export scale
  switch: false, // bring the target app to the front after a transfer
  autoUpdate: true, // install new releases in the background (installed copies only)
  ae: {
    groupMode: "merge", // the default: one shape layer per top-level group
    scaleToComp: false, // scale the incoming artboard to the comp's width
    collapse: false, // collapse transformations on precomp layers
    placeholders: true, // disabled placeholder fill/stroke on shapes without one
    assets: "./CreativeLink Assets", // footage folder: relative to the saved .aep, or absolute
    comps: false, // Figma frames, components and instances become precomps
  },
});

const ALIASES = { illustrator: "ai", photoshop: "ps", aftereffects: "ae", "after-effects": "ae", fig: "figma" };

export function settingsFile() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "creativelink", "config.json");
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function appId(v) {
  const s = String(v || "").toLowerCase();
  return APP_IDS.includes(s) ? s : ALIASES[s];
}

/** Merge `input` onto `base`, keeping only known keys with valid values. Unknown or invalid values are ignored. */
export function mergeSettings(base, input) {
  const out = clone(base);
  if (!input || typeof input !== "object") return out;
  const targets = input.targets && typeof input.targets === "object" ? input.targets : {};
  // version 1 files are a flat { ai: "ps", ... } map
  for (const from of APP_IDS) {
    const raw = from in targets ? targets[from] : typeof input[from] === "string" ? input[from] : undefined;
    const to = raw === undefined ? undefined : appId(raw);
    if (to && to !== from) out.targets[from] = to;
  }
  if (input.scale !== undefined) {
    const n = Number(input.scale);
    if (n > 0 && n <= 16) out.scale = n;
  }
  if (typeof input.switch === "boolean") out.switch = input.switch;
  if (typeof input.autoUpdate === "boolean") out.autoUpdate = input.autoUpdate;
  if (input.setup && typeof input.setup === "object") {
    out.setup = { ...(out.setup || {}) };
    for (const k of ["version", "completedAt", "figma"]) if (typeof input.setup[k] === "string") out.setup[k] = input.setup[k];
  }
  const ae = input.ae && typeof input.ae === "object" ? input.ae : {};
  if (GROUP_MODES.includes(ae.groupMode)) out.ae.groupMode = ae.groupMode;
  for (const k of ["scaleToComp", "collapse", "placeholders", "comps"]) if (typeof ae[k] === "boolean") out.ae[k] = ae[k];
  if (typeof ae.assets === "string" && ae.assets.trim()) out.ae.assets = ae.assets.trim();
  return out;
}

/** Read the settings, creating the file with defaults on first use. Throws BAD_CONFIG for unreadable JSON. */
export function loadSettings(file = settingsFile()) {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(DEFAULT_SETTINGS, null, 2) + "\n");
    return clone(DEFAULT_SETTINGS);
  }
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    const err = new Error(`${file}: ${e.message}`);
    err.code = "BAD_CONFIG";
    throw err;
  }
  return mergeSettings(DEFAULT_SETTINGS, cfg);
}

/** Apply a partial update and write the file (always in the current format). Returns the new settings. */
export function saveSettings(partial, file = settingsFile()) {
  const next = mergeSettings(loadSettings(file), partial);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  return next;
}

/** Parse "ae.groupMode" style paths for `creativelink config set`. Values: true/false, numbers, else strings. */
export function settingFromPath(path, value) {
  const keys = String(path).split(".");
  let v = value;
  if (v === "true") v = true;
  else if (v === "false") v = false;
  else if (v !== "" && !isNaN(Number(v)) && keys[0] === "scale") v = Number(v);
  const out = {};
  let cur = out;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) cur[k] = v;
    else cur = cur[k] = {};
  });
  return out;
}

/**
 * Fill transfer options the caller didn't set from the settings: export scale, app switch and, for After Effects
 * targets, the group mode, precomp setting and builder preferences. Explicit options always win.
 */
export function applySettings(opts, settings) {
  const s = settings || DEFAULT_SETTINGS;
  const o = { ...opts };
  if (o.scale == null || o.scale === "") o.scale = s.scale;
  if (o.switch == null) o.switch = s.switch;
  const to = o.to == null ? undefined : String(o.to).toLowerCase();
  if (to === "ae") {
    if (!o.groupMode) o.groupMode = s.ae.groupMode;
    if (o.comps == null) o.comps = s.ae.comps;
    o.ae = { scaleToComp: s.ae.scaleToComp, collapse: s.ae.collapse, placeholders: s.ae.placeholders, assets: s.ae.assets, ...(o.ae || {}) };
  }
  return o;
}
