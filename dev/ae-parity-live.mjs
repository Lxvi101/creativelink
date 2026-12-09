// Live test for the After Effects parity features (SCHEMA.md): adjustment nodes, layer styles and
// Fill opacity, background blur, image fit/filters/key/source, sequence key/startTime, text stroke/kerning/
// direction/gradient fills, polygon/star hints, live booleans and group mattes. Builds hand-written
// creativelink/2 fixtures into a scratch comp, inspects the result by script, renders a few pixels, reads it back
// with jsx/ae-read.jsx, and re-sends keyed images/sequences. Needs After Effects running. Removes every
// project item and asset folder it created; never saves.
// usage: node dev/ae-parity-live.mjs [--keep]
import { writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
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
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol;
const ae = (script, args = {}) => runScript("ae", script, args, makeWorkDir());
const scratch = (action, args = {}) => ae(join(HERE, "ae-scratch.jsx"), { action, ...args, tmpDir: OUT });
let snip = 0;
function snippet(body, args = {}) {
  const f = join(OUT, `snippet-${++snip}.jsx`);
  writeFileSync(f, `function main(args) {\n${body}\n}\n`);
  return ae(f, args);
}

// ---- a tiny PNG writer (RGBA, no dependencies) ----
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4), crc = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function writePng(path, w, h, px) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 4 + 1) + 1 + x * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
  return path;
}
// 200 x 100: left half red, right half blue, a green 20 px square at the centre
const quad = (x, y, w, h) => (Math.abs(x - w / 2) < w / 20 && Math.abs(y - h / 2) < h / 10 ? [0, 200, 0, 255] : x < w / 2 ? [230, 30, 30, 255] : [30, 60, 230, 255]);
const IMG = writePng(join(OUT, "quad.png"), 200, 100, (x, y) => quad(x, y, 200, 100));
const IMG2 = writePng(join(OUT, "quad-v2.png"), 200, 100, (x, y) => (x < 100 ? [250, 220, 0, 255] : [0, 0, 0, 255]));
const SOURCE = writePng(join(OUT, "original.png"), 400, 200, (x, y) => quad(x, y, 400, 200));
mkdirSync(join(OUT, "seq"), { recursive: true });
const FRAMES = [1, 2, 3].map((i) => writePng(join(OUT, "seq", `f_${String(i).padStart(4, "0")}.png`), 64, 64, () => [i * 80, 0, 0, 255]));

// ---- fixture ----
const K = 0.5522847498;
const pt = (x, y) => [x, y, x, y, x, y];
const solid = (rgb, opacity = 1) => ({ type: "solid", rgb, opacity, blendMode: "normal" });
const grad = (x0, y0, x1, y1, a, b) => ({ type: "gradient", gradient: "linear", start: [x0, y0], end: [x1, y1], stops: [{ at: 0, mid: 0.5, rgb: a, opacity: 1 }, { at: 1, mid: 0.5, rgb: b, opacity: 1 }], opacity: 1, blendMode: "normal" });
const rectSub = (x, y, w, h, op = "add") => ({ closed: true, op, points: [pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)] });
const ellipseSub = (cx, cy, rx, ry, op = "add") => {
  const kx = rx * K, ky = ry * K;
  return { closed: true, op, points: [[cx, cy - ry, cx - kx, cy - ry, cx + kx, cy - ry], [cx + rx, cy, cx + rx, cy - ky, cx + rx, cy + ky], [cx, cy + ry, cx + kx, cy + ry, cx - kx, cy + ry], [cx - rx, cy, cx - rx, cy + ky, cx - rx, cy - ky]] };
};
const rectNode = (name, x, y, w, h, fill, extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [rectSub(x, y, w, h)], hint: { type: "rect", x, y, width: w, height: h, radius: [0, 0, 0, 0], rotation: 0 }, fills: fill ? [fill] : [], strokes: [], ...extra });
const ellipseNode = (name, cx, cy, rx, ry, fill) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [ellipseSub(cx, cy, rx, ry)], hint: { type: "ellipse", x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry, rotation: 0 }, fills: fill ? [fill] : [], strokes: [] });
function polyPoints(h) {
  const n = h.type === "star" ? h.points * 2 : h.points, cx = h.x + h.width / 2, cy = h.y + h.height / 2, r = (h.rotation * Math.PI) / 180;
  return Array.from({ length: n }, (_, i) => {
    const a = ((-90 + (i * 360) / n) * Math.PI) / 180, k = h.type === "star" && i % 2 ? h.innerRatio : 1;
    const lx = (Math.cos(a) * k * h.width) / 2, ly = (Math.sin(a) * k * h.height) / 2;
    return pt(cx + lx * Math.cos(r) - ly * Math.sin(r), cy + lx * Math.sin(r) + ly * Math.cos(r));
  });
}
const polyNode = (name, hint, fill, points) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [{ closed: true, op: "add", points: points || polyPoints(hint) }], hint, fills: [fill], strokes: [] });
const run = (text, extra = {}) => ({ from: 0, to: text.length, font: "ArialMT", family: "Arial", style: "Regular", size: 40, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const textNode = (name, text, x, y, extra = {}, runs) => ({ kind: "text", name, text, opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x, y }, runs: runs || [run(text)], ...extra });
const image = (name, x, y, w, h, extra = {}) => ({ kind: "image", name, file: IMG, x, y, width: w, height: h, rotation: 0, opacity: 1, blendMode: "normal", ...extra });
const adj = (name, adjustment, extra = {}) => ({ kind: "adjustment", name, opacity: 1, blendMode: "normal", adjustment, ...extra });

const ADJ = [
  adj("Brightness", { type: "brightnessContrast", brightness: 40, contrast: -20, legacy: false }),
  adj("Hue", { type: "hueSaturation", hue: 30, saturation: -40, lightness: 10, colorize: false }),
  adj("Colorize", { type: "hueSaturation", hue: 200, saturation: 50, lightness: -10, colorize: true }),
  adj("Levels", { type: "levels", inputBlack: 20, inputWhite: 230, gamma: 1.2, outputBlack: 10, outputWhite: 245, red: { inputBlack: 0, inputWhite: 200, gamma: 1, outputBlack: 0, outputWhite: 255 } }),
  adj("Exposure", { type: "exposure", exposure: 1.5, offset: -0.1, gamma: 0.9 }),
  adj("Vibrance", { type: "vibrance", vibrance: 30, saturation: -10 }),
  adj("Balance", { type: "colorBalance", shadows: [10, -5, 0], midtones: [0, 20, -30], highlights: [-15, 0, 5], preserveLuminosity: true }),
  adj("Photo filter", { type: "photoFilter", rgb: [0, 150, 255], density: 60, preserveLuminosity: false }),
  adj("Mixer", { type: "channelMixer", red: [80, 20, 0, 0], green: [0, 100, 0, 5], blue: [10, 0, 90, 0], monochrome: false }),
  adj("Invert", { type: "invert" }),
  adj("Posterize", { type: "posterize", levels: 6 }),
  adj("Threshold", { type: "threshold", level: 100 }),
  adj("Selective", { type: "selectiveColor", method: "absolute", reds: [10, -20, 0, 5], blues: [0, 0, 30, 0], blacks: [0, 0, 0, 15] }, { opacity: 0.5, blendMode: "multiply", mask: [rectSub(50, 50, 300, 200), ellipseSub(200, 150, 60, 60, "subtract")] }),
];

const STYLED = rectNode("Styled", 40, 560, 140, 90, solid([90, 140, 220]), {
  fillOpacity: 0.6,
  effects: [
    { type: "dropShadow", rgb: [0, 0, 0], opacity: 0.6, blendMode: "multiply", x: 4, y: 6, blur: 10, spread: 3, noise: 0 },
    { type: "innerShadow", rgb: [20, 0, 60], opacity: 0.5, blendMode: "multiply", x: 0, y: 3, blur: 6, spread: 0 },
    { type: "innerShadow", rgb: [255, 0, 0], opacity: 0.4, blendMode: "normal", x: 2, y: 2, blur: 5, spread: 1 },
    { type: "outerGlow", rgb: [255, 255, 190], opacity: 0.8, blendMode: "screen", size: 12, spread: 10, range: 60, noise: 5, jitter: 0, technique: "precise", gradient: grad(0, 0, 1, 0, [255, 200, 0], [255, 0, 120]) },
    { type: "bevel", style: "emboss", technique: "chiselHard", depth: 150, direction: "down", size: 6, soften: 2, angle: 60, altitude: 40, highlight: { rgb: [255, 255, 220], opacity: 0.6, blendMode: "screen" }, shadow: { rgb: [30, 0, 0], opacity: 0.7, blendMode: "multiply" } },
    { type: "stroke", rgb: [0, 90, 0], opacity: 0.9, blendMode: "normal", size: 4, position: "inside" },
    { type: "satin", rgb: [40, 0, 80], opacity: 0.4, blendMode: "multiply", angle: 30, distance: 8, size: 10, invert: false },
    { type: "colorOverlay", rgb: [255, 128, 0], opacity: 0.25, blendMode: "overlay" },
    { type: "gradientOverlay", paint: grad(0, 0, 1, 0, [0, 0, 0], [255, 255, 255]), opacity: 0.5, blendMode: "softLight", style: "radial", angle: 45, reverse: true, align: true, scale: 120, offset: [5, -5] },
  ],
});
const GLOWING = rectNode("Glowing", 220, 560, 120, 90, solid([30, 30, 30]), {
  effects: [
    { type: "innerGlow", rgb: [0, 255, 200], opacity: 0.9, blendMode: "screen", size: 15, choke: 20, range: 40, noise: 0, jitter: 0, technique: "softer", source: "center" },
    { type: "stroke", opacity: 1, blendMode: "normal", size: 3, position: "center", paint: grad(0, 0, 1, 0, [255, 0, 0], [0, 0, 255]) },
  ],
});
const BLURRED = rectNode("Frosted", 380, 560, 120, 90, solid([255, 255, 255], 0.3), { effects: [{ type: "backgroundBlur", radius: 10 }] });
const FILLONLY = rectNode("Faded fill", 540, 560, 100, 90, solid([200, 0, 0]), { fillOpacity: 0.5 });

const HEX = { type: "polygon", x: 20, y: 20, width: 160, height: 120, points: 6, radius: 8, rotation: 0 };
const STAR = { type: "star", x: 200, y: 20, width: 120, height: 120, points: 5, innerRatio: 0.4, radius: 0, rotation: 15 };
const BADSTAR = { type: "star", x: 340, y: 20, width: 100, height: 100, points: 5, innerRatio: 0.5, radius: 0, rotation: 0 };
const SHAPES = [
  polyNode("Hexagon", HEX, solid([240, 160, 0])),
  polyNode("Star", STAR, solid([200, 40, 120])),
  polyNode("Bad star", BADSTAR, solid([80, 80, 80]), polyPoints({ ...BADSTAR, points: 6 })),
  { kind: "shape", name: "Boolean", opacity: 1, blendMode: "normal", subpaths: [rectSub(470, 20, 120, 120), ellipseSub(560, 80, 40, 40, "subtract")], fills: [solid([220, 30, 30])], strokes: [],
    boolean: { op: "subtract", operands: [rectNode("Base", 470, 20, 120, 120), ellipseNode("Hole", 560, 80, 40, 40)] } },
  { kind: "shape", name: "Nested", opacity: 1, blendMode: "normal", subpaths: [rectSub(620, 20, 80, 120), ellipseSub(720, 80, 40, 40)], fills: [solid([30, 160, 90])], strokes: [],
    boolean: { op: "add", operands: [rectNode("Bar", 620, 20, 80, 120), { kind: "shape", name: "Lens", subpaths: [ellipseSub(720, 80, 40, 40)], fills: [], strokes: [], boolean: { op: "intersect", operands: [ellipseNode("L", 700, 80, 40, 40), ellipseNode("R", 740, 80, 40, 40)] } }] } },
];

const TEXTS = [
  textNode("Stroked", "Strokes", 20, 230, {}, [
    run("Strokes", { from: 0, to: 3, stroke: { rgb: [255, 0, 0], opacity: 1, width: 3, overFill: true }, kerning: "optical" }),
    run("Strokes", { from: 3, to: 7, kern: 120, kerning: "none" }),
  ]),
  textNode("RTL", "Right to left", 300, 230, { direction: "rtl" }),
  textNode("Gradient text", "Gradient", 560, 230, { fills: [grad(560, 0, 740, 0, [255, 0, 0], [0, 0, 255])] }, [run("Gradient", { size: 60, rgb: [255, 0, 0] })]),
];

const IMAGES = [
  image("Fill", 20, 300, 100, 100, { fit: { mode: "fill", imageWidth: 200, imageHeight: 100 } }),
  image("Fit", 140, 300, 100, 100, { fit: { mode: "fit", imageWidth: 200, imageHeight: 100 } }),
  image("Crop", 260, 300, 120, 80, { fit: { mode: "crop", imageWidth: 200, imageHeight: 100, transform: [[0.5, 0, 0.25], [0, 0.5, 0.25]] } }),
  image("Tile", 400, 300, 300, 120, { fit: { mode: "tile", imageWidth: 200, imageHeight: 100, scale: 0.5 } }),
  image("Stretch", 720, 300, 150, 60, { fit: { mode: "stretch", imageWidth: 200, imageHeight: 100 }, rotation: 20 }),
  image("Filtered", 20, 440, 100, 50, { key: "parity-test:img:1", filters: { saturation: -0.5, contrast: 0.3, exposure: 0.2, temperature: 0.4, tint: 0, highlights: -0.3, shadows: 0 } }),
  image("Linked", 140, 440, 100, 50, { source: { file: SOURCE, type: "png" } }),
];
const SEQ = { kind: "sequence", name: "Seq", files: FRAMES, frameRate: 12, x: 300, y: 440, width: 64, height: 64, startTime: 1.5, key: "parity-test:seq:1", opacity: 1, blendMode: "normal" };

const MATTES = [
  { kind: "group", name: "Luma matte", opacity: 1, blendMode: "passThrough", children: [rectNode("Under luma", 700, 560, 120, 90, solid([255, 0, 0]))],
    matte: { node: rectNode("Luma ramp", 700, 560, 120, 90, grad(700, 0, 820, 0, [255, 255, 255], [0, 0, 0])), type: "luma", inverted: false, visible: false } },
  { kind: "group", name: "Text matte", opacity: 1, blendMode: "passThrough", children: [rectNode("Under text", 20, 680, 240, 90, solid([0, 0, 255]))],
    matte: { node: textNode("MATTE", "MATTE", 30, 750, {}, [run("MATTE", { size: 70, rgb: [255, 255, 0] })]), type: "alpha", inverted: true, visible: true } },
  { kind: "group", name: "Shape matte", opacity: 1, blendMode: "passThrough", children: [rectNode("Under shape", 600, 680, 120, 90, solid([255, 120, 0]))],
    matte: { node: ellipseNode("Shape matte dot", 660, 725, 40, 40, solid([40, 40, 40])), type: "alpha", inverted: false, visible: true } },
  { kind: "group", name: "Group matte", opacity: 1, blendMode: "passThrough", mask: [rectSub(300, 680, 200, 90)], children: [rectNode("Under group", 300, 680, 240, 90, solid([0, 160, 0]))],
    matte: { node: { kind: "group", name: "Dots", opacity: 1, blendMode: "passThrough", children: [ellipseNode("Dot 1", 340, 725, 35, 35, solid([255, 255, 255])), ellipseNode("Dot 2", 440, 725, 35, 35, solid([255, 255, 255]))] }, type: "alpha", inverted: false, visible: false } },
];

const doc = (nodes, name = "Parity") => ({ format: "creativelink/2", kind: "layers", source: "photoshop", unit: "pt", mode: "pixel", artboard: { name, width: 900, height: 800, background: null }, nodes });
const FIXTURE = doc([...ADJ, ...SHAPES, ...TEXTS, ...IMAGES, SEQ, STYLED, GLOWING, BLURRED, FILLONLY, ...MATTES]);
const fxPath = join(OUT, "parity.json");
writeFileSync(fxPath, JSON.stringify(FIXTURE));

function assetDirs() {
  const root = join(homedir(), "Documents", "CreativeLink Assets");
  return existsSync(root) ? readdirSync(root).map((d) => join(root, d)) : [];
}

// ---- inspection (runs in After Effects) ----
const INSPECT = `
  var c = null;
  for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).id === args.id) c = app.project.item(i);
  function L(n) { for (var i = 1; i <= c.numLayers; i++) if (c.layer(i).name === n) return c.layer(i); return null; }
  function fxv(layer, mn, idx) { var fx = layer.property("ADBE Effect Parade").property(mn); if (!fx) return null; return fx.property(mn + "-" + (idx < 10 ? "000" : "00") + idx).value; }
  function styles(layer) {
    var ls = layer.property("ADBE Layer Styles"), o = { on: ls.enabled, list: [] };
    for (var i = 1; i <= ls.numProperties; i++) { var g = ls.property(i); if (g.matchName !== "ADBE Blend Options Group" && g.enabled) o.list.push(g.matchName.split("/")[0]); }
    if (ls.enabled) o.fill = ls.property("ADBE Blend Options Group").property("ADBE Adv Blend Group").property("ADBE Layer Fill Opacity2").value;
    return o;
  }
  function sv(layer, name) { var k = name.split("/")[0]; return layer.property("ADBE Layer Styles").property(k + "/enabled").property(name).value; }
  function contents(layer) {
    var out = [];
    function walk(g, pre) { for (var i = 1; i <= g.numProperties; i++) { var p = g.property(i); out.push(pre + p.matchName.replace("ADBE Vector ", "")); if (p.matchName === "ADBE Vector Group") walk(p.property("ADBE Vectors Group"), pre + "  "); } }
    walk(layer.property("ADBE Root Vectors Group"), "");
    return out;
  }
  var o = { adj: {}, layers: [] };
  for (var k = 1; k <= c.numLayers; k++) { var y = c.layer(k); o.layers.push(y.name + (y.adjustmentLayer ? " [adj]" : "") + (y.enabled ? "" : " [off]") + (y.hasTrackMatte ? " <- " + y.trackMatteLayer.name + ":" + y.trackMatteType : "") + (y.parent ? " ^" + y.parent.name : "")); }
  var names = ["Brightness", "Hue", "Colorize", "Levels", "Exposure", "Vibrance", "Balance", "Photo filter", "Mixer", "Invert", "Posterize", "Threshold", "Selective"];
  for (var a = 0; a < names.length; a++) { var al = L(names[a]); if (!al) continue; var fx = al.property("ADBE Effect Parade").property(1); o.adj[names[a]] = { adjustment: al.adjustmentLayer, fx: fx ? fx.matchName : null, masks: al.property("ADBE Mask Parade").numProperties, opacity: al.property("ADBE Transform Group").property("ADBE Opacity").value, blend: aeLayerBlendName(al.blendingMode) }; }
  o.levels = [fxv(L("Levels"), "ADBE Pro Levels2", 4), fxv(L("Levels"), "ADBE Pro Levels2", 6), fxv(L("Levels"), "ADBE Pro Levels2", 12)];
  o.threshold = fxv(L("Threshold"), "ADBE Threshold2", 1);
  o.photo = [fxv(L("Photo filter"), "ADBE PhotoFilterPS", 1), fxv(L("Photo filter"), "ADBE PhotoFilterPS", 3)];
  o.colorize = [fxv(L("Colorize"), "ADBE HUE SATURATION", 7), fxv(L("Colorize"), "ADBE HUE SATURATION", 8)];
  o.selective = [fxv(L("Selective"), "ADBE SelectiveColor", 1), fxv(L("Selective"), "ADBE SelectiveColor", 9), fxv(L("Selective"), "ADBE SelectiveColor", 60)];
  o.styled = styles(L("Styled"));
  o.styledVals = { glowChoice: sv(L("Styled"), "outerGlow/AEColorChoice"), bevel: sv(L("Styled"), "bevelEmboss/bevelStyle"), stroke: sv(L("Styled"), "frameFX/style"), overlayMode: sv(L("Styled"), "solidFill/mode2"), gradType: sv(L("Styled"), "gradientFill/type"), innerGlowColor: sv(L("Styled"), "innerGlow/color"), dropSpread: sv(L("Styled"), "dropShadow/chokeMatte") };
  o.styledNote = L("Styled").comment;
  o.glowing = styles(L("Glowing"));
  o.glowSource = sv(L("Glowing"), "innerGlow/innerGlowSource");
  o.faded = styles(L("Faded fill"));
  var bb = L("Frosted background blur");
  o.frosted = bb ? { adj: bb.adjustmentLayer, parent: bb.parent ? bb.parent.name : null, below: bb.index === L("Frosted").index + 1, blur: fxv(bb, "ADBE Gaussian Blur 2", 1) } : null;
  o.hexagon = contents(L("Hexagon"));
  o.hexScale = L("Hexagon").property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property(1).property("ADBE Vector Transform Group").property("ADBE Vector Scale").value;
  o.star = contents(L("Star"));
  o.starRot = L("Star").property("ADBE Transform Group").property("ADBE Rotate Z").value;
  o.badStar = contents(L("Bad star"));
  o.boolean = contents(L("Boolean"));
  o.nested = contents(L("Nested"));
  var st = L("Stroked").property("ADBE Text Properties").property("ADBE Text Document").value;
  var c0 = st.characterRange(0, 1), c4 = st.characterRange(4, 5);
  o.stroked = { stroke0: c0.applyStroke, width0: c0.strokeWidth, over0: c0.strokeOverFill, stroke4: c4.applyStroke, kern0: c0.autoKernType, kern4: c4.kerning, kern2: String(st.characterRange(2, 3).kerning) };
  o.rtl = L("RTL").property("ADBE Text Properties").property("ADBE Text Document").value.direction;
  o.dirEnum = ParagraphDirection.DIRECTION_RIGHT_TO_LEFT;
  var gf = L("Gradient text fill");
  o.gradText = gf ? { matte: gf.hasTrackMatte ? gf.trackMatteLayer.name : null, type: gf.trackMatteType, parent: gf.parent ? gf.parent.name : null, textOn: L("Gradient text").enabled } : null;
  function img(n) { var l = L(n); if (!l) return null; var t = l.property("ADBE Transform Group"); return { scale: t.property("ADBE Scale").value, pos: t.property("ADBE Position").value, rot: t.property("ADBE Rotate Z").value, matte: l.hasTrackMatte ? l.trackMatteLayer.name : null, w: l.source.width, fx: l.property("ADBE Effect Parade").numProperties, comment: l.source.comment, item: l.source.id }; }
  o.images = { Fill: img("Fill"), Fit: img("Fit"), Crop: img("Crop"), Tile: img("Tile"), Stretch: img("Stretch"), Filtered: img("Filtered"), Linked: img("Linked") };
  var sq = L("Seq"); o.seq = sq ? { start: sq.startTime, comment: sq.source.comment, item: sq.source.id } : null;
  function matte(n) { var l = L(n); return l ? { matte: l.hasTrackMatte ? l.trackMatteLayer.name : null, type: l.trackMatteType, matteOn: l.hasTrackMatte ? l.trackMatteLayer.enabled : null } : null; }
  o.mattes = { luma: matte("Under luma"), text: matte("Under text"), group: matte("Under group"), groupMatteMatte: matte("Dots") };
  return o;`;

if (!(await isRunning("ae"))) {
  console.error('After Effects is not running. Start it with: open -g -a "Adobe After Effects 2027"');
  process.exit(1);
}
const snap = await scratch("snapshot");
const assetsBefore = new Set(assetDirs());
try {
  console.log("== build");
  const comp = await scratch("comp", { name: "CreativeLink parity test", width: 900, height: 800 });
  const t0 = Date.now();
  const b = await ae("ae-build.jsx", { input: fxPath, mode: "pixel" });
  console.log(`  built ${b.created} layers in ${((Date.now() - t0) / 1000).toFixed(1)}s; warnings: ${JSON.stringify(b.warnings)}`);
  const o = await snippet(INSPECT, { id: comp.id });
  writeFileSync(join(OUT, "inspect.json"), JSON.stringify(o, null, 1));

  console.log("== 1. adjustment layers");
  const adjNames = Object.keys(o.adj);
  check(adjNames.length === 13 && adjNames.every((n) => o.adj[n].adjustment && o.adj[n].fx), "13 adjustment layers, each with its effect", JSON.stringify(o.adj));
  const fxOf = Object.fromEntries(adjNames.map((n) => [n, o.adj[n].fx]));
  check(fxOf.Brightness === "ADBE Brightness & Contrast 2" && fxOf.Hue === "ADBE HUE SATURATION" && fxOf.Levels === "ADBE Pro Levels2" && fxOf.Selective === "ADBE SelectiveColor" && fxOf.Threshold === "ADBE Threshold2" && fxOf["Photo filter"] === "ADBE PhotoFilterPS", "effects by match name", JSON.stringify(fxOf));
  check(near(o.levels[0], 20 / 255, 1e-4) && near(o.levels[1], 1.2, 1e-4) && near(o.levels[2], 200 / 255, 1e-4), "Levels: input / 255, gamma, red channel", JSON.stringify(o.levels));
  check(near(o.threshold, 100 / 255, 1e-4), "Threshold level / 255", String(o.threshold));
  check(o.photo[0] === 22 && o.photo[1] === 60, "Photo Filter: Custom (22), density", JSON.stringify(o.photo));
  check(o.colorize[0] === 1 && o.colorize[1] === 200, "Hue/Saturation colorize", JSON.stringify(o.colorize));
  check(o.selective[0] === 2 && o.selective[1] === 10 && o.selective[2] === 15, "Selective Color: absolute, reds cyan, blacks black", JSON.stringify(o.selective));
  check(o.adj.Selective.masks === 2 && o.adj.Selective.opacity === 50 && o.adj.Selective.blend === "multiply", "mask, opacity and blend mode", JSON.stringify(o.adj.Selective));

  console.log("== 2. layer styles");
  check(["dropShadow", "innerShadow", "outerGlow", "innerGlow", "bevelEmboss", "chromeFX", "solidFill", "gradientFill", "frameFX"].every((k) => o.styled.list.includes(k)), "Styled: every style present", JSON.stringify(o.styled));
  check(near(o.styled.fill, 60, 0.01), "Styled: Fill opacity 60 %", String(o.styled.fill));
  const sv = o.styledVals;
  check(sv.glowChoice === 2 && sv.bevel === 3 && sv.stroke === 2 && sv.overlayMode === 16 && sv.gradType === 2, "style values (gradient glow, emboss, inside stroke, overlay mode, radial)", JSON.stringify(sv));
  check(near(sv.innerGlowColor[0], 1, 0.01) && near(sv.innerGlowColor[1], 0, 0.01), "second inner shadow became an Inner Glow", JSON.stringify(sv.innerGlowColor));
  check(near(sv.dropSpread, 30, 0.01), "drop shadow with spread is a style (spread 3 / size 10)", String(sv.dropSpread));
  check(/CreativeLink styles .*outerGlow.*gradientFill/.test(o.styledNote || ""), "gradient stops noted in the layer comment", o.styledNote);
  check(o.glowing.list.join() === "innerGlow,frameFX" && o.glowSource === 2, "Glowing: inner glow (centre) + stroke", JSON.stringify([o.glowing, o.glowSource]));
  check(o.faded.on && o.faded.list.length === 0 && near(o.faded.fill, 50, 0.01), "Fill opacity alone: styles on, none visible, Fill 50 %", JSON.stringify(o.faded));
  check(o.frosted && o.frosted.adj && o.frosted.parent === "Frosted" && o.frosted.below && near(o.frosted.blur, 15, 1e-6), "background blur: adjustment layer below, parented, blur x 1.5", JSON.stringify(o.frosted));

  console.log("== 3. images and sequences");
  const im = o.images;
  check(near(im.Fill.scale[0], 100, 0.01) && im.Fill.matte === "Fill crop", "fill: cover scale, crop matte", JSON.stringify(im.Fill));
  check(near(im.Fit.scale[0], 50, 0.01) && !im.Fit.matte && near(im.Fit.pos[1], 350, 0.01), "fit: contain scale, centred, no matte", JSON.stringify(im.Fit));
  check(near(im.Crop.scale[0], 120, 0.01) && near(im.Crop.scale[1], 160, 0.01) && im.Crop.matte === "Crop crop" && near(im.Crop.pos[0], 320, 0.01) && near(im.Crop.pos[1], 340, 0.01), "crop: imageTransform scale and offset", JSON.stringify(im.Crop));
  check(near(im.Tile.scale[0], 50, 0.01) && im.Tile.fx === 1 && im.Tile.matte === "Tile crop", "tile: scale, Motion Tile, crop matte", JSON.stringify(im.Tile));
  check(near(im.Stretch.scale[0], 75, 0.01) && near(im.Stretch.scale[1], 60, 0.01) && near(im.Stretch.rot, 20, 1e-6), "stretch: per-axis scale, rotation", JSON.stringify(im.Stretch));
  check(im.Filtered.fx === 4 && /parity-test:img:1/.test(im.Filtered.comment || ""), "filters: 4 effects; key noted on the footage item", JSON.stringify(im.Filtered));
  check(im.Linked.w === 400 && near(im.Linked.scale[0], 25, 0.01), "source: original file imported and scaled to the box", JSON.stringify(im.Linked));
  check(o.seq && o.seq.start === 1.5 && /parity-test:seq:1/.test(o.seq.comment || ""), "sequence: startTime and key", JSON.stringify(o.seq));

  console.log("== 4. text");
  check(o.stroked.stroke0 && o.stroked.width0 === 3 && o.stroked.over0 && !o.stroked.stroke4, "per-run stroke", JSON.stringify(o.stroked));
  check(o.stroked.kern4 === 120 && o.stroked.kern2 === "undefined", "manual kern on run 2 only (after each character)", JSON.stringify(o.stroked));
  check(o.rtl === o.dirEnum, "direction rtl", String(o.rtl));
  check(o.gradText && o.gradText.matte === "Gradient text" && o.gradText.parent === "Gradient text" && !o.gradText.textOn, "gradient fills: rectangle matted by the (hidden) text, parented to it", JSON.stringify(o.gradText));

  console.log("== 5. shapes");
  check(o.hexagon.some((s) => /Shape - Star/.test(s)) && o.hexagon.some((s) => /Filter - RC/.test(s)) && near(o.hexScale[1], 75, 0.01), "polygon: live star (squashed 160x120), Round Corners", JSON.stringify([o.hexagon, o.hexScale]));
  check(o.star.some((s) => /Shape - Star/.test(s)) && near(o.starRot, 15, 1e-6), "star: live star, rotation", JSON.stringify([o.star, o.starRot]));
  check(!o.badStar.some((s) => /Shape - Star/.test(s)), "hint that disagrees with the path falls back to the path", JSON.stringify(o.badStar));
  check(o.boolean.filter((s) => /^\s*Group$/.test(s)).length >= 3 && o.boolean.some((s) => /Shape - Rect/.test(s)) && o.boolean.some((s) => /Shape - Ellipse/.test(s)) && o.boolean.some((s) => /Filter - Merge/.test(s)), "boolean: live operands + Merge Paths", JSON.stringify(o.boolean));
  check(o.nested.filter((s) => /Filter - Merge/.test(s)).length === 2, "nested boolean: two Merge Paths", JSON.stringify(o.nested));

  console.log("== 6. mattes");
  const m = o.mattes;
  check(m.luma.matte === "Luma ramp" && m.luma.type === 5015 && m.luma.matteOn === false, "luma matte, hidden", JSON.stringify(m.luma));
  check(m.text.matte === "MATTE" && m.text.type === 5014 && m.text.matteOn === true, "inverted alpha text matte, visible", JSON.stringify(m.text));
  check(m.group.matte === "Dots" && m.groupMatteMatte && m.groupMatteMatte.matte === "Group matte mask", "group matte precomposed, itself clipped by the group mask", JSON.stringify([m.group, m.groupMatteMatte]));

  console.log("== render");
  const png = join(OUT, "parity.png");
  await scratch("render", { id: comp.id, png });
  const img = decodePng(png);
  const px = (x, y) => img.rgba(x, y);
  const pix = (label, x, y, want, tol = 40) => {
    const got = px(x, y);
    check(want.every((v, i) => Math.abs(v - got[i]) <= tol), `pixel ${label} @${x},${y}`, `${JSON.stringify(got)} want ~${JSON.stringify(want)}`);
  };
  pix("fill crop: outside the frame is empty", 15, 350, [0, 0, 0, 0], 10);
  pix("fill: centre is the green square", 70, 350, [0, 200, 0, 255]);
  pix("crop: shows the image centre", 320, 340, [0, 200, 0, 255]);
  pix("luma matte: white end shows red", 705, 605, [255, 0, 0, 255], 60);
  pix("luma matte: black end is (nearly) transparent", 818, 605, [255, 0, 0, 0], 20);
  pix("group matte: dot shows green", 340, 725, [0, 160, 0, 255], 30);
  pix("group matte: between dots is empty", 390, 690, [0, 0, 0, 0], 10);
  pix("visible shape matte: dot shows orange", 660, 725, [255, 120, 0, 255], 10);
  pix("visible shape matte: outside the dot is empty", 610, 690, [0, 0, 0, 0], 10);
  // gradient text: the glyphs show the red -> blue rectangle
  let first = null, last = null;
  for (let x = 555; x < 800; x++) for (let y = 175; y < 245; y++) if (px(x, y)[3] > 250) { if (!first) first = px(x, y); last = px(x, y); }
  check(first && last && first[0] > 150 && first[2] < 100 && last[2] > 150 && last[0] < 100, "gradient text: left glyphs red, right glyphs blue", JSON.stringify([first, last]));

  console.log("== read back");
  await scratch("selectAll", { id: comp.id });
  const r = resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", mode: "pixel", tmpDir: OUT }));
  writeFileSync(join(OUT, "read.json"), JSON.stringify(r, null, 1));
  console.log(`  reader warnings: ${JSON.stringify(r.warnings)}`);
  const all = {};
  (function walk(nodes) {
    for (const n of nodes || []) {
      all[n.name] = n;
      if (n.children) walk(n.children);
    }
  })(r.nodes);
  const adjRead = Object.values(all).filter((n) => n.kind === "adjustment");
  check(adjRead.length === 13, "13 adjustment nodes", String(adjRead.length));
  const A = Object.fromEntries(adjRead.map((n) => [n.name, n.adjustment]));
  check(A.Levels && A.Levels.inputBlack === 20 && A.Levels.gamma === 1.2 && A.Levels.red && A.Levels.red.inputWhite === 200 && !A.Levels.green, "Levels read back", JSON.stringify(A.Levels));
  check(A.Colorize && A.Colorize.colorize && A.Colorize.hue === 200, "colorize read back", JSON.stringify(A.Colorize));
  check(A.Threshold && A.Threshold.level === 100 && A["Photo filter"] && A["Photo filter"].density === 60 && JSON.stringify(A["Photo filter"].rgb) === "[0,150,255]", "threshold / photo filter read back", JSON.stringify([A.Threshold, A["Photo filter"]]));
  check(A.Selective && A.Selective.method === "absolute" && A.Selective.blacks[3] === 15 && all.Selective.mask && all.Selective.mask.length === 2 && all.Selective.mask[1].op === "subtract" && all.Selective.opacity === 0.5, "selective colour, mask, opacity read back", JSON.stringify(all.Selective && { a: A.Selective, mask: all.Selective.mask && all.Selective.mask.map((s) => s.op), op: all.Selective.opacity }));
  const S = all.Styled;
  const types = (S && S.effects || []).map((e) => e.type);
  check(["dropShadow", "innerShadow", "innerGlow", "outerGlow", "bevel", "stroke", "satin", "colorOverlay", "gradientOverlay"].every((t) => types.includes(t)), "Styled: style effects read back", JSON.stringify(types));
  const eff = Object.fromEntries((S && S.effects || []).map((e) => [e.type, e]));
  check(eff.outerGlow && eff.outerGlow.gradient && eff.outerGlow.gradient.stops.length === 2 && eff.outerGlow.technique === "precise" && eff.bevel && eff.bevel.style === "emboss" && eff.bevel.direction === "down" && eff.stroke && eff.stroke.position === "inside", "glow gradient (from the note), bevel, stroke values", JSON.stringify([eff.outerGlow, eff.bevel, eff.stroke]));
  check(eff.colorOverlay && eff.colorOverlay.blendMode === "overlay" && eff.gradientOverlay && eff.gradientOverlay.style === "radial" && eff.gradientOverlay.reverse && eff.gradientOverlay.scale === 120, "overlay blend, gradient overlay values", JSON.stringify([eff.colorOverlay, eff.gradientOverlay]));
  check(S && S.fillOpacity === 0.6, "Fill opacity read back", String(S && S.fillOpacity));
  check(all["Faded fill"] && all["Faded fill"].fillOpacity === 0.5 && !(all["Faded fill"].effects || []).length, "Fill opacity alone read back without effects", JSON.stringify(all["Faded fill"] && all["Faded fill"].effects));
  check(all.Frosted && (all.Frosted.effects || []).some((e) => e.type === "backgroundBlur" && near(e.radius, 10, 1e-6)) && !all["Frosted background blur"], "background blur read back as an effect", JSON.stringify(all.Frosted && all.Frosted.effects));
  const st = all.Stroked;
  check(st && st.runs.length >= 2 && st.runs[0].stroke && st.runs[0].stroke.width === 3 && st.runs[0].kerning === "optical" && !st.runs[st.runs.length - 1].stroke && st.runs[st.runs.length - 1].kern === 120, "text stroke / kerning / kern read back", JSON.stringify(st && st.runs.map((x) => [x.from, x.to, x.stroke, x.kerning, x.kern])));
  check(all.RTL && all.RTL.direction === "rtl", "direction read back");
  const gt = all["Gradient text"];
  check(gt && gt.kind === "text" && gt.fills && gt.fills[0].type === "gradient" && gt.fills[0].stops.length >= 2 && !all["Gradient text fill"], "gradient text read back as text with fills", JSON.stringify(gt && { kind: gt.kind, fills: gt.fills }));
  if (gt && gt.fills && gt.fills[0].stops) check(gt.fills[0].stops[0].rgb[0] > 200 && gt.fills[0].stops[gt.fills[0].stops.length - 1].rgb[2] > 200, "gradient text stops measured red -> blue", JSON.stringify(gt.fills[0].stops));
  const hx = all.Hexagon, sr = all.Star;
  check(hx && hx.hint && hx.hint.type === "polygon" && hx.hint.points === 6 && near(hx.hint.width, 160, 0.01) && near(hx.hint.height, 120, 0.01) && near(hx.hint.radius, 8, 0.01) && hx.subpaths[0].points.length === 12, "polygon hint (squashed, radius) + rounded subpath", JSON.stringify(hx && hx.hint));
  check(sr && sr.hint && sr.hint.type === "star" && near(sr.hint.innerRatio, 0.4, 1e-6) && near(sr.hint.rotation, 15, 1e-6), "star hint", JSON.stringify(sr && sr.hint));
  const bo = all.Boolean;
  check(bo && bo.boolean && bo.boolean.op === "subtract" && bo.boolean.operands.length === 2 && bo.boolean.operands[0].hint && bo.boolean.operands[0].hint.type === "rect" && bo.boolean.operands[1].hint.type === "ellipse" && bo.subpaths[1].op === "subtract", "boolean read back (operands with hints, ops in subpaths)", JSON.stringify(bo && bo.boolean && bo.boolean.operands.map((x) => x.name + ":" + (x.hint && x.hint.type))));
  const ne = all.Nested;
  check(ne && ne.boolean && ne.boolean.operands[1] && ne.boolean.operands[1].boolean && ne.boolean.operands[1].boolean.op === "intersect", "nested boolean read back", JSON.stringify(ne && ne.boolean));
  const lm = all["Luma matte"] || all["Under luma"];
  const findMatte = (name) => Object.values(all).find((n) => n.matte && (n.children || []).some((c) => c.name === name));
  const ml = findMatte("Under luma"), mt = findMatte("Under text"), mg = findMatte("Under group"), ms = findMatte("Under shape");
  check(ms && ms.matte.visible && ms.matte.node.kind === "shape" && !ms.mask, "visible shape alpha matte read back as a visible matte, not a mask", JSON.stringify(ms && { ...ms.matte, node: ms.matte.node.kind }));
  check(ml && ml.matte.type === "luma" && !ml.matte.inverted && !ml.matte.visible && ml.matte.node.kind === "shape", "luma matte read back", JSON.stringify(ml && { ...ml.matte, node: ml.matte.node.kind }));
  check(mt && mt.matte.type === "alpha" && mt.matte.inverted && mt.matte.visible && mt.matte.node.kind === "text" && !all.MATTE, "inverted visible text matte read back (matte not repeated as a layer)", JSON.stringify(mt && { ...mt.matte, node: mt.matte.node.kind }));
  check(mg && mg.matte.node && (mg.matte.node.kind === "image" || mg.matte.node.kind === "comp" || mg.matte.node.kind === "group"), "precomp matte read back", JSON.stringify(mg && { type: mg.matte.type, node: mg.matte.node.kind }));
  void lm;

  console.log("== second hop: build what Ae read, read it again");
  const comp2 = await scratch("comp", { name: "CreativeLink parity test 2", width: 900, height: 800 });
  const readPath = join(OUT, "read.json");
  await ae("ae-build.jsx", { input: readPath, mode: "pixel" });
  await scratch("selectAll", { id: comp2.id });
  const r2 = resolveGradientStrips(await ae("ae-read.jsx", { what: "layers", mode: "pixel", tmpDir: OUT }));
  writeFileSync(join(OUT, "read2.json"), JSON.stringify(r2, null, 1));
  const sig = (doc) => {
    const out = [];
    (function walk(nodes, pre) {
      for (const n of nodes || []) {
        const bits = [n.kind];
        if (n.adjustment) bits.push(n.adjustment.type, JSON.stringify(n.adjustment));
        if (n.hint) bits.push(n.hint.type + (n.hint.radius && typeof n.hint.radius === "number" ? " r" + n.hint.radius.toFixed(2) : ""));
        if (n.boolean) bits.push("bool " + n.boolean.op + " " + n.boolean.operands.length);
        if (n.matte) bits.push(`matte ${n.matte.type} ${n.matte.inverted} ${n.matte.visible} ${n.matte.node.kind}`);
        if (n.effects) bits.push(n.effects.map((e) => e.type).sort().join(","));
        if (n.fillOpacity !== undefined) bits.push("fo " + n.fillOpacity);
        if (n.direction) bits.push(n.direction);
        if (n.fills && n.kind === "text") bits.push("fills " + n.fills.length);
        if (n.runs) bits.push(n.runs.map((x) => `${x.from}-${x.to}${x.stroke ? " s" + x.stroke.width : ""}${x.kerning ? " " + x.kerning : ""}${x.kern ? " k" + x.kern : ""}`).join("|"));
        out.push(pre + n.name + ": " + bits.join(" / "));
        if (n.children) walk(n.children, pre + n.name + "/");
      }
    })(doc.nodes, "");
    return out;
  };
  const s1 = sig(r), s2 = sig(r2);
  const diffs = s1.filter((x, i) => x !== s2[i]);
  check(s1.length === s2.length && !diffs.length, "Ae -> read -> build -> read keeps adjustments, styles, hints, booleans, mattes, text", JSON.stringify(diffs.slice(0, 6).map((d) => [d, s2[s1.indexOf(d)]])));

  console.log("== reader arguments by target");
  await scratch("selectAll", { id: comp.id });
  const ra = await ae("ae-read.jsx", { what: "layers", mode: "pixel", target: "ai", tmpDir: OUT });
  const allA = {};
  (function walk(nodes) { for (const n of nodes || []) { allA[n.name] = n; if (n.children) walk(n.children); } })(ra.nodes);
  check(!Object.values(allA).some((n) => n.kind === "adjustment") && (ra.warnings || []).some((w) => /Adjustment layers/.test(w)), "target ai: adjustment layers skipped with a warning");
  check(allA.Styled && allA.Styled.kind === "image", "target ai: layer styles rendered", allA.Styled && allA.Styled.kind);
  check(allA.Boolean && allA.Boolean.boolean && allA.Hexagon.hint, "target ai: live booleans and hints kept");
  // Illustrator builds plain alpha mattes (shapes, text, groups) as clip groups; luma, inverted or image mattes are rendered
  const plainAlpha = (m) => m.type === "alpha" && !m.inverted;
  const aiMattes = Object.values(allA).filter((n) => n.matte);
  check(aiMattes.length > 0 && aiMattes.every((n) => plainAlpha(n.matte)), "target ai: only plain alpha mattes sent (the rest rendered)", JSON.stringify(aiMattes.map((n) => [n.name, n.matte.type, n.matte.inverted])));
  const rf = await ae("ae-read.jsx", { what: "layers", mode: "pixel", target: "figma", tmpDir: OUT });
  const allF = {};
  (function walk(nodes) { for (const n of nodes || []) { allF[n.name] = n; if (n.children) walk(n.children); } })(rf.nodes);
  check(Object.values(allF).some((n) => n.matte) && !allF.Boolean.boolean === false && allF.Styled.kind === "image", "target figma: mattes and booleans kept, styles rendered");

  console.log("== re-send keyed image and sequence");
  const items0 = (await scratch("snapshot")).ids.length;
  const resend = doc([
    { ...image("Filtered again", 20, 440, 100, 50, { key: "parity-test:img:1" }), file: IMG2 },
    { ...SEQ, name: "Seq again" },
  ]);
  const p2 = join(OUT, "resend.json");
  writeFileSync(p2, JSON.stringify(resend));
  const b2 = await ae("ae-build.jsx", { input: p2, mode: "pixel" });
  const o2 = await snippet(`
    var c = null; for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).id === args.id) c = app.project.item(i);
    var seqLayers = 0, imgLayers = [], srcName = null;
    for (var k = 1; k <= c.numLayers; k++) { var l = c.layer(k); if (l.source && l.source.id === args.seq) seqLayers++; if (l.source && l.source.id === args.img) imgLayers.push(l.name); }
    var item = null; for (var j = 1; j <= app.project.numItems; j++) if (app.project.item(j).id === args.img) item = app.project.item(j);
    return { seqLayers: seqLayers, imgLayers: imgLayers, file: item ? item.mainSource.file.name : null };`, { id: comp.id, seq: o.seq.item, img: o.images.Filtered.item });
  const items1 = (await scratch("snapshot")).ids.length;
  check(items1 === items0, "no new project items for the same keys", `${items0} -> ${items1}; ${JSON.stringify(b2)}`);
  check(o2.seqLayers === 1, "sequence already in the comp: no second layer", JSON.stringify(o2));
  check(o2.imgLayers.length === 2 && o2.file === "quad-v2.png", "image footage reloaded from the new file (both layers use it)", JSON.stringify(o2));
} finally {
  if (!KEEP) {
    const r = await scratch("cleanup", { keep: snap.ids });
    for (const d of assetDirs()) if (!assetsBefore.has(d)) rmSync(d, { recursive: true, force: true });
    console.log(`\ncleanup: removed ${r.removed} project item(s); output in ${OUT}`);
  } else console.log(`\nkept the test comp; output in ${OUT}`);
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exitCode = failed ? 1 : 0;
