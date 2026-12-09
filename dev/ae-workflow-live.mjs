// Live test for the After Effects workflow features: merge mode
// dissolving frames and single mode, UPDATE mode, the group tools (jsx/ae-tools.jsx: precomp, decomp, toggle,
// delete), component precomps with Essential Graphics and overrides, the scaleToComp / collapse / placeholders /
// assets settings, the "file" kind (a generated layered PSD, decomposed), swatches (a guide layer
// of named squares) and guide nodes. Builds hand-written creativelink/2 fixtures into
// scratch comps, inspects them by script, renders pixels and reads back. Needs After Effects running. Removes
// every project item and asset folder it created; never saves.
// usage: node dev/ae-workflow-live.mjs [--keep]
import { writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { runScript, makeWorkDir, isRunning } from "../src/host.mjs";
import { resolveGradientStrips } from "../src/gradients.mjs";
import { decodePng } from "../src/png.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = makeWorkDir();
const KEEP = process.argv.includes("--keep");
let failed = 0;
const check = (cond, msg, extra = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}${!cond && extra ? "  " + extra : ""}`);
  if (!cond) failed++;
};
const near = (a, b, tol = 0.5) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const nearAll = (a, b, tol = 0.5) => Array.isArray(a) && Array.isArray(b) && a.length >= b.length && b.every((v, i) => near(a[i], v, tol));
const ae = (script, args = {}) => runScript("ae", script, args, makeWorkDir());
const scratch = (action, args = {}) => ae(join(HERE, "ae-scratch.jsx"), { action, ...args, tmpDir: OUT });
const tool = (name, args = {}) => ae("ae-tools.jsx", { tool: name, ...args });
const PRELUDE = `
function C(id) { for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).id === id) return app.project.item(i); return null; }
function byName(comp, name) { for (var i = 1; i <= comp.numLayers; i++) if (comp.layer(i).name === name) return comp.layer(i); return null; }
function itemNamed(name) { for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).name === name) return app.project.item(i); return null; }
`;
let snip = 0;
function snippet(body, args = {}) {
  const f = join(OUT, `snippet-${++snip}.jsx`);
  writeFileSync(f, `${PRELUDE}\nfunction main(args) {\n${body}\n}\n`);
  return ae(f, args);
}
async function errorCode(p) {
  try {
    await p;
    return null;
  } catch (e) {
    return e.code || e.message;
  }
}

// ---- fixtures ----
const K = 0.5522847498;
const pt = (x, y) => [x, y, x, y, x, y];
const solid = (rgb, opacity = 1) => ({ type: "solid", rgb, opacity, blendMode: "normal" });
const grad = (x0, y0, x1, y1, a, b) => ({ type: "gradient", gradient: "linear", start: [x0, y0], end: [x1, y1], stops: [{ at: 0, mid: 0.5, rgb: a, opacity: 1 }, { at: 1, mid: 0.5, rgb: b, opacity: 1 }], opacity: 1, blendMode: "normal" });
const rectSub = (x, y, w, h) => ({ closed: true, op: "add", points: [pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)] });
const rect = (name, x, y, w, h, fill, extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [rectSub(x, y, w, h)], hint: { type: "rect", x, y, width: w, height: h, radius: [0, 0, 0, 0], rotation: 0 }, fills: fill ? [fill] : [], strokes: [], ...extra });
const stroke = (rgb, width) => ({ paint: solid(rgb), width, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "center" });
const run = (text, extra = {}) => ({ from: 0, to: text.length, font: "ArialMT", family: "Arial", style: "Regular", size: 30, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const text = (name, t, x, y, extra = {}, runs) => ({ kind: "text", name, text: t, opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x, y }, runs: runs || [run(t)], ...extra });
const group = (name, children, extra = {}) => ({ kind: "group", name, opacity: 1, blendMode: "normal", children, ...extra });
const doc = (nodes, extra = {}) => ({ format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", document: "workflow", artboard: { name: "Workflow", width: 800, height: 600 }, warnings: [], nodes, ...extra });
let nfile = 0;
const write = (d) => {
  const p = join(OUT, `doc-${++nfile}.json`);
  writeFileSync(p, JSON.stringify(d));
  return p;
};
const build = (d, args = {}) => ae("ae-build.jsx", { input: write(d), mode: "pixel", ...args });
const newComp = (name, width = 800, height = 600) => scratch("comp", { name: `CreativeLink wf ${name}`, width, height });
const readAll = async (compId, args = {}) => {
  await scratch("selectAll", { id: compId });
  return resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", rasterScale: 1, comps: true, tmpDir: OUT, ...args }));
};
const byNameDeep = (nodes) => {
  const out = {};
  (function walk(ns) {
    for (const n of ns || []) {
      out[n.name] = n;
      if (n.children) walk(n.children);
    }
  })(nodes);
  return out;
};
function bounds(subpaths) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const sp of subpaths) for (const p of sp.points) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }
  return b;
}
let nrender = 0;
async function render(compId, time) {
  if (typeof time === "number") await snippet("C(args.id).time = args.t; return {};", { id: compId, t: time });
  const png = join(OUT, `render-${++nrender}.png`);
  await scratch("render", { id: compId, png });
  return decodePng(png);
}
const px = (img, x, y) => img.rgba(x, y);
const like = (a, b, tol = 40) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

// A one-colour RGBA PNG.
function writePng(path, w, h, rgba) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4), cr = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type, "latin1"), data]); len.writeUInt32BE(data.length); cr.writeUInt32BE(crc(td)); return Buffer.concat([len, td, cr]); };
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgba, y * (w * 4 + 1) + 1 + x * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
  return path;
}

// A layered RGB PSD (no compression): `layers` [{ name, x, y, w, h, rgb }] on a white canvas.
function writePsd(path, W, H, layers) {
  const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
  const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16BE(v); return b; };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b; };
  const header = Buffer.concat([Buffer.from("8BPS", "latin1"), u16(1), Buffer.alloc(6), u16(3), u32(H), u32(W), u16(8), u16(3)]);
  const records = [], data = [];
  for (const L of layers) {
    const area = L.w * L.h;
    const chans = [[-1, 255], [0, L.rgb[0]], [1, L.rgb[1]], [2, L.rgb[2]]];
    const rec = [i32(L.y), i32(L.x), i32(L.y + L.h), i32(L.x + L.w), u16(chans.length)];
    for (const [id] of chans) rec.push(i16(id), u32(2 + area));
    rec.push(Buffer.from("8BIMnorm", "latin1"), Buffer.from([255, 0, 0, 0]));
    const nm = Buffer.from(L.name, "latin1");
    const pas = Buffer.concat([Buffer.from([nm.length]), nm, Buffer.alloc((4 - ((1 + nm.length) % 4)) % 4)]);
    const extra = Buffer.concat([u32(0), u32(0), pas]);
    rec.push(u32(extra.length), extra);
    records.push(Buffer.concat(rec));
    for (const [, v] of chans) data.push(u16(0), Buffer.alloc(area, v));
  }
  let info = Buffer.concat([i16(layers.length), ...records, ...data]);
  if (info.length % 2) info = Buffer.concat([info, Buffer.alloc(1)]);
  const lmi = Buffer.concat([u32(info.length), info, u32(0)]);
  const planes = [0, 1, 2].map(() => Buffer.alloc(W * H, 255));
  for (const L of layers) for (let y = L.y; y < L.y + L.h; y++) for (let x = L.x; x < L.x + L.w; x++) for (let c = 0; c < 3; c++) planes[c][y * W + x] = L.rgb[c];
  writeFileSync(path, Buffer.concat([header, u32(0), u32(0), u32(lmi.length), lmi, u16(0), ...planes]));
  return path;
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
const assetsBefore = new Set(assetDirs());
try {
  // ---------------------------------------------------------------------------------------------------------
  console.log("== group modes: merge dissolves frames, single puts every shape in one layer");
  const MODES = [
    group("Frame", [rect("A", 20, 20, 80, 80, solid([255, 0, 0])), group("G", [rect("B", 120, 20, 80, 80, solid([0, 0, 255]))]), text("Caption", "Hello", 20, 160)], { role: "frame" }),
    group("Solo", [rect("C", 240, 20, 60, 60, solid([0, 160, 0]))]),
  ];
  const cm = await newComp("merge");
  const bm = await build(doc(MODES));
  const lm = await scratch("layers", { id: cm.id });
  const names = lm.layers.map((l) => l.name);
  check(!names.includes("Frame") && names.includes("A") && names.includes("G") && names.includes("Solo") && lm.layers.length === 4, "merge (default): the frame adds no layer; G and Solo are one shape layer each", JSON.stringify(names) + " " + JSON.stringify(bm.warnings));
  const rm = byNameDeep((await readAll(cm.id)).nodes);
  check(rm.G && rm.G.kind === "group" && rm.G.children.length === 1 && rm.G.children[0].name === "B", "merge read: a merged group with one child stays a group", JSON.stringify(rm.G && rm.G.kind));
  check(rm.Solo && rm.Solo.kind === "group" && rm.Solo.children[0].name === "C", "merge read: Solo is a group holding C");
  const cs = await newComp("single");
  const bs = await build(doc(MODES), { groupMode: "single" });
  const ls = await scratch("layers", { id: cs.id });
  check(ls.layers.length === 2 && ls.layers.some((l) => l.name === "Caption"), "single: one shape layer plus the text layer", JSON.stringify(ls.layers.map((l) => l.name)) + " " + JSON.stringify(bs.warnings));
  const anchor = await snippet(`var c = C(args.id); var L = null; for (var i = 1; i <= c.numLayers; i++) if (c.layer(i) instanceof ShapeLayer) L = c.layer(i);
    var r = L.sourceRectAtTime(0, false); var t = L.property("ADBE Transform Group");
    return { name: L.name, pos: t.property("ADBE Position").value, anchor: t.property("ADBE Anchor Point").value, rect: [r.left, r.top, r.width, r.height], groups: L.property("ADBE Root Vectors Group").numProperties };`, { id: cs.id });
  check(nearAll(anchor.pos, [160, 60]) && nearAll(anchor.anchor, [0, 0]) && near(anchor.rect[0] + anchor.rect[2] / 2, 0, 1), "single: the layer's anchor sits at the centre of its content", JSON.stringify(anchor));
  const rs = await readAll(cs.id);
  const rsn = byNameDeep(rs.nodes);
  check(rs.nodes.some((n) => n.name === "A") && rsn.G && rsn.G.kind === "group" && rsn.Solo && rsn.Solo.kind === "group", "single read: the layer's nodes come back as top-level nodes (A, G, Solo)", JSON.stringify(rs.nodes.map((n) => n.name)));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== UPDATE mode");
  const cu = await newComp("update");
  await build(doc([
    rect("Target", 40, 40, 100, 60, solid([255, 0, 0]), { strokes: [stroke([0, 0, 0], 2)] }),
    rect("Grad", 40, 200, 200, 80, grad(40, 240, 240, 240, [255, 255, 255], [0, 0, 0])),
    text("Label", "Old", 300, 100),
  ]), { groupMode: "split" });
  // select: Target's fill colour (keyed at 0 and 1, comp at 0.5), stroke width, rect size, layer position; Grad's
  // G-Fill group; the Label text layer
  const prep = await snippet(`var c = C(args.id); c.openInViewer(); aeDeselectAll(c); c.time = 0.5;
    var T = byName(c, "Target"), G = byName(c, "Grad"), L = byName(c, "Label");
    var g = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    var fc = g.property("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color");
    fc.setValueAtTime(0, [1, 0, 0, 1]); fc.setValueAtTime(1, [1, 1, 0, 1]);
    fc = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color");
    T.selected = true; fc.selected = true;
    g = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    g.property("ADBE Vector Graphic - Stroke").property("ADBE Vector Stroke Width").selected = true;
    g.property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").selected = true;
    T.property("ADBE Transform Group").property("ADBE Position").selected = true;
    G.selected = true; G.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property("ADBE Vector Graphic - G-Fill").selected = true;
    L.selected = true;
    return { props: c.selectedProperties.length, layers: c.selectedLayers.length };`, { id: cu.id });
  const src = doc([rect("Src", 500, 300, 200, 80, solid([0, 200, 0]), { strokes: [stroke([0, 0, 255], 6)], fills: [solid([0, 200, 0]), grad(500, 340, 700, 340, [255, 220, 0], [120, 0, 200])] })]);
  const up = await build(src, { update: true });
  check(up.created === 0 && up.updated >= 8, "update returns { created: 0, updated: n }", JSON.stringify(up) + " prep " + JSON.stringify(prep));
  const after = await snippet(`var c = C(args.id); var T = byName(c, "Target"), L = byName(c, "Label");
    var g = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    var fc = g.property("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color");
    return { keys: fc.numKeys, mid: fc.valueAtTime(0.5, false), w: g.property("ADBE Vector Graphic - Stroke").property("ADBE Vector Stroke Width").value,
      size: g.property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").value, pos: T.property("ADBE Transform Group").property("ADBE Position").value,
      label: String(L.property("ADBE Text Properties").property("ADBE Text Document").value.text), sel: c.selectedProperties.length };`, { id: cu.id });
  check(after.keys === 3 && nearAll(after.mid, [0, 200 / 255, 0], 0.01), "keyed fill colour gets a key at the current time", JSON.stringify(after));
  check(near(after.w, 6) && nearAll(after.size, [200, 80]) && nearAll(after.pos, [600, 340]), "stroke width, rect size and position from the source", JSON.stringify(after));
  check(after.label === "Old" && (up.warnings || []).some((w) => /isn't text/.test(w)), "a shape source leaves text layers alone (with a warning)");
  check(after.sel === prep.props, "the selection is restored", `${after.sel} vs ${prep.props}`);
  const rg = byNameDeep((await readAll(cu.id)).nodes);
  const gst = rg.Grad && rg.Grad.fills[0] && rg.Grad.fills[0].stops;
  check(gst && gst.length >= 2 && like(gst[0].rgb, [255, 220, 0], 12) && like(gst[gst.length - 1].rgb, [120, 0, 200], 12), "gradient colours and points updated through the preset", JSON.stringify(gst));
  // one undo step: a second update, then Edit > Undo (command 16; its menu text names the last undo group, so it
  // can't be looked up by name) must restore every value it wrote
  await snippet(`var c = C(args.id); c.openInViewer(); aeDeselectAll(c); var T = byName(c, "Target"); T.selected = true;
    var g = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    g.property("ADBE Vector Graphic - Stroke").property("ADBE Vector Stroke Width").selected = true;
    g = T.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    g.property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").selected = true; return {};`, { id: cu.id });
  const up2 = await build(doc([rect("Src2", 0, 0, 300, 90, solid([0, 0, 0]), { strokes: [stroke([0, 0, 0], 9)] })]), { update: true });
  const vals = `var g = byName(C(args.id), "Target").property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    return { size: g.property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").value, w: g.property("ADBE Vector Graphic - Stroke").property("ADBE Vector Stroke Width").value };`;
  const v1 = await snippet(vals, { id: cu.id });
  await snippet(`app.executeCommand(16); return {};`);
  const v2 = await snippet(vals, { id: cu.id });
  check(up2.updated === 2 && nearAll(v1.size, [300, 90]) && near(v1.w, 9) && nearAll(v2.size, [200, 80]) && near(v2.w, 6), "the update is one undo step (one Undo restores both values)", JSON.stringify([up2.updated, v1, v2]));
  await snippet(`var c = C(args.id); aeDeselectAll(c); byName(c, "Label").selected = true; return {};`, { id: cu.id });
  const ut = await build(doc([group("Wrap", [text("New", "New text", 10, 10, {}, [run("New text", { size: 50, rgb: [0, 0, 255] })])])]), { update: true });
  const lab = await snippet(`var L = byName(C(args.id), "Label"); var td = L.property("ADBE Text Properties").property("ADBE Text Document").value;
    return { text: String(td.text), size: td.fontSize, color: td.fillColor, pos: L.property("ADBE Transform Group").property("ADBE Position").value };`, { id: cu.id });
  check(ut.updated === 1 && lab.text === "New text" && near(lab.size, 50) && nearAll(lab.color, [0, 0, 1], 0.01) && nearAll(lab.pos, [300, 100]), "a text source restyles the selected text layer and keeps its position", JSON.stringify(lab));
  await snippet(`aeDeselectAll(C(args.id)); return {};`, { id: cu.id });
  check((await errorCode(build(src, { update: true }))) === "NO_SELECTION", "nothing selected -> NO_SELECTION");

  // ---------------------------------------------------------------------------------------------------------
  console.log("== group tools");
  const ct = await newComp("tools");
  await build(doc([
    group("Grp", [rect("R1", 100, 100, 80, 80, solid([255, 0, 0])), rect("R2", 220, 140, 60, 60, solid([0, 0, 255]))]),
    group("Anim", [rect("R3", 400, 100, 60, 60, solid([0, 200, 0]))]),
    rect("Outside", 500, 400, 50, 50, solid([255, 140, 0])),
  ]), { groupMode: "split" });
  const before = await render(ct.id, 0);
  await snippet(`var c = C(args.id); var p = byName(c, "Anim").property("ADBE Transform Group").property("ADBE Position");
    var v = p.value; p.setValueAtTime(0, v); p.setValueAtTime(1, [v[0] + 100, v[1]]); aeDeselectAll(c); byName(c, "Grp").selected = true; return {};`, { id: ct.id });
  const pr = await tool("precomp");
  const pinfo = await snippet(`var c = C(args.id); var P = byName(c, "Grp");
    return { isComp: !!(P && P.source instanceof CompItem), w: P.source.width, h: P.source.height, layers: P.source.numLayers, collapse: P.collapseTransformation };`, { id: ct.id });
  check(pinfo.isComp && pinfo.w === 180 && pinfo.h === 100 && pinfo.layers === 3, "precomp: group null + children in a precomp trimmed to their bounds", JSON.stringify(pinfo) + " " + JSON.stringify(pr));
  const afterPre = await render(ct.id, 0);
  check(like(px(afterPre, 140, 140), px(before, 140, 140), 8) && like(px(afterPre, 250, 170), px(before, 250, 170), 8) && px(afterPre, 140, 140)[0] > 200, "precomp: the picture doesn't move");
  await snippet(`var c = C(args.id); aeDeselectAll(c); byName(c, "Anim").selected = true; return {};`, { id: ct.id });
  await tool("precomp", { collapse: true });
  const ainfo = await snippet(`var c = C(args.id); var P = byName(c, "Anim");
    return { keys: P.property("ADBE Transform Group").property("ADBE Position").numKeys, w: P.source.width, h: P.source.height, collapse: P.collapseTransformation };`, { id: ct.id });
  check(ainfo.keys === 2 && ainfo.w === 60 && ainfo.h === 60 && ainfo.collapse, "precomp: an animated group hands its keyframes to the precomp layer; collapse setting applied", JSON.stringify(ainfo));
  const at1 = await render(ct.id, 1);
  check(px(at1, 530, 130)[1] > 150 && px(at1, 430, 130)[3] < 20, "precomp: the moved animation still plays (green at x+100 at 1 s)", JSON.stringify([px(at1, 530, 130), px(at1, 430, 130)]));
  // matte and parent of a lone layer are kept on the precomp layer
  await snippet(`var c = C(args.id); var O = byName(c, "Outside");
    var m = c.layers.addShape(); m.name = "Clip"; var g = m.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
    g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([30, 30]);
    m.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");
    m.property("ADBE Transform Group").property("ADBE Position").setValue([525, 425]);
    m.moveBefore(O); O.setTrackMatte(m, TrackMatteType.ALPHA);
    var rig = c.layers.addNull(); rig.name = "Rig"; O.parent = rig;
    aeDeselectAll(c); O.selected = true; return {};`, { id: ct.id });
  await tool("precomp");
  const oinfo = await snippet(`var c = C(args.id); var P = byName(c, "Outside");
    return { comp: P.source instanceof CompItem, matte: P.hasTrackMatte ? P.trackMatteLayer.name : null, parent: P.parent ? P.parent.name : null };`, { id: ct.id });
  check(oinfo.comp && oinfo.matte === "Clip" && oinfo.parent === "Rig", "precomp: a lone layer's track matte and parent move to the precomp layer", JSON.stringify(oinfo));
  // decomp
  await snippet(`var c = C(args.id); aeDeselectAll(c); byName(c, "Grp").selected = true; return {};`, { id: ct.id });
  const dr = await tool("decomp");
  const dinfo = await snippet(`var c = C(args.id); var G = byName(c, "Grp"), r1 = byName(c, "R1"), r2 = byName(c, "R2");
    return { isNull: !!(G && G.nullLayer), note: G ? aeNote(G, "group") !== null : false, p1: r1 && r1.parent ? r1.parent.name : null, p2: r2 && r2.parent ? r2.parent.name : null, comp: !!itemNamed("Grp") && itemNamed("Grp") instanceof CompItem };`, { id: ct.id });
  check(dinfo.isNull && dinfo.note && dinfo.p1 === "Grp" && dinfo.p2 === "Grp" && !dinfo.comp, "decomp: the layers come back under the group null; the unused precomp is removed", JSON.stringify(dinfo) + " " + JSON.stringify(dr));
  const afterDe = await render(ct.id, 0);
  check(like(px(afterDe, 140, 140), px(before, 140, 140), 8) && like(px(afterDe, 250, 170), px(before, 250, 170), 8), "decomp: the picture doesn't move");
  await snippet(`var c = C(args.id); aeDeselectAll(c); byName(c, "Anim").selected = true; return {};`, { id: ct.id });
  await tool("decomp");
  const an = await snippet(`var c = C(args.id); var G = byName(c, "Anim"); return { isNull: G.nullLayer, keys: G.property("ADBE Transform Group").property("ADBE Position").numKeys, parent: byName(c, "R3").parent.name };`, { id: ct.id });
  const at1b = await render(ct.id, 1);
  check(an.isNull && an.keys === 2 && an.parent === "Anim" && px(at1b, 530, 130)[1] > 150, "decomp: the precomp layer's animation moves to the group null", JSON.stringify(an));
  // toggle / delete, with an "Bounds" group layer too
  await snippet(`var c = C(args.id); var L = c.layers.addShape(); L.name = "OL group"; L.guideLayer = true;
    var r = L.property("ADBE Root Vectors Group").addProperty("ADBE Vector Shape - Rect"); r.name = "Bounds"; r.property("ADBE Vector Rect Size").setValue([100, 100]);
    L.property("ADBE Transform Group").property("ADBE Position").setValue([700, 300]);
    var k = c.layers.addShape(); k.name = "OL child"; var g = k.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
    g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([40, 40]);
    k.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");
    k.property("ADBE Transform Group").property("ADBE Position").setValue([720, 310]); k.parent = L; aeDeselectAll(c); return {};`, { id: ct.id });
  const t1 = await tool("toggle");
  const en1 = await snippet(`var c = C(args.id); return { grp: byName(c, "Grp").enabled, anim: byName(c, "Anim").enabled, ol: byName(c, "OL group").enabled };`, { id: ct.id });
  await tool("toggle");
  const en2 = await snippet(`var c = C(args.id); return { grp: byName(c, "Grp").enabled, ol: byName(c, "OL group").enabled };`, { id: ct.id });
  check(!en1.grp && !en1.anim && !en1.ol && en2.grp && en2.ol, "toggle: every group layer (CreativeLink nulls and Bounds layers) off, then on again", JSON.stringify([t1, en1, en2]));
  await snippet(`var c = C(args.id); aeDeselectAll(c); byName(c, "Grp").selected = true; byName(c, "OL group").selected = true; return {};`, { id: ct.id });
  const del = await tool("delete");
  const dl = await snippet(`var c = C(args.id); var k = byName(c, "OL child"); return { grp: !!byName(c, "Grp"), ol: !!byName(c, "OL group"), anim: !!byName(c, "Anim"), r1: byName(c, "R1").parent, k: k.parent, kpos: k.property("ADBE Transform Group").property("ADBE Position").value };`, { id: ct.id });
  const afterDel = await render(ct.id, 0);
  check(!dl.grp && !dl.ol && dl.anim && dl.r1 === null && dl.k === null && nearAll(dl.kpos, [720, 310]) && like(px(afterDel, 140, 140), px(before, 140, 140), 8), "delete: the selected group layers go, their children stay where they were", JSON.stringify(dl) + " " + JSON.stringify(del));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== components");
  const cc = await newComp("components");
  const button = (name, y, label, extra = {}) => ({ kind: "comp", name, opacity: 1, blendMode: "normal", x: 50, y, width: 200, height: 60, component: { main: "10:1", name: "Button" }, children: [rect("bg", 0, 0, 200, 60, solid([30, 30, 60])), text("Label", label, 20, 40, { id: "10:2" }, [run(label, { rgb: [255, 255, 255] })])], ...extra });
  await build(doc([button("Button A", 50, "Buy"), button("Button B", 150, "Sold out", { overrides: [{ id: "10:2", text: "Sold out" }] })]));
  await build(doc([button("Button C", 250, "Buy", { width: 300, height: 90, overrides: [{ id: "10:2", text: "Later" }] })]));
  const comp = await snippet(`var c = C(args.id); var comps = 0, main = null;
    for (var i = 1; i <= app.project.numItems; i++) { var it = app.project.item(i); var n = (it instanceof CompItem) ? aeNote(it, "component") : null; if (n && n.main === "10:1") { comps++; main = it; } }
    function ov(name) { var L = byName(c, name); var o = L.property("ADBE Layer Overrides"); if (!o || !o.numProperties) return null; return String(o.property(1).value.text); }
    var A = byName(c, "Button A"), B = byName(c, "Button B"), Cc = byName(c, "Button C");
    return { comps: comps, same: A.source === B.source && B.source === Cc.source, egp: main.motionGraphicsTemplateControllerCount, egpName: main.getMotionGraphicsTemplateControllerName(1),
      a: ov("Button A"), b: ov("Button B"), c: ov("Button C"), scaleC: Cc.property("ADBE Transform Group").property("ADBE Scale").value };`, { id: cc.id });
  check(comp.comps === 1 && comp.same, "one precomp per main component, reused by later instances and transfers", JSON.stringify(comp));
  check(comp.egp === 1 && comp.egpName === "Label", "the component's text is in Essential Graphics, named after the layer", JSON.stringify(comp));
  check(comp.a === "Buy" && comp.b === "Sold out" && comp.c === "Later", "instance overrides set through Essential Properties, matched by text id", JSON.stringify(comp));
  check(nearAll(comp.scaleC, [150, 150]), "an instance of another size is scaled to it", JSON.stringify(comp.scaleC));
  await snippet(`var c = C(args.id); c.openInViewer(); aeDeselectAll(c); byName(c, "Button B").selected = true; return {};`, { id: cc.id });
  const rc = await ae("ae-read.jsx", { what: "layers", comps: true, tmpDir: OUT });
  const bn = rc.nodes[0];
  check(bn && bn.component && bn.component.main === "10:1" && bn.overrides && bn.overrides[0].text === "Sold out" && byNameDeep(bn.children).Label.id === "10:2", "reader: component, overrides and text ids come back", JSON.stringify(bn && { c: bn.component, o: bn.overrides }));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== settings");
  const csc = await newComp("scale", 1000, 600);
  await build({ ...doc([rect("Scaled", 0, 0, 100, 100, solid([255, 0, 0]), { strokes: [stroke([0, 0, 0], 2)] }), text("Scaled text", "Hi", 10, 150, {}, [run("Hi", { size: 20 })])]), artboard: { name: "Small", width: 500, height: 200 } }, { scaleToComp: true });
  const rsc = byNameDeep((await readAll(csc.id)).nodes);
  check(nearAll(bounds(rsc.Scaled.subpaths), [0, 100, 200, 300]) && near(rsc.Scaled.strokes[0].width, 4), "scaleToComp: 500 px artboard scaled x2 to the 1000 px comp, centred vertically", JSON.stringify(bounds(rsc.Scaled.subpaths)));
  check(near(rsc["Scaled text"].runs[0].size, 40) && near(rsc["Scaled text"].frame.y, 400), "scaleToComp: font size and text position scale too", JSON.stringify(rsc["Scaled text"].frame));
  const cset = await newComp("settings");
  const precompNode = (name) => ({ kind: "comp", name, opacity: 1, blendMode: "normal", x: 300, y: 300, width: 100, height: 100, children: [rect(name + " dot", 10, 10, 50, 50, solid([0, 0, 0]))] });
  await build(doc([precompNode("Collapsed"), rect("Bare", 20, 20, 50, 50, solid([0, 0, 255]))]), { collapse: true });
  await build(doc([precompNode("Plain"), rect("No placeholders", 100, 20, 50, 50, solid([0, 0, 255]))]), { placeholders: false });
  const st = await snippet(`var c = C(args.id);
    function strokes(name) { var g = byName(c, name).property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group"); var n = 0, off = 0;
      for (var i = 1; i <= g.numProperties; i++) if (g.property(i).matchName === "ADBE Vector Graphic - Stroke") { n++; if (!g.property(i).enabled) off++; } return [n, off]; }
    return { collapsed: byName(c, "Collapsed").collapseTransformation, plain: byName(c, "Plain").collapseTransformation, bare: strokes("Bare"), none: strokes("No placeholders") };`, { id: cset.id });
  check(st.collapsed === true && st.plain === false, "collapse: precomp layers get collapsed transformations only when asked", JSON.stringify(st));
  check(st.bare[0] === 1 && st.bare[1] === 1 && st.none[0] === 0, "placeholders: a switched-off stroke by default, none with placeholders: false", JSON.stringify(st));
  const rset = byNameDeep((await readAll(cset.id)).nodes);
  check(rset.Bare && rset.Bare.strokes.length === 0, "the reader ignores placeholder paints");
  const png = writePng(join(OUT, "tiny.png"), 4, 4, [0, 128, 255, 255]);
  const absAssets = join(OUT, "assets abs");
  await build(doc([{ kind: "image", name: "Img abs", file: png, x: 0, y: 300, width: 20, height: 20, rotation: 0, opacity: 1, blendMode: "normal" }]), { assets: absAssets });
  await build(doc([{ kind: "image", name: "Img rel", file: png, x: 40, y: 300, width: 20, height: 20, rotation: 0, opacity: 1, blendMode: "normal" }]), { assets: "./Somewhere" });
  const files = await snippet(`var c = C(args.id); return { abs: byName(c, "Img abs").source.mainSource.file.fsName, rel: byName(c, "Img rel").source.mainSource.file.fsName, saved: !!app.project.file };`, { id: cset.id });
  check(files.abs.indexOf(absAssets) === 0, "assets: an absolute folder is used as is", files.abs);
  check(files.saved || files.rel.indexOf(join(homedir(), "Documents", "CreativeLink Assets")) === 0, "assets: an unsaved project falls back to ~/Documents/CreativeLink Assets", files.rel);

  // ---------------------------------------------------------------------------------------------------------
  console.log("== file kind (layered PSD)");
  const psd = writePsd(join(OUT, "wf layers.psd"), 200, 120, [{ name: "Red box", x: 10, y: 10, w: 50, h: 50, rgb: [255, 0, 0] }, { name: "Blue box", x: 100, y: 40, w: 80, h: 50, rgb: [0, 0, 255] }]);
  const cf = await newComp("file", 400, 300);
  const bf = await build({ format: "creativelink/2", kind: "file", source: "illustrator", artboard: { name: "x", width: 400, height: 300 }, path: psd, fileType: "psd" });
  const fi = await snippet(`var c = C(args.id); var out = { layers: [] };
    for (var i = 1; i <= c.numLayers; i++) { var L = c.layer(i); out.layers.push({ name: L.name, nul: L.nullLayer, parent: L.parent ? L.parent.name : null, src: L.source ? L.source.name : null, collapse: L.collapseTransformation }); }
    var item = itemNamed("wf layers"); out.kept = !!item && item instanceof CompItem; return out;`, { id: cf.id });
  const nul = fi.layers.find((l) => l.nul);
  const boxes = fi.layers.filter((l) => /box/.test(l.name));
  check(bf.created === 3 && nul && boxes.length === 2 && boxes.every((b) => b.parent === nul.name), "file: the PSD's layers land in the comp under a group null", JSON.stringify(fi.layers) + " " + JSON.stringify(bf));
  check(fi.kept && !fi.layers.some((l) => l.src === "wf layers"), "file: the imported comp stays in the project; no precomp layer is left", JSON.stringify(fi));
  const fimg = await render(cf.id, 0);
  check(px(fimg, 135, 125)[0] > 200 && px(fimg, 135, 125)[2] < 60 && px(fimg, 240, 155)[2] > 200, "file: layers in place (red and blue boxes where the PSD has them)", JSON.stringify([px(fimg, 135, 125), px(fimg, 240, 155)]));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== swatches");
  const sw = { format: "creativelink/2", kind: "swatches", source: "illustrator", artboard: { name: "x", width: 800, height: 600 }, swatches: [{ name: "Brand red", rgb: [230, 40, 40] }, { name: "Ink", rgb: [20, 20, 30] }] };
  const csw = await newComp("swatches");
  await build(sw);
  const pl = await snippet(`var L = byName(C(args.id), "CreativeLink swatches"); var r = L.property("ADBE Root Vectors Group"); return { guide: L.guideLayer, groups: [r.property(1).name, r.property(2).name] };`, { id: csw.id });
  check(pl.guide && pl.groups[0] === "Brand red" && pl.groups[1] === "Ink", "plain swatches: a guide layer with one named square per colour", JSON.stringify(pl));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== guide nodes");
  const cg = await newComp("guides");
  const gres = await build({ format: "creativelink/2", kind: "guides", source: "illustrator", artboard: { name: "x", width: 800, height: 600 }, guides: [{ orientation: "horizontal", position: 33 }],
    nodes: [rect("Guide rect", 50, 50, 200, 100, null, { guide: true }), { kind: "shape", name: "Guide line", guide: true, opacity: 1, blendMode: "normal", subpaths: [{ closed: false, op: "add", points: [pt(300, 0), pt(300, 200)] }], fills: [], strokes: [] }] });
  const gi = await snippet(`var c = C(args.id); var L = byName(c, "Guide rect"); var g = L.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
    var s = null; for (var i = 1; i <= g.numProperties; i++) if (g.property(i).matchName === "ADBE Vector Graphic - Stroke" && g.property(i).enabled) s = g.property(i);
    var gs = []; for (var k = 0; k < c.guides.length; k++) gs.push([c.guides[k].orientationType, c.guides[k].position]);
    var pref = app.preferences.getPrefAsString("Main Pref Section v2", "Pref_GUIDE_COLOR", PREFType.PREF_Type_MACHINE_INDEPENDENT);
    return { guide: L.guideLayer, color: s ? s.property("ADBE Vector Stroke Color").value : null, width: s ? s.property("ADBE Vector Stroke Width").value : null, guides: gs, pref: String(pref) };`, { id: cg.id });
  const pm = /([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(gi.pref) || [0, "20", "e0", "ff"];
  const want = [1, 2, 3].map((i) => parseInt(pm[i], 16) / 255);
  check(gres.created === 3 && gi.guide && nearAll(gi.color, want, 0.01) && near(gi.width, 0.5, 0.01), "guide nodes: guide layers stroked in Ae's guide colour", JSON.stringify(gi));
  check(gi.guides.length === 2 && gi.guides.some((g) => near(g[1], 300)), "a straight guide node becomes a comp guide", JSON.stringify(gi.guides));
  await snippet(`C(args.id).openInViewer(); return {};`, { id: cg.id });
  const gr = await ae("ae-read.jsx", { what: "guides" });
  const gn = (gr.nodes || []).find((n) => n.name === "Guide rect");
  check(gn && gn.guide === true && nearAll(bounds(gn.subpaths), [50, 50, 250, 150]), "reader: guide layers come back as guide nodes", JSON.stringify(gr.nodes && gr.nodes.map((n) => n.name)));

  // ---------------------------------------------------------------------------------------------------------
  console.log("== exact gradient colours from a saved project");
  if (!snap.saved && snap.ids.length === 0 && !KEEP) {
    // only from an empty, untitled project: it is saved to the temp folder, then replaced by a new untitled one
    const ca = await newComp("aep");
    const stops = [{ at: 0, mid: 0.3, rgb: [255, 0, 0], opacity: 1 }, { at: 0.4, mid: 0.7, rgb: [0, 255, 0], opacity: 0.5 }, { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 }];
    await build(doc([rect("Exact", 20, 20, 300, 100, { type: "gradient", gradient: "linear", start: [20, 70], end: [320, 70], stops, opacity: 1, blendMode: "normal" })]));
    const aepFile = join(OUT, "workflow test.aep");
    try {
      await snippet(`app.project.save(new File(args.f)); return { dirty: app.project.dirty };`, { f: aepFile });
      await scratch("selectAll", { id: ca.id });
      const raw = await ae("ae-read.jsx", { what: "layers", tmpDir: OUT });
      const sf = raw.nodes[0].fills[0].stopsFrom || {};
      const exact = resolveGradientStrips(structuredClone(raw)).nodes[0].fills[0].stops;
      check(!!sf.aep && !!sf.file && JSON.stringify(exact) === JSON.stringify(stops), "saved, unchanged project: the stops come from the .aep exactly (midpoints and stop opacity included)", JSON.stringify(exact));
      await snippet(`byName(C(args.id), "Exact").name = "Exact (edited)"; return { dirty: app.project.dirty };`, { id: ca.id });
      await scratch("selectAll", { id: ca.id });
      const raw2 = await ae("ae-read.jsx", { what: "layers", tmpDir: OUT });
      const sf2 = raw2.nodes[0].fills[0].stopsFrom || {};
      check(!sf2.aep && !!sf2.file, "changed project: no .aep lookup, the rendered strip measures the stops");
    } finally {
      await snippet(`if (app.project.file && app.project.file.fsName === new File(args.f).fsName) { app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); app.newProject(); } return { file: app.project.file, items: app.project.numItems };`, { f: aepFile });
    }
  } else console.log("  skip: needs an empty, untitled project (it is saved to the temp folder for this check)");
} finally {
  if (!KEEP) {
    const r = await scratch("cleanup", { keep: snap.ids });
    for (const d of assetDirs()) if (!assetsBefore.has(d)) rmSync(d, { recursive: true, force: true });
    console.log(`\ncleanup: removed ${r.removed} project item(s); output in ${OUT}`);
  } else console.log(`\nkept the test comps; output in ${OUT}`);
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exitCode = failed ? 1 : 0;
