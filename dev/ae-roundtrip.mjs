// After Effects smoke test: build CreativeLink documents into a scratch comp, select everything, read it
// back, compare geometry/paint/text with the input, sample rendered pixels (gradients via the .ffx
// preset), and exercise the artboard/guides/swatches kinds. Removes every project item it created and
// the asset copies it made. Never saves.
// usage: node dev/ae-roundtrip.mjs [doc.json ...] [--mode merge|split|single] [--keep] [--native-only] [--out DIR]
//        Without --mode every document runs in all three group modes (--merge = --mode merge).
//        CREATIVELINK_AE_FILE=/path/to/file.psd also tests the "file" kind (layered import).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, basename, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runScript, makeWorkDir, isRunning } from "../src/host.mjs";
import { resolveGradientStrips } from "../src/gradients.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const outIdx = argv.indexOf("--out");
const OUT = outIdx >= 0 ? resolve(argv[outIdx + 1]) : makeWorkDir();
const modeIdx = argv.indexOf("--mode");
const MODES = modeIdx >= 0 ? [argv[modeIdx + 1]] : flag("--merge") ? ["merge"] : ["merge", "split", "single"];
const inputs = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--out" && argv[i - 1] !== "--mode");
let differences = 0;
mkdirSync(OUT, { recursive: true });

const SCRATCH = join(HERE, "ae-scratch.jsx");
const ae = (script, args = {}) => runScript("ae", script, args, makeWorkDir());
const scratch = (action, args = {}) => ae(SCRATCH, { action, ...args, tmpDir: OUT });

// ---- geometry helpers (mirror jsx/lib/common.jsx) ----
function pathBounds(subpaths) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x, y) => { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); };
  const at = (p0, p1, p2, p3, t) => { const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; };
  const ext = (p0, p1, p2, p3) => {
    const a = -p0 + 3 * p1 - 3 * p2 + p3, bb = 2 * (p0 - 2 * p1 + p2), c = p1 - p0, ts = [];
    if (Math.abs(a) < 1e-12) { if (Math.abs(bb) > 1e-12) ts.push(-c / bb); }
    else { const d = bb * bb - 4 * a * c; if (d >= 0) { const s = Math.sqrt(d); ts.push((-bb + s) / (2 * a), (-bb - s) / (2 * a)); } }
    return ts.filter((t) => t > 0 && t < 1);
  };
  for (const sp of subpaths) {
    const pts = sp.points, n = pts.length;
    for (const p of pts) add(p[0], p[1]);
    for (let j = 0; j < (sp.closed ? n : n - 1); j++) {
      const A = pts[j], B = pts[(j + 1) % n];
      for (const t of [...ext(A[0], A[4], B[2], B[0]), ...ext(A[1], A[5], B[3], B[1])]) add(at(A[0], A[4], B[2], B[0], t), at(A[1], A[5], B[3], B[1], t));
    }
  }
  return b;
}

const r1 = (v) => Math.round(v * 10) / 10;
const fillsOf = (n) => n.fills || (n.fill ? [n.fill] : []);
const strokesOf = (n) => n.strokes || (n.stroke ? [n.stroke] : []);
const paintSig = (p) => (p.type === "solid" ? `solid(${p.rgb.map(Math.round)}${p.opacity !== undefined && p.opacity !== 1 ? " a" + r1(p.opacity) : ""})` : `${p.gradient} gradient`);

function summary(n) {
  const s = { kind: n.kind };
  if (n.kind === "shape") {
    s.bounds = pathBounds(n.subpaths).map(r1);
    s.ops = n.subpaths.map((sp) => sp.op || "add").join(",");
    s.fills = fillsOf(n).map(paintSig).join(" + ");
    s.strokes = strokesOf(n).map((st) => `${paintSig(st.paint)} w${r1(st.width)} ${st.cap}/${st.join}${st.dashes && st.dashes.length ? " dash " + st.dashes.map(r1) : ""}`).join(" + ");
  }
  if (n.kind === "text") {
    s.frame = `${n.frame.type} ${r1(n.frame.x)},${r1(n.frame.y)}${n.frame.type === "area" ? ` ${r1(n.frame.width)}x${r1(n.frame.height)}` : ""} rot ${r1(n.rotation || 0)}`;
    s.runs = n.runs.map((r) => `${r.from}-${r.to} ${r.font} ${r1(r.size)} [${r.rgb.map(Math.round)}]${r.caps && r.caps !== "normal" ? " " + r.caps : ""}${r.baseline && r.baseline !== "normal" ? " " + r.baseline : ""}${r.tracking ? " tr" + r.tracking : ""}`).join(" | ");
    s.text = n.text;
  }
  if (n.kind === "image" || n.kind === "comp") s.box = [n.x, n.y, n.width, n.height].map(r1);
  if (n.kind === "group" && n.mask) s.mask = pathBounds(n.mask).map(r1);
  s.opacity = r1(n.opacity === undefined ? 1 : n.opacity);
  s.blend = n.blendMode || "normal";
  return s;
}

// Merge and single modes dissolve frames: their children take their place. Single mode also opens up
// groups that hold text or images and puts every shape in one layer, so it is compared leaf by leaf.
const FRAME_ROLES = new Set(["frame", "component", "instance", "artboard"]);
function flat(nodes, prefix = "", out = {}, mode = "split") {
  for (const n of nodes) {
    if (mode !== "split" && n.kind === "group" && FRAME_ROLES.has(n.role) && !n.mask && !n.matte) {
      flat(n.children || [], prefix, out, mode);
      continue;
    }
    if (mode === "single" && n.kind === "group") {
      flat(n.children || [], prefix, out, mode);
      continue;
    }
    const key = prefix + n.name;
    out[key] = n;
    if (n.children) flat(n.children, key + "/", out, mode);
  }
  return out;
}

// Accumulated opacity: the SPLIT builder pushes group opacity into the leaves.
function pushOpacity(nodes, k = 1) {
  for (const n of nodes) {
    if (n.kind === "group") { pushOpacity(n.children || [], k * (n.opacity ?? 1)); n.opacity = 1; }
    else n.opacity = (n.opacity ?? 1) * k;
  }
}

function close(a, b, tol = 0.6) {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => close(v, b[i], tol));
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= tol;
  return a === b;
}

function compare(orig, back, label, mode = "split") {
  const o = structuredClone(orig.nodes), r = structuredClone(back.nodes || []);
  pushOpacity(o);
  pushOpacity(r);
  const a = flat(o, "", {}, mode), b = flat(r, "", {}, mode);
  let ok = 0, diff = 0;
  console.log(`\n== ${label}`);
  for (const name of Object.keys(a)) {
    const sa = summary(a[name]);
    const sb = b[name] ? summary(b[name]) : null;
    if (!sb) { console.log(`MISSING  ${name}`); diff++; continue; }
    const keys = new Set([...Object.keys(sa), ...Object.keys(sb)]);
    const bad = [...keys].filter((k) => !close(sa[k], sb[k]));
    if (!bad.length) { ok++; console.log(`  ok     ${name}`); continue; }
    diff++;
    console.log(`  DIFF   ${name}`);
    for (const k of bad) console.log(`           ${k}: ${JSON.stringify(sa[k])}  ->  ${JSON.stringify(sb[k])}`);
  }
  for (const name of Object.keys(b)) if (!a[name]) console.log(`  extra  ${name} (${b[name].kind})`);
  console.log(`  ${ok} same, ${diff} different; reader warnings: ${JSON.stringify(back.warnings || [])}`);
  differences += diff;
}

// ---- PNG sampling ----
function readPng(path) {
  const buf = readFileSync(path);
  let i = 8, w = 0, h = 0, depth = 8, type = 6;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), t = buf.toString("latin1", i + 4, i + 8), d = buf.subarray(i + 8, i + 8 + len);
    if (t === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; }
    if (t === "IDAT") idat.push(d);
    i += 12 + len;
  }
  const bpp = ({ 6: 4, 2: 3 }[type]) * (depth / 8), stride = w * bpp, raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0, up = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      px[y * stride + x] = v & 255;
    }
  }
  return { w, h, at: (x, y) => { const o = y * stride + x * bpp, s = depth / 8; return [0, 1, 2, 3].slice(0, bpp / s).map((k) => px[o + k * s]); } };
}

function samplePixels(png, checks) {
  const img = readPng(png);
  for (const [label, x, y, want, tol = 40] of checks) {
    const got = img.at(x, y);
    const good = want.every((v, i) => Math.abs(v - got[i]) <= tol);
    if (!good) differences++;
    console.log(`  ${good ? "ok  " : "DIFF"}   pixel ${label} @${x},${y}: ${JSON.stringify(got)} (want ~${JSON.stringify(want)})`);
  }
}

const PIXELS = {
  "ae-fixture": [
    ["radial centre (yellow)", 450, 70, [255, 255, 0, 255]],
    ["radial edge (navy)", 516, 70, [0, 0, 128, 255], 60],
    ["stroke gradient start (red)", 222, 52, [255, 0, 0, 255], 90],
    ["xor overlap is empty", 620, 80, [0, 0, 0, 0], 10],
    ["xor body", 570, 30, [130, 60, 200, 255], 10],
    ["intersect lens", 95, 210, [255, 140, 0, 255], 10],
    ["intersect outside lens", 30, 210, [0, 0, 0, 0], 10],
    ["mixed hole", 240, 200, [0, 0, 0, 0], 10],
    ["mixed circle refills hole", 285, 245, [0, 150, 200, 255], 10],
    ["card masked out", 345, 155, [0, 0, 0, 0], 10],
    ["inside stroke", 24, 70, [0, 0, 0, 255], 30],
  ],
  original: [
    ["linear gradient start", 234, 90, [255, 200, 0, 204], 50],
    ["linear gradient end", 346, 90, [0, 120, 255, 204], 50],
    ["radial centre (white)", 155, 335, [255, 255, 255, 255], 30],
    ["donut hole", 470, 100, [0, 0, 0, 0], 10],
    ["clip cuts the star", 100, 215, [0, 0, 0, 0], 10],
  ],
};

async function roundTrip(input, keepIds, mode) {
  const doc = JSON.parse(readFileSync(input, "utf8"));
  const label = basename(input, ".json");
  const tag = `${label} [${mode}]`;
  const c = await scratch("comp", { name: `CreativeLink test ${label} ${mode}`, width: doc.artboard.width, height: doc.artboard.height });
  const built = await ae("ae-build.jsx", { input, mode: "pixel", groupMode: mode });
  console.log(`\n# ${tag}: built ${built.created} layer(s) in "${built.document}"; warnings: ${JSON.stringify(built.warnings)}`);
  await scratch("selectAll", { id: c.id });
  const back = resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", rasterScale: 1, comps: true, tmpDir: OUT }));
  const backPath = join(OUT, `${label}-${mode}.read.json`);
  writeFileSync(backPath, JSON.stringify(back, null, 1));
  compare(doc, back, `${tag}: input vs After Effects read`, mode);
  const png = join(OUT, `${label}-${mode}.png`);
  await scratch("render", { id: c.id, png });
  console.log(`  render: ${png}`);
  const checks = PIXELS[label] || [];
  if (checks.length && existsSync(png)) samplePixels(png, checks);
  // second hop: build what Ae read into another comp in the same mode, read again; it must be stable
  const c2 = await scratch("comp", { name: `CreativeLink test ${label} ${mode} 2`, width: doc.artboard.width, height: doc.artboard.height });
  await ae("ae-build.jsx", { input: backPath, mode: "pixel", groupMode: mode });
  await scratch("selectAll", { id: c2.id });
  const back2 = resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", rasterScale: 1, comps: true, tmpDir: OUT }));
  compare(back, back2, `${tag}: Ae read vs Ae -> Ae -> read`, mode);
}

// Native Ae content (group skew/scale/rotation, parenting, polystar, text, solid...) measured by Ae
// itself (sourceRectAtTime, expression toComp) against what the reader baked.
async function native() {
  console.log("\n# native After Effects content -> read");
  const fx = await ae(join(HERE, "ae-native.jsx"));
  const back = resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", rasterScale: 2, tmpDir: OUT }));
  writeFileSync(join(OUT, "native.read.json"), JSON.stringify(back, null, 1));
  const all = flat(back.nodes || []);
  const byName = {};
  for (const [k, n] of Object.entries(all)) byName[k.split("/").pop()] = n;
  for (const [name, want] of Object.entries(fx.expect)) {
    const n = byName[name];
    const out = [];
    if (!n) { console.log(`  DIFF   ${name}: missing`); differences++; continue; }
    if (want.kind && n.kind !== want.kind) out.push(`kind ${n.kind} (want ${want.kind})`);
    if (want.children && (n.children || []).length !== want.children) out.push(`children ${(n.children || []).length}`);
    if (want.bounds) { const b = pathBounds(n.subpaths || []); if (!close(b, want.bounds, 0.05)) out.push(`bounds ${b.map(r1)} (want ${want.bounds.map(r1)})`); }
    if (want.ops) { const o = n.subpaths.map((s) => s.op).join(","); if (o !== want.ops) out.push(`ops ${o} (want ${want.ops})`); }
    if (want.point0) { const p = n.subpaths[0].points[0]; if (!close([p[0], p[1]], want.point0, 0.05)) out.push(`point ${[p[0], p[1]].map(r1)} (want ${want.point0.map(r1)})`); }
    if (want.hint && !n.hint) out.push("no hint");
    if (want.hint && n.hint && want.rotation !== undefined && !close(n.hint.rotation, want.rotation, 0.01)) out.push(`hint rotation ${n.hint.rotation}`);
    if (want.frame) { if (!close([n.frame.x, n.frame.y], want.frame, 0.05)) out.push(`frame ${[n.frame.x, n.frame.y].map(r1)} (want ${want.frame.map(r1)})`); }
    if (want.size && !close(n.runs[0].size, want.size, 0.01)) out.push(`size ${n.runs[0].size} (want ${want.size})`);
    if (want.frame && want.rotation !== undefined && !close(n.rotation, want.rotation, 0.01)) out.push(`rotation ${n.rotation} (want ${want.rotation})`);
    if (out.length) differences++;
    console.log(`  ${out.length ? "DIFF" : "ok  "}   ${name}${out.length ? ": " + out.join("; ") : ""}`);
  }
  console.log(`  reader warnings: ${JSON.stringify(back.warnings || [])}`);
}

async function kinds() {
  console.log("\n# other kinds");
  const mk = (doc) => { const p = join(OUT, `kind-${doc.kind}.json`); writeFileSync(p, JSON.stringify(doc)); return p; };
  const ab = { name: "Kind test", width: 640, height: 360, background: { type: "solid", rgb: [10, 20, 30] }, frameRate: 24, duration: 4 };
  const r1 = await ae("ae-build.jsx", { input: mk({ format: "creativelink/2", kind: "artboard", artboard: ab }) });
  const a = await ae("ae-read.jsx", { what: "artboard" });
  console.log(`  artboard: built "${r1.document}", read back ${JSON.stringify(a.artboard)}`);
  const g = await ae("ae-build.jsx", { input: mk({ format: "creativelink/2", kind: "guides", artboard: ab, guides: [{ orientation: "horizontal", position: 120 }, { orientation: "vertical", position: 200.5 }] }) });
  const gr = await ae("ae-read.jsx", { what: "guides" });
  console.log(`  guides: built ${g.created}, read back ${JSON.stringify(gr.guides)}`);
  const s = await ae("ae-build.jsx", { input: mk({ format: "creativelink/2", kind: "swatches", artboard: ab, swatches: [{ name: "Brand red", rgb: [230, 40, 40] }, { name: "Ink", rgb: [20, 20, 30] }] }) });
  console.log(`  swatches: built ${s.created} layer in "${s.document}"`);
  // image sequence from three copies of a rendered frame (copied out of the temp dir by the builder)
  const frame = readdirSync(OUT).find((f) => f.endsWith(".png"));
  if (frame) {
    const seqDir = join(OUT, "seq");
    mkdirSync(seqDir, { recursive: true });
    const files = [1, 2, 3].map((i) => join(seqDir, `frame_${String(i).padStart(4, "0")}.png`));
    for (const f of files) writeFileSync(f, readFileSync(join(OUT, frame)));
    const q = await ae("ae-build.jsx", { input: mk({ format: "creativelink/2", kind: "sequence", artboard: ab, nodes: [{ kind: "sequence", name: "Seq test", files, frameRate: 12, x: 20, y: 20, width: 320, height: 180, opacity: 1, blendMode: "normal" }] }) });
    console.log(`  sequence: built ${q.created} layer in "${q.document}"; warnings: ${JSON.stringify(q.warnings)}`);
  }
  if (process.env.CREATIVELINK_AE_FILE) {
    const f = await ae("ae-build.jsx", { input: mk({ format: "creativelink/2", kind: "file", artboard: ab, path: process.env.CREATIVELINK_AE_FILE, fileType: "psd" }) });
    console.log(`  file: imported into "${f.document}" (${f.created}); warnings: ${JSON.stringify(f.warnings)}`);
  }
  try {
    await ae("ae-read.jsx", { what: "swatches" });
    console.log("  DIFF read swatches should be UNSUPPORTED");
  } catch (e) {
    console.log(`  read swatches -> ${e.code} (expected UNSUPPORTED)`);
  }
}

function assetDirs() {
  const root = join(homedir(), "Documents", "CreativeLink Assets");
  return existsSync(root) ? readdirSync(root).map((d) => join(root, d)) : [];
}

if (!(await isRunning("ae"))) {
  console.error('After Effects is not running. Start it with: open -g -a "Adobe After Effects 2027"');
  process.exit(1);
}
const snap = await scratch("snapshot");
if (snap.saved) console.log("note: the open project is saved on disk; the test only adds and then removes its own items");
const assetsBefore = new Set(assetDirs());
let list = inputs;
if (!list.length) {
  const fx = join(OUT, "ae-fixture.json");
  execFileSync(process.execPath, [join(HERE, "ae-fixture.mjs"), fx]);
  list = [fx];
  if (existsSync("/tmp/creativelink-rt.QOf6HT/original.json")) list.push("/tmp/creativelink-rt.QOf6HT/original.json");
}
try {
  if (!flag("--native-only")) for (const mode of MODES) for (const input of list) await roundTrip(resolve(input), snap.ids, mode);
  await native();
  if (!flag("--native-only")) await kinds();
} finally {
  if (!flag("--keep")) {
    const r = await scratch("cleanup", { keep: snap.ids });
    for (const d of assetDirs()) if (!assetsBefore.has(d)) rmSync(d, { recursive: true, force: true });
    console.log(`\ncleanup: removed ${r.removed} project item(s); output in ${OUT}`);
  } else console.log(`\nkept test comps; output in ${OUT}`);
}
console.log(differences ? `\n${differences} difference(s)` : "\nno differences");
if (differences) process.exitCode = 1;
