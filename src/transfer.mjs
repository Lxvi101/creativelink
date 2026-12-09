// Transfer engine: read(from) -> creativelink/2 JSON (+ images) -> build(to). See docs/ARCHITECTURE.md.
// Ai/Ps/Ae go through ExtendScript (src/host.mjs); Figma through the hub's bridge (deps.figma).
import { writeFileSync, readFileSync, mkdirSync, copyFileSync, existsSync, realpathSync } from "node:fs";
import { join, dirname, extname, basename, relative, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { APPS, runScript as hostRunScript, makeWorkDir, removeWorkDir } from "./host.mjs";
import { resolveGradientStrips } from "./gradients.mjs";
import { GROUP_MODES, AE_TOOLS } from "./settings.mjs";

export const KINDS = ["layers", "artboard", "guides", "swatches", "file", "sequence"];
const ALL = ["ai", "ps", "ae", "figma"];

/** Which app can read (R) and build (B) each kind. Mirrors the support matrix in docs/ARCHITECTURE.md. */
export const SUPPORT = {
  layers: { read: ALL, build: ALL },
  artboard: { read: ALL, build: ALL },
  guides: { read: ALL, build: ALL },
  swatches: { read: ["ai", "ps", "figma"], build: ALL },
  file: { read: ["ai", "ps"], build: ["ai", "ps", "ae"] },
  sequence: { read: ["ps"], build: ALL },
};

const PIXEL_APPS = new Set(["ae", "figma"]);
export const PLUGIN_HINT = "Open the CreativeLink plugin in Figma (Plugins → Development → CreativeLink)";

export function creativelinkError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** True when `from` can read `what` and `to` can build it ("raster" counts as layers). */
export function supports(from, to, what = "layers") {
  const k = what === "raster" ? "layers" : what;
  const s = SUPPORT[k];
  return !!s && from !== to && s.read.includes(from) && s.build.includes(to);
}

function unsupportedMessage(from, to, what) {
  if (!SUPPORT[what].read.includes(from)) return `${APPS[from].name} can't send ${what}.`;
  return `${APPS[to].name} can't receive ${what}.`;
}

/** Validate and fill in defaults (mode, raster alias, scale). Throws BAD_ARGS / SAME_APP / UNSUPPORTED. */
export function normalizeOptions(opts = {}) {
  const from = String(opts.from || "").toLowerCase();
  const to = opts.to == null ? undefined : String(opts.to).toLowerCase();
  if (!APPS[from]) throw creativelinkError("BAD_ARGS", `Unknown source app "${opts.from}" (ai, ps, ae, figma).`);
  if (to !== undefined && !APPS[to]) throw creativelinkError("BAD_ARGS", `Unknown target app "${opts.to}" (ai, ps, ae, figma).`);
  if (from === to) throw creativelinkError("SAME_APP", `Source and target are both ${APPS[from].name}.`);
  let what = String(opts.what || "layers");
  let raster = !!opts.raster;
  const flatten = !!opts.flatten;
  if (what === "raster") {
    what = "layers";
    raster = true;
  }
  if (flatten) raster = true; // "rasterize the selection as one image"
  if (!KINDS.includes(what)) throw creativelinkError("BAD_ARGS", `Unknown kind "${what}" (${KINDS.join(", ")}).`);
  if (raster && what !== "layers") throw creativelinkError("BAD_ARGS", "--raster only applies to layers.");
  const update = !!opts.update;
  if (update && to !== undefined && to !== "ae") throw creativelinkError("UNSUPPORTED", "Only After Effects can update selected layers.");
  if (update && what !== "layers") throw creativelinkError("BAD_ARGS", "--update only applies to layers.");
  if (to !== undefined && !supports(from, to, what)) throw creativelinkError("UNSUPPORTED", unsupportedMessage(from, to, what));
  if (!SUPPORT[what].read.includes(from)) throw creativelinkError("UNSUPPORTED", unsupportedMessage(from, to, what));
  if (opts.mode != null && opts.mode !== "physical" && opts.mode !== "pixel") {
    throw creativelinkError("BAD_ARGS", `Unknown mode "${opts.mode}" (physical, pixel).`);
  }
  const mode = opts.mode || (PIXEL_APPS.has(from) || PIXEL_APPS.has(to) ? "pixel" : "physical");
  const scale = opts.scale == null || opts.scale === "" ? 1 : Number(opts.scale);
  if (!(scale > 0 && scale <= 16)) throw creativelinkError("BAD_ARGS", `Scale must be a number between 0 and 16 (got ${opts.scale}).`);
  if (opts.groupMode != null && !GROUP_MODES.includes(opts.groupMode)) {
    throw creativelinkError("BAD_ARGS", `Unknown group mode "${opts.groupMode}" (${GROUP_MODES.join(", ")}).`);
  }
  const ae = {};
  if (opts.ae && typeof opts.ae === "object") {
    for (const k of ["scaleToComp", "collapse", "placeholders"]) if (typeof opts.ae[k] === "boolean") ae[k] = opts.ae[k];
    if (typeof opts.ae.assets === "string" && opts.ae.assets) ae.assets = opts.ae.assets;
  }
  return {
    from,
    to,
    what,
    raster,
    mode,
    scale,
    keep: !!opts.keep,
    groupMode: opts.groupMode || undefined,
    comps: opts.comps == null ? to === "ae" : !!opts.comps,
    flatten,
    update,
    ae,
  };
}

// ---- document helpers -------------------------------------------------------

function walk(nodes, fn) {
  for (const n of nodes || []) {
    if (!n || typeof n !== "object") continue;
    fn(n);
    if (Array.isArray(n.children)) walk(n.children, fn);
  }
}

/** creativelink/1 -> creativelink/2: singular fill/stroke become fills/strokes arrays. Mutates and returns doc. */
export function upgradeDocument(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw creativelinkError("BAD_DOCUMENT", "The source app returned no CreativeLink document.");
  }
  if (doc.format === "creativelink/1") {
    doc.format = "creativelink/2";
    walk(doc.nodes, (n) => {
      if (!("fills" in n) && ("fill" in n || n.kind === "shape")) n.fills = n.fill ? [n.fill] : [];
      if (!("strokes" in n) && ("stroke" in n || n.kind === "shape")) n.strokes = n.stroke ? [n.stroke] : [];
      delete n.fill;
      delete n.stroke;
    });
  }
  if (!doc.kind) doc.kind = "layers";
  return doc;
}

const EXT_RE = /^[a-z0-9]{1,5}$/;
function cleanExt(ext, fallback = "png") {
  const e = String(ext || "").toLowerCase().replace(/^\./, "");
  return EXT_RE.test(e) ? e : fallback;
}

function readInline(file) {
  return { data: readFileSync(file).toString("base64"), ext: cleanExt(extname(file), "png") };
}

function writeInline(dir, stem, data, ext) {
  let b64 = String(data);
  const m = /^data:[^;,]*;base64,/.exec(b64);
  if (m) b64 = b64.slice(m[0].length);
  const file = join(dir, `${stem}.${cleanExt(ext)}`);
  writeFileSync(file, Buffer.from(b64, "base64"));
  return file;
}

/** For a Figma target: image `file` -> `data`/`ext`; a sequence sends its first frame the same way. */
export function inlineImages(doc, warnings = []) {
  walk(doc.nodes, (n) => {
    if (n.kind === "image" && n.file) {
      if (existsSync(n.file)) Object.assign(n, readInline(n.file));
      else warnings.push(`Image "${n.name || basename(n.file)}" is missing (${n.file})`);
      delete n.file;
    } else if (n.kind === "sequence" && Array.isArray(n.files)) {
      // Figma builds only the first frame; don't ship the rest over the socket.
      const first = n.files.find((f) => existsSync(f));
      if (first) Object.assign(n, readInline(first));
      else warnings.push(`Sequence "${n.name || "sequence"}" has no frames on disk`);
      n.frameCount = n.files.length;
      delete n.files;
    }
  });
  return doc;
}

/** For a Figma source: `data`/`ext` -> files in dir. Sequences may carry `frames: [{data, ext}]` or a single `data`. */
export function outlineImages(doc, dir, warnings = []) {
  let count = 0;
  walk(doc.nodes, (n) => {
    try {
      if (n.kind === "image" && n.data != null) {
        n.file = writeInline(dir, `figma-${++count}`, n.data, n.ext);
        delete n.data;
        delete n.ext;
      } else if (n.kind === "sequence" && (Array.isArray(n.frames) || n.data != null)) {
        const sub = join(dir, `figma-seq-${++count}`);
        mkdirSync(sub, { recursive: true });
        const frames = Array.isArray(n.frames) ? n.frames : [{ data: n.data, ext: n.ext }];
        n.files = frames.map((f, i) => writeInline(sub, `frame_${String(i + 1).padStart(4, "0")}`, f.data, f.ext));
        delete n.frames;
        delete n.data;
        delete n.ext;
      }
    } catch (e) {
      warnings.push(`Couldn't write image "${n.name || n.kind}": ${e.message}`);
    }
  });
  return doc;
}

export function defaultAssetsDir() {
  return process.env.CREATIVELINK_ASSETS_DIR || join(homedir(), "Documents", "CreativeLink", "Assets");
}

/**
 * After Effects links footage instead of embedding it, so images in the (temporary) work dir are copied to a
 * persistent folder first. Returns that folder, or null when nothing needed copying.
 */
export function persistAssets(doc, workDir, baseDir, label = "transfer") {
  const roots = [workDir];
  try {
    roots.push(realpathSync(workDir));
  } catch {}
  const inside = (p) =>
    roots.some((root) => {
      const r = relative(root, p);
      return r && !r.startsWith("..") && !isAbsolute(r);
    });
  const relTo = (p) => {
    for (const root of roots) {
      const r = relative(root, p);
      if (r && !r.startsWith("..") && !isAbsolute(r)) return r;
    }
    return basename(p);
  };
  const refs = [];
  walk(doc.nodes, (n) => {
    if (n.kind === "image" && typeof n.file === "string" && inside(n.file)) refs.push({ n, key: "file" });
    if (n.kind === "sequence" && Array.isArray(n.files) && n.files.some(inside)) refs.push({ n, key: "files" });
  });
  if (!refs.length) return null;
  const d = new Date();
  const pad = (v) => String(v).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const dest = join(baseDir || defaultAssetsDir(), `${stamp}-${label}-${randomBytes(2).toString("hex")}`);
  const copy = (p) => {
    if (!inside(p)) return p;
    const target = join(dest, relTo(p));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(p, target);
    return target;
  };
  for (const { n, key } of refs) n[key] = key === "file" ? copy(n.file) : n.files.map(copy);
  return dest;
}

export function countNodes(doc) {
  const counts = { shape: 0, text: 0, image: 0, group: 0 };
  walk(doc.nodes, (n) => {
    counts[n.kind] = (counts[n.kind] || 0) + 1;
  });
  if (doc.kind === "guides") counts.guides = (doc.guides || []).length;
  if (doc.kind === "swatches") counts.swatches = (doc.swatches || []).length;
  if (doc.kind === "sequence") {
    counts.frames = 0;
    walk(doc.nodes, (n) => {
      if (n.kind === "sequence") counts.frames += n.frameCount || (n.files || []).length;
    });
  }
  return counts;
}

function plural(n, one, many = one + "s") {
  return `${n} ${n === 1 ? one : many}`;
}

export function summarize({ from, to, doc, created, counts, seconds }) {
  const head = `${APPS[from].name} -> ${APPS[to].name}`;
  const t = `in ${seconds.toFixed(1)}s`;
  const c = counts;
  switch (doc.kind) {
    case "artboard": {
      const ab = doc.artboard || {};
      const size = ab.width ? ` ${Math.round(ab.width)}x${Math.round(ab.height)}` : "";
      return `${head}: artboard "${ab.name || "Untitled"}"${size} ${t}`;
    }
    case "guides":
      return `${head}: ${plural(c.guides, "guide")} ${t}`;
    case "swatches":
      return `${head}: ${plural(c.swatches, "swatch", "swatches")} ${t}`;
    case "file":
      return `${head}: file ${doc.path ? basename(doc.path) : "(unsaved)"} ${t}`;
    case "sequence":
      return `${head}: ${plural(c.sequence || 0, "sequence")}, ${plural(c.frames, "frame")} ${t}`;
    default: {
      const extra = ["comp", "sequence"].filter((k) => c[k]).map((k) => `, ${c[k]} ${k}`).join("");
      const n = created ?? c.shape + c.text + c.image + c.group;
      return `${head}: ${n} layer(s) (${c.shape} shape, ${c.text} text, ${c.image} image, ${c.group} group${extra}) ${t}`;
    }
  }
}

// ---- steps ------------------------------------------------------------------

function requireFigma(deps) {
  if (!deps.figma) throw creativelinkError("NOT_CONNECTED", `Figma transfers go through the hub. ${PLUGIN_HINT}.`);
  return deps.figma;
}

async function pickRasterScale(o, run, work) {
  if (o.to === "ps" && o.mode === "physical") {
    try {
      const info = await run("ps", "ps-info.jsx", {}, work);
      if (info && info.resolution > 0) return (info.resolution / 72) * o.scale;
    } catch (e) {
      // fail before reading (and maybe rasterizing) the source when the target can't build anyway
      if (e.code === "NOT_RUNNING" || e.code === "MODAL") throw e;
      /* otherwise: no Photoshop document, 72 ppi */
    }
  }
  return o.scale;
}

/** What each target builds natively (SCHEMA.md); mirrors CREATIVELINK_TARGETS in jsx/lib/common.jsx and figma/code.js. */
export const TARGETS = {
  textOnPath: ["ai", "ae"],
  styles: ["ps", "ae"],
  adjustments: ["ps", "ae"],
  imageFit: ["ae", "figma"],
  mattes: ["ae", "figma", "ps"],
  alphaMattes: ["ae", "figma", "ps", "ai"],
  liveBooleans: ["ae", "figma", "ai"],
  intersect: ["ps", "ae", "ai"],
};

/** Apps that can build text on a path; for other targets, readers send path text as an image. */
export const TEXT_ON_PATH = new Set(TARGETS.textOnPath);

async function readSource(o, rasterScale, run, deps, work) {
  const args = { what: o.what, raster: o.raster, rasterScale, mode: o.mode, comps: o.comps, textOnPath: !o.to || TEXT_ON_PATH.has(o.to) };
  if (o.to) args.target = o.to;
  if (o.flatten) args.flatten = true;
  if (o.from === "figma") {
    const doc = await requireFigma(deps).request("read", { args });
    return doc;
  }
  return run(o.from, `${o.from}-read.jsx`, args, work);
}

async function buildTarget(o, doc, run, deps, work) {
  if (o.to === "figma") {
    const res = await requireFigma(deps).request("build", { doc, args: { mode: o.mode, groupMode: o.groupMode } });
    return res || {};
  }
  const input = join(work, "transfer.json");
  writeFileSync(input, JSON.stringify(doc));
  const args = { input, mode: o.mode };
  if (o.groupMode) args.groupMode = o.groupMode;
  if (o.to === "ae") {
    // After Effects builder preferences (SCHEMA.md / docs/ARCHITECTURE.md): update mode and the Ae settings
    if (o.update) args.update = true;
    Object.assign(args, o.ae);
  }
  return (await run(o.to, `${o.to}-build.jsx`, args, work)) || {};
}

/**
 * Read only (for `creativelink dump`). Images stay in the returned workDir (Figma images are written out there).
 * @returns {Promise<{doc: object, workDir: string}>}
 */
export async function readDocument(opts, deps = {}) {
  const o = normalizeOptions(opts);
  const run = deps.runScript || hostRunScript;
  const work = (deps.makeWorkDir || makeWorkDir)();
  const rasterScale = await pickRasterScale(o, run, work);
  const doc = upgradeDocument(await readSource(o, rasterScale, run, deps, work));
  doc.warnings = doc.warnings || [];
  if (o.from === "figma") outlineImages(doc, work, doc.warnings);
  resolveGradientStrips(doc, doc.warnings);
  return { doc, workDir: work };
}

/**
 * Move the selection (or artboard, guides, …) from one app to another.
 * @param {{from: string, to: string, what?: string, raster?: boolean, mode?: "physical"|"pixel", scale?: number,
 *          keep?: boolean, groupMode?: "split"|"merge", comps?: boolean}} opts
 * @param {{runScript?: Function, figma?: {request: Function}, makeWorkDir?: Function, assetsDir?: string}} deps
 * @returns {Promise<{summary, created, counts, warnings, workDir, document, kind, from, to, assetsDir}>}
 */
export async function transfer(opts, deps = {}) {
  const t0 = Date.now();
  const o = normalizeOptions(opts);
  if (!o.to) throw creativelinkError("BAD_ARGS", "No target app given.");
  const run = deps.runScript || hostRunScript;
  const work = (deps.makeWorkDir || makeWorkDir)();
  const warnings = [];
  try {
    // 1-2. mode is settled in normalizeOptions; rasterScale may need Photoshop's ppi
    const rasterScale = await pickRasterScale(o, run, work);
    // 3. read (+ upgrade v1)
    const doc = upgradeDocument(await readSource(o, rasterScale, run, deps, work));
    warnings.push(...(Array.isArray(doc.warnings) ? doc.warnings : []));
    // 4. images; After Effects gradient colours come as rendered strips (src/gradients.mjs)
    if (o.from === "figma") outlineImages(doc, work, warnings);
    resolveGradientStrips(doc, warnings);
    // Ae links footage instead of embedding it; jsx/ae-build.jsx copies every image into a
    // "CreativeLink Assets" folder itself, so the temp folder can be deleted safely afterwards.
    let assetsDir = null;
    if (o.to === "figma") inlineImages(doc, warnings);
    else if (o.to === "ae" && deps.persistAeAssets) assetsDir = persistAssets(doc, work, deps.assetsDir, `${o.from}2ae`);
    // 5. build
    const built = await buildTarget(o, doc, run, deps, work);
    warnings.push(...(Array.isArray(built.warnings) ? built.warnings : []));
    // 6. result
    const counts = countNodes(doc);
    const created = typeof built.created === "number" ? built.created : 0;
    const seconds = (Date.now() - t0) / 1000;
    return {
      summary: summarize({ from: o.from, to: o.to, doc, created: built.created, counts, seconds }),
      created,
      counts,
      warnings,
      workDir: o.keep ? work : null,
      document: built.document,
      kind: doc.kind,
      from: o.from,
      to: o.to,
      assetsDir,
    };
  } finally {
    if (!o.keep) removeWorkDir(work);
  }
}

/**
 * Run one of After Effects' group tools on the selected layers through jsx/ae-tools.jsx.
 * @returns {Promise<{summary: string, warnings: string[]}>}
 */
export async function runTool(opts, deps = {}) {
  const app = String(opts.app || "ae").toLowerCase();
  const tool = String(opts.tool || "").toLowerCase();
  if (app !== "ae") throw creativelinkError("UNSUPPORTED", "Group tools exist for After Effects only.");
  if (!AE_TOOLS.includes(tool)) throw creativelinkError("BAD_ARGS", `Unknown tool "${opts.tool}" (${AE_TOOLS.join(", ")}).`);
  const run = deps.runScript || hostRunScript;
  const work = (deps.makeWorkDir || makeWorkDir)();
  try {
    const args = { tool };
    if (typeof opts.collapse === "boolean") args.collapse = opts.collapse; // precomp: collapse transformations
    const r = (await run("ae", "ae-tools.jsx", args, work)) || {};
    const summary = r.summary || `After Effects: ${tool} done`;
    return { summary, warnings: Array.isArray(r.warnings) ? r.warnings : [], result: r };
  } finally {
    removeWorkDir(work);
  }
}
