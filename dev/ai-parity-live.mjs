#!/usr/bin/env node
// Live test for Illustrator's parity features: Pathfinder intersect and live
// booleans, glow effects, group mattes (text, group, inverted, luma, image), text stroke / kerning / direction /
// gradient fills, image fit, auto-expand (symbols, blends, group appearances), linked images, guide objects and
// flattened rasters. Builds a fixture in a new Illustrator document, inspects it by script, reads it back and
// closes the document without saving. Needs Illustrator running and the Inter font installed.
// usage: node dev/ai-parity-live.mjs
import { writeFileSync, mkdtempSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { runScript, makeWorkDir } from "../src/host.mjs";

const OUT = mkdtempSync(join(tmpdir(), "creativelink-ai-parity-"));
let failed = 0;
const check = (cond, msg, extra = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}${!cond && extra ? "  " + extra : ""}`);
  if (!cond) failed++;
};
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol;
const run = (script, args = {}) => runScript("ai", script, args, makeWorkDir());
let snip = 0;
function snippet(body, args = {}) {
  const f = join(OUT, `snippet-${++snip}.jsx`);
  writeFileSync(f, `function main(args) {\napp.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;\n${body}\n}\n`);
  return run(f, args);
}

// ---- a small PNG (w x h, one colour) ------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(path, w, h, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 4).map((_, i) => rgba[i % 4])]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
  return path;
}
const pngWide = png(join(OUT, "wide.png"), 40, 20, [30, 140, 230, 255]);
const pngLinked = png(join(OUT, "linked.png"), 60, 30, [230, 120, 30, 255]);

// ---- fixture ----------------------------------------------------------------------
const K = 0.5522847498;
const solid = (rgb, opacity = 1) => ({ type: "solid", rgb, opacity, blendMode: "normal" });
const rect = (x, y, w, h, op = "add") => ({ closed: true, op, points: [[x, y, x, y, x, y], [x + w, y, x + w, y, x + w, y], [x + w, y + h, x + w, y + h, x + w, y + h], [x, y + h, x, y + h, x, y + h]] });
const ellipse = (cx, cy, r, op = "add") => {
  const k = r * K;
  return { closed: true, op, points: [[cx, cy - r, cx - k, cy - r, cx + k, cy - r], [cx + r, cy, cx + r, cy - k, cx + r, cy + k], [cx, cy + r, cx + k, cy + r, cx - k, cy + r], [cx - r, cy, cx - r, cy + k, cx - r, cy - k]] };
};
const shape = (name, subpaths, fill, extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths, fills: fill ? [fill] : [], strokes: [], ...extra });
const run0 = (text, extra = {}) => ({ from: 0, to: text.length, font: "Inter-Bold", family: "Inter", style: "Bold", size: 60, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const text = (name, str, x, y, extra = {}, runExtra = {}) => ({ kind: "text", name, text: str, opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x, y }, runs: [run0(str, runExtra)], ...extra });
const group = (name, children, extra = {}) => ({ kind: "group", name, opacity: 1, blendMode: "passThrough", children, ...extra });
// half of a circle (centre 420,70, r 40) inside the rectangle 320..420: the flattened intersect result
const half = { closed: true, op: "add", points: [[420, 30, 420, 30, 420 - 40 * K, 30], [380, 70, 380, 70 - 40 * K, 380, 70 + 40 * K], [420, 110, 420 - 40 * K, 110, 420, 110]] };
const grad = { type: "gradient", gradient: "linear", start: [450, 300], end: [650, 300], stops: [{ at: 0, mid: 0.5, rgb: [255, 0, 0], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 }], opacity: 1, blendMode: "normal" };

const fixture = {
  format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", artboard: { name: "Parity", width: 800, height: 600, background: null },
  nodes: [
    shape("Lens", [rect(20, 20, 100, 100), ellipse(120, 70, 50, "intersect")], solid([220, 40, 40])),
    shape("Donut live", [rect(200, 20, 100, 100), ellipse(250, 70, 25, "subtract")], solid([40, 60, 220]), { boolean: { op: "subtract", operands: [shape("Box", [rect(200, 20, 100, 100)]), shape("Hole", [ellipse(250, 70, 25)])] } }),
    shape("Half live", [half], solid([40, 160, 90]), { boolean: { op: "intersect", operands: [shape("Box", [rect(320, 20, 100, 100)]), shape("Disc", [ellipse(420, 70, 40)])] } }),
    shape("Glowing", [rect(470, 30, 80, 80)], solid([255, 255, 255]), {
      effects: [
        { type: "outerGlow", rgb: [255, 0, 0], opacity: 1, blendMode: "screen", size: 20, spread: 0, range: 50, noise: 0, technique: "softer" },
        { type: "innerGlow", rgb: [0, 0, 255], opacity: 1, blendMode: "normal", size: 10, choke: 0, source: "center" },
        { type: "innerShadow", rgb: [0, 0, 0], opacity: 0.5, blendMode: "multiply", x: 2, y: 2, blur: 8, spread: 0 },
        { type: "dropShadow", rgb: [0, 0, 0], opacity: 0.5, blendMode: "multiply", x: 4, y: 4, blur: 8, spread: 0 },
        { type: "layerBlur", radius: 4 },
        { type: "bevel", style: "innerBevel", size: 5 },
      ],
    }),
    group("Text matte", [shape("Green", [rect(20, 160, 200, 80)], solid([40, 200, 90]))], { matte: { node: text("CLIP", "CLIP", 30, 225), type: "alpha", inverted: false, visible: false } }),
    group("Inverted", [shape("Orange", [rect(240, 160, 120, 80)], solid([250, 150, 30]))], { matte: { node: shape("Hole", [ellipse(300, 200, 30)]), type: "alpha", inverted: true, visible: false } }),
    group("Group matte", [shape("Purple", [rect(380, 160, 140, 80)], solid([140, 60, 200]))], {
      matte: { node: group("Dots", [shape("Dot 1", [ellipse(410, 200, 25)], solid([0, 0, 0])), shape("Dot 2", [ellipse(480, 200, 25)], solid([0, 0, 0]))]), type: "alpha", inverted: false, visible: true },
    }),
    group("Luma", [shape("Teal", [rect(540, 160, 100, 80)], solid([30, 160, 160]))], { matte: { node: shape("Spot", [ellipse(590, 200, 35)], solid([255, 255, 255])), type: "luma", inverted: false, visible: false } }),
    group("Image matte", [shape("Grey", [rect(660, 160, 100, 80)], solid([128, 128, 128]))], { matte: { node: { kind: "image", name: "Mask px", opacity: 1, blendMode: "normal", file: pngWide, x: 660, y: 160, width: 100, height: 80, rotation: 0 }, type: "luma", inverted: false, visible: false } }),
    group("Both", [shape("Navy", [rect(20, 260, 120, 80)], solid([20, 30, 120]))], { mask: [rect(20, 260, 60, 80)], matte: { node: text("AB", "AB", 25, 330, {}, { size: 70 }), type: "alpha", inverted: false, visible: false } }),
    {
      ...text("Stroked", "Stroke kern", 180, 300, {}, { size: 36 }),
      runs: [run0("Stroke", { size: 36, to: 6, stroke: { rgb: [255, 0, 0], opacity: 1, width: 2, overFill: true }, kerning: "optical", kern: -50 }), { ...run0("x", { size: 36 }), from: 6, to: 11, kerning: "none" }],
    },
    text("RTL", "Right to left", 180, 340, { direction: "rtl" }, { size: 24 }),
    text("Gradient text", "Gradient", 450, 320, { fills: [grad] }, { size: 48, rgb: [255, 0, 0] }),
    { kind: "image", name: "Fitted", opacity: 1, blendMode: "normal", file: pngWide, x: 20, y: 380, width: 100, height: 100, rotation: 0, fit: { mode: "fill", imageWidth: 40, imageHeight: 20 } },
    { kind: "image", name: "Fitted turned", opacity: 1, blendMode: "normal", file: pngWide, x: 140, y: 380, width: 100, height: 100, rotation: 30, fit: { mode: "fit", imageWidth: 40, imageHeight: 20 } },
    shape("Hexagon", [{ closed: true, op: "add", points: [0, 1, 2, 3, 4, 5].map((i) => { const a = -Math.PI / 2 + (i * Math.PI) / 3; const x = 300 + 40 * Math.cos(a), y = 430 + 40 * Math.sin(a); return [x, y, x, y, x, y]; }) }], solid([90, 90, 90]), { hint: { type: "polygon", x: 260, y: 390, width: 80, height: 80, points: 6, radius: 0, rotation: 0 } }),
    { kind: "adjustment", name: "Levels 1", opacity: 1, blendMode: "normal", adjustment: { type: "levels", inputBlack: 10, inputWhite: 245, gamma: 1, outputBlack: 0, outputWhite: 255 } },
    { kind: "mystery", name: "Mystery", opacity: 1, blendMode: "normal" },
  ],
};
const fx = join(OUT, "fixture.json");
writeFileSync(fx, JSON.stringify(fixture));

const all = (nodes) => {
  const out = [];
  const walk = (ns) => (ns || []).forEach((n) => { out.push(n); walk(n.children); if (n.matte) walk([n.matte.node]); });
  walk(nodes);
  return out;
};
const byName = (nodes) => Object.fromEntries((nodes || []).map((n) => [n.name, n]));
const bounds = (subs) => {
  let b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of subs || []) for (const p of s.points) b = [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])];
  return b;
};
const nearBox = (b, want, tol) => b && want.every((v, i) => near(b[i], v, tol));

console.log("== Illustrator parity");
const docName = (await snippet("return { doc: app.documents.add(DocumentColorSpace.RGB, 800, 600).name };")).doc;
try {
  // ---- build -------------------------------------------------------------------
  const t0 = Date.now();
  const b = await run("ai-build.jsx", { input: fx, mode: "pixel" });
  console.log(`  built ${b.created} in ${((Date.now() - t0) / 1000).toFixed(1)}s; warnings: ${JSON.stringify(b.warnings)}`);
  const W = b.warnings.join("\n");
  check(/layerBlur has no Illustrator equivalent/.test(W) && /bevel has no Illustrator equivalent/.test(W), "unsupported effects warn");
  check(/inner shadow approximated/.test(W), "inner shadow → Inner Glow, with a note");
  check(!/could not apply/.test(W), "glows and shadows apply", W);
  check(/luma matte built as an alpha/.test(W), "luma matte → alpha clip, with a warning");
  check(/clip with an image matte/.test(W), "image matte warns");
  check(/Adjustment layer "Levels 1" skipped/.test(W), "adjustment node skipped with a warning");
  check(/can't build mystery/.test(W), "unknown node kind warns");
  check(!/live boolean/.test(W), "live booleans built live", W);

  const info = await snippet(`
    var d = app.activeDocument, L = d.layers[0], out = {};
    function item(n) { for (var i = 0; i < L.pageItems.length; i++) if (L.pageItems[i].name === n) return L.pageItems[i]; return null; }
    function b(it) { var v = it.geometricBounds, ab = d.artboards[0].artboardRect; return [v[0] - ab[0], ab[1] - v[1], v[2] - ab[0], ab[1] - v[3]]; }
    function vb(it) { var v = it.visibleBounds, ab = d.artboards[0].artboardRect; return [v[0] - ab[0], ab[1] - v[1], v[2] - ab[0], ab[1] - v[3]]; }
    var lens = item("Lens"); out.lens = { type: lens.typename, b: b(lens) };
    var dl = item("Donut live"); out.donut = { type: dl.typename, kids: dl.pageItems.length, vb: vb(dl), note: dl.note };
    var hl = item("Half live"); out.half = { type: hl.typename, vb: vb(hl) };
    var gl = item("Glowing"); out.glow = { gb: b(gl), vb: vb(gl) };
    var tm = item("Text matte"); out.textMatte = { clipped: tm.clipped, top: tm.pageItems[0].typename, n: tm.pageItems.length };
    var inv = item("Inverted"); out.inverted = { clipped: inv.clipped, top: inv.pageItems[0].typename, evenodd: inv.pageItems[0].typename === "CompoundPathItem" ? inv.pageItems[0].pathItems[0].evenodd : null };
    var gm = item("Group matte"); out.groupMatte = { clipped: gm.clipped, top: gm.pageItems[0].typename, n: gm.pageItems.length, bottom: gm.pageItems[gm.pageItems.length - 1].name };
    var lu = item("Luma"); out.luma = { clipped: lu.clipped };
    var im = item("Image matte"); out.imageMatte = { clipped: im.clipped, n: im.pageItems.length };
    var bo = item("Both"); out.both = { clipped: bo.clipped, inner: bo.pageItems[1] ? bo.pageItems[1].typename + ":" + bo.pageItems[1].name + ":" + bo.pageItems[1].clipped : bo.pageItems[0].typename };
    var st = item("Stroked"), ca = st.characters[0].characterAttributes;
    function kern(i) { try { return st.characters[i].kerning; } catch (e) { return "auto"; } }
    out.stroked = { stroke: ca.strokeColor.typename, red: ca.strokeColor.red, weight: ca.strokeWeight, method: String(ca.kerningMethod), method2: String(st.characters[8].characterAttributes.kerningMethod), k1: kern(1), k6: kern(6), k7: kern(7) };
    out.rtl = String(item("RTL").textRange.paragraphAttributes.paragraphDirection);
    var gt = item("Gradient text"); out.gradText = { type: gt.typename, clipped: gt.clipped, top: gt.pageItems[0].typename, fill: gt.pageItems[1].fillColor.typename };
    var f1 = item("Fitted"); out.fitted = { type: f1.typename, clipped: f1.clipped, raster: b(f1.pageItems[1]) };
    var f2 = item("Fitted turned"), clip = f2.pageItems[0]; out.turned = { clipped: f2.clipped, c: [(b(clip)[0] + b(clip)[2]) / 2, (b(clip)[1] + b(clip)[3]) / 2], raster: f2.pageItems[1].typename };
    return out;`);
  writeFileSync(join(OUT, "build-info.json"), JSON.stringify(info, null, 1));
  check(/PathItem|CompoundPathItem/.test(info.lens.type) && nearBox(info.lens.b, [70, 20, 120, 120], 1), "intersect subpath: Pathfinder intersect result", JSON.stringify(info.lens));
  check(info.donut.type === "GroupItem" && info.donut.kids === 2 && nearBox(info.donut.vb, [200, 20, 300, 120], 1) && /subtract/.test(info.donut.note), "boolean subtract: live Pathfinder group", JSON.stringify(info.donut));
  check(nearBox(info.half.vb, [380, 30, 420, 110], 1), "boolean intersect: live result matches the flattened shape", JSON.stringify(info.half));
  check(info.glow.vb[0] < info.glow.gb[0] - 15, "outer glow widens the visible bounds", JSON.stringify(info.glow));
  check(info.textMatte.clipped && info.textMatte.top === "TextFrame", "text matte → clip group with live text", JSON.stringify(info.textMatte));
  check(info.inverted.clipped && info.inverted.top === "CompoundPathItem" && info.inverted.evenodd === true, "inverted shape matte → even-odd hole clip", JSON.stringify(info.inverted));
  check(info.groupMatte.clipped && info.groupMatte.top === "GroupItem" && info.groupMatte.n === 3 && info.groupMatte.bottom === "Dots", "group matte → group clip + visible copy at the bottom", JSON.stringify(info.groupMatte));
  check(info.luma.clipped, "luma matte clips (alpha)");
  check(!info.imageMatte.clipped && info.imageMatte.n === 1, "image matte: unclipped", JSON.stringify(info.imageMatte));
  check(info.both.clipped && /GroupItem:Both matte:true/.test(info.both.inner), "mask + matte: nested clip groups", JSON.stringify(info.both));
  const S = info.stroked;
  check(S.stroke === "RGBColor" && S.red === 255 && near(S.weight, 2, 0.01), "text stroke colour and weight", JSON.stringify(S));
  check(/OPTICAL/.test(S.method) && /NOAUTOKERN/.test(S.method2), "kerning method per run", JSON.stringify(S));
  check(S.k1 === -50 && S.k6 === -50 && (S.k7 === 0 || S.k7 === "auto"), "manual kern lands after each character of the run", JSON.stringify(S));
  check(/RIGHT_TO_LEFT/.test(info.rtl), "rtl paragraph direction", info.rtl);
  check(info.gradText.clipped && info.gradText.top === "TextFrame" && info.gradText.fill === "GradientColor", "gradient text: live text clipping a gradient", JSON.stringify(info.gradText));
  check(info.fitted.clipped && nearBox(info.fitted.raster, [-30, 380, 170, 480], 1), "image fit 'fill': image covers the frame, clipped", JSON.stringify(info.fitted));
  check(info.turned.clipped && near(info.turned.c[0], 190, 0.5) && near(info.turned.c[1], 430, 0.5), "rotated fitted image turns about the frame centre", JSON.stringify(info.turned));

  // ---- extra source art made by script: symbol, blend, linked image, group effect, painted compound clip, guides
  const extra = await snippet(`
    var d = app.activeDocument, L = d.layers[0], ab = d.artboards[0].artboardRect;
    function P(x, y) { return [ab[0] + x, ab[1] - y]; }
    function rgb(r, g, b) { var c = new RGBColor(); c.red = r; c.green = g; c.blue = b; return c; }
    var star = L.pathItems.star(P(560, 430)[0], P(560, 430)[1], 40, 18, 5); star.fillColor = rgb(240, 200, 0); star.stroked = false;
    var sym = d.symbols.add(star); var si = L.symbolItems.add(sym); si.name = "Star symbol"; star.remove();
    si.position = P(520, 390);
    var a = L.pathItems.ellipse(P(0, 500)[1], P(620, 0)[0], 30, 30), c = L.pathItems.ellipse(P(0, 530)[1], P(720, 0)[0], 30, 30);
    a.fillColor = rgb(255, 0, 0); c.fillColor = rgb(0, 0, 255); a.stroked = c.stroked = false;
    d.selection = null; d.selection = [a, c]; app.executeMenuCommand("Path Blend Make");
    var blend = d.selection[0]; blend.name = "Blend";
    var pi = L.placedItems.add(); pi.file = new File(args.png); pi.name = ""; pi.width = 120; pi.height = 60; pi.position = P(380, 470); pi.rotate(30);
    var sg = L.groupItems.add(); sg.name = "Shadow group";
    var r1 = sg.pathItems.rectangle(P(0, 520)[1], P(20, 0)[0], 50, 50); r1.fillColor = rgb(200, 0, 100); r1.stroked = false;
    var r2 = sg.pathItems.rectangle(P(0, 540)[1], P(90, 0)[0], 50, 40); r2.fillColor = rgb(0, 100, 200); r2.stroked = false;
    sg.applyEffect('<LiveEffect name="Adobe Drop Shadow"><Dict data="I blnd 1 R opac 0.75 R horz 7 R vert 7 R blur 5 B usePSLBlur 1 I csrc 0 R dark 100 B pair 1 "><Entry name="sclr" valueType="F"><Fill color="5 0 0 0"/></Entry></Dict></LiveEffect>');
    var pc = L.groupItems.add(); pc.name = "Painted clip";
    var body = pc.pathItems.rectangle(P(0, 500)[1], P(200, 0)[0], 120, 80); body.fillColor = rgb(0, 160, 255); body.stroked = false;
    var cp = pc.compoundPathItems.add(); var o1 = cp.pathItems.ellipse(P(0, 505)[1], P(210, 0)[0], 70, 70); var o2 = cp.pathItems.ellipse(P(0, 525)[1], P(230, 0)[0], 30, 30); o2.polarity = PolarityValues.NEGATIVE;
    d.selection = null; d.selection = [cp, body]; app.executeMenuCommand("makeMask");
    cp.pathItems[0].filled = true; cp.pathItems[0].fillColor = rgb(255, 255, 0); cp.pathItems[1].filled = true; cp.pathItems[1].fillColor = rgb(255, 255, 0);
    var gl = d.layers.add(); gl.name = "Guides layer";
    var gr = gl.pathItems.rectangle(P(0, 50)[1], P(600, 0)[0], 150, 100); gr.guides = true;
    var gh = gl.pathItems.add(); gh.setEntirePath([P(0, 580), P(800, 580)]); gh.guides = true;
    d.activeLayer = L;
    var sel = [];
    for (var i = 0; i < L.pageItems.length; i++) sel.push(L.pageItems[i]);
    d.selection = null; d.selection = sel;
    return { selected: d.selection.length, types: [si.typename, blend.typename, pi.typename] };`, { png: pngLinked });
  console.log(`  extra art: ${JSON.stringify(extra)}`);

  // ---- read back (for After Effects: mattes and live booleans allowed) ----------
  const r = await run("ai-read.jsx", { what: "layers", mode: "pixel", target: "ae" });
  writeFileSync(join(OUT, "ai-read.json"), JSON.stringify(r, null, 1));
  console.log(`  read ${r.nodes.length} nodes; warnings: ${JSON.stringify(r.warnings)}`);
  const n = byName(r.nodes);
  check(n.Lens?.kind === "shape" && nearBox(bounds(n.Lens.subpaths), [70, 20, 120, 120], 1), "read: intersect result as a plain shape", JSON.stringify(n.Lens && bounds(n.Lens.subpaths)));
  const dn = n["Donut live"];
  check(dn?.kind === "shape" && dn.boolean?.op === "subtract" && dn.boolean.operands.length === 2 && dn.subpaths.length === 2 && dn.subpaths[1].op === "subtract" && dn.fills[0]?.rgb?.join() === "40,60,220", "read: live boolean → subpaths + boolean", JSON.stringify(dn && { b: dn.boolean?.op, ops: dn.subpaths?.map((s) => s.op), f: dn.fills }));
  check(n["Half live"]?.boolean?.op === "intersect" && nearBox(bounds(n["Half live"].subpaths), [380, 30, 420, 110], 1), "read: live intersect flattened", JSON.stringify(n["Half live"] && bounds(n["Half live"].subpaths)));
  const tm = n["Text matte"];
  check(tm?.kind === "group" && tm.matte?.node?.kind === "text" && tm.matte.node.text === "CLIP" && tm.matte.type === "alpha" && tm.matte.visible === false && tm.children.length === 1, "read: text clip → matte", JSON.stringify(tm && { m: tm.matte, c: tm.children.length }).slice(0, 300));
  check(n.Inverted?.mask?.length === 2 && n.Inverted.mask[1].op === "xor", "read: even-odd clip → mask with xor", JSON.stringify(n.Inverted?.mask?.map((s) => s.op)));
  const gm = n["Group matte"];
  check(gm?.matte?.node?.kind === "group" && gm.matte.node.children.length === 2 && gm.children.some((c) => c.name === "Dots"), "read: group clip → matte (visible copy as a child)", JSON.stringify(gm && { m: gm.matte?.node?.kind, kids: gm.children.map((c) => c.name) }));
  check(gm?.matte?.node?.children?.every((c) => c.fills.length), "read: unpainted matte paths get a white fill", JSON.stringify(gm?.matte?.node?.children?.map((c) => c.fills)));
  const both = n.Both;
  check(both?.mask && both.children[0]?.matte?.node?.kind === "text", "read: mask + matte", JSON.stringify(both && { mask: !!both.mask, kid: both.children[0]?.name }));
  const st = n.Stroked;
  const r0 = st?.runs?.[0];
  check(r0?.stroke?.rgb?.join() === "255,0,0" && near(r0.stroke.width, 2, 0.01) && r0.kerning === "optical" && r0.kern === -50, "read: run stroke, kerning, kern", JSON.stringify(r0));
  check(st?.runs?.some((x) => x.kerning === "none" && x.from >= 6), "read: second run without auto kerning", JSON.stringify(st?.runs?.map((x) => [x.from, x.to, x.kerning, x.kern])));
  check(n.RTL?.direction === "rtl", "read: rtl direction");
  const gt = n["Gradient text"];
  check(gt?.kind === "text" && gt.fills?.[0]?.type === "gradient" && gt.runs[0].rgb.join() === "255,0,0" && near(gt.fills[0].start[0], 450, 1) && near(gt.fills[0].end[0], 650, 1), "read: gradient text → text fills", JSON.stringify(gt && { k: gt.kind, f: gt.fills, rgb: gt.runs?.[0]?.rgb }).slice(0, 300));
  check(n.Fitted?.kind === "group" && n.Fitted.mask && n.Fitted.children[0]?.kind === "image", "read: fitted image → masked group with the image");
  const sym = n["Star symbol"];
  check(sym && sym.kind !== "image" && all([sym]).some((x) => x.kind === "shape" && x.fills?.[0]?.rgb?.join() === "240,200,0"), "auto-expand: symbol → vector shape", JSON.stringify(sym && { k: sym.kind, kids: sym.children?.length }));
  const bl = n.Blend;
  check(bl && bl.kind === "group" && all([bl]).filter((x) => x.kind === "shape").length >= 3, "auto-expand: blend → its steps as shapes", JSON.stringify(bl && { k: bl.kind, n: all([bl]).length }));
  const linked = r.nodes.find((x) => x.source);
  check(linked?.kind === "image" && linked.source.file.endsWith("linked.png") && linked.source.type === "png" && near(linked.rotation, -30, 0.1) && near(linked.width, 120, 0.5) && near(linked.height, 60, 0.5), "linked image: source file, unrotated box + rotation", JSON.stringify(linked && { s: linked.source, r: linked.rotation, w: linked.width, h: linked.height }));
  check(linked && existsSync(linked.file) && statSync(linked.file).size > 0, "linked image: rendered PNG too");
  const sg = n["Shadow group"];
  check(sg?.kind === "group" && all([sg]).some((x) => x.kind === "image") && all([sg]).filter((x) => x.kind === "shape").length === 2, "group appearance (drop shadow) expanded: shapes + shadow image", JSON.stringify(sg && all([sg]).map((x) => x.kind)));
  const pc = n["Painted clip"];
  check(pc?.mask?.length === 2 && pc.children[0]?.kind === "shape" && pc.children[0].fills[0]?.rgb?.join() === "255,255,0", "painted compound clip: mask + painted copy at the bottom", JSON.stringify(pc && { m: pc.mask?.length, c0: pc.children[0]?.fills }));
  check(!r.nodes.some((x) => /^CreativeLink expand/.test(x.name)), "no expand layer leaks into the read");
  const layers = await snippet("var d = app.activeDocument, a = []; for (var i = 0; i < d.layers.length; i++) a.push(d.layers[i].name); return { layers: a.join('|'), sel: d.selection.length };");
  check(!/CreativeLink expand/.test(layers.layers) && layers.sel === extra.selected, "expand layer removed, selection restored", JSON.stringify(layers));

  // ---- read for a target without mattes: nearest vector clip ---------------------
  const r2 = await run("ai-read.jsx", { what: "layers", mode: "pixel", target: "ai" });
  const n2 = byName(r2.nodes);
  check(!n2["Text matte"]?.matte && n2["Text matte"]?.mask?.length >= 4, "no mattes: text clip → outline mask", JSON.stringify(n2["Text matte"] && { m: !!n2["Text matte"].matte, mask: n2["Text matte"].mask?.length }));
  writeFileSync(join(OUT, "ai-read-nomattes.json"), JSON.stringify(r2, null, 1));
  const r3 = byName((await run("ai-read.jsx", { what: "layers", mode: "pixel", target: "ps" })).nodes);
  check(!r3["Donut live"]?.boolean && r3["Donut live"]?.subpaths?.length === 2 && r3["Text matte"]?.matte, "for Photoshop: mattes but no live booleans", JSON.stringify(r3["Donut live"] && { b: !!r3["Donut live"].boolean, n: r3["Donut live"].subpaths?.length }));

  // ---- guides ----------------------------------------------------------------------
  const g = await run("ai-read.jsx", { what: "guides", mode: "pixel" });
  writeFileSync(join(OUT, "guides.json"), JSON.stringify(g, null, 1));
  const gn = g.nodes?.[0];
  check(g.guides?.some((x) => x.orientation === "horizontal" && near(x.position, 580, 0.01)), "guides: straight guide", JSON.stringify(g.guides));
  check(gn?.guide === true && gn.name === "Guides layer" && nearBox(bounds(gn.subpaths), [600, 50, 750, 150], 0.01), "guides: rectangle guide → node named after its layer", JSON.stringify(gn && { n: gn.name, b: bounds(gn.subpaths), hint: gn.hint }));
  const gb = await run("ai-build.jsx", { input: join(OUT, "guides.json"), mode: "pixel" });
  const gcount = await snippet("var d = app.activeDocument, n = 0, closed = 0; for (var i = 0; i < d.pathItems.length; i++) if (d.pathItems[i].guides) { n++; if (d.pathItems[i].closed && d.pathItems[i].pathPoints.length === 4) closed++; } return { n: n, closed: closed };");
  check(gb.created === 2 && gcount.n === 4 && gcount.closed === 2, "guides: guide nodes built back as guides", JSON.stringify({ created: gb.created, ...gcount }));

  // ---- flatten -----------------------------------------------------------------------
  await snippet("var d = app.activeDocument, L = d.layers.getByName('Layer 1'), s = []; for (var i = 0; i < L.pageItems.length; i++) if (L.pageItems[i].name === 'Lens' || L.pageItems[i].name === 'Donut live') s.push(L.pageItems[i]); d.selection = null; d.selection = s; return { n: s.length };");
  const fl = await run("ai-read.jsx", { what: "layers", mode: "pixel", raster: true, flatten: true });
  const f0 = fl.nodes?.[0];
  check(fl.nodes?.length === 1 && f0.kind === "image" && near(f0.x, 70, 1.5) && near(f0.width, 230, 2) && existsSync(f0.file), "flatten: one image of the whole selection", JSON.stringify(fl.nodes?.map((x) => ({ k: x.kind, x: x.x, w: x.width }))));
  const fr = await run("ai-read.jsx", { what: "layers", mode: "pixel", raster: true });
  check(fr.nodes?.length === 2 && fr.nodes.every((x) => x.kind === "image"), "raster without flatten: one image per item");
} catch (e) {
  failed++;
  console.log("ERROR", e.code || "", e.message);
} finally {
  try {
    execFileSync("osascript", ["-e", "with timeout of 5 seconds", "-e", `tell application id "com.adobe.illustrator" to close (every document whose name is "${docName}") saving no`, "-e", "end timeout"], { stdio: "ignore" });
  } catch {}
}
console.log(`\n${failed ? failed + " check(s) failed" : "all checks passed"}; dumps in ${OUT}`);
process.exitCode = failed ? 1 : 0;
