#!/usr/bin/env node
// Cross-app live test for the parity features, through the real transfer engine (src/transfer.mjs):
//   ps     Photoshop fixture -> After Effects -> Photoshop (adjustment layers, layer styles, live shapes,
//          text stroke/kerning/gradient fill, clipping matte)
//   ai     Illustrator fixture -> After Effects -> Illustrator (text clip matte, gradient text, intersect,
//          text stroke/kerning)
//   figma  a Figma scene (dev/figma-mock.mjs runs figma/code.js) -> After Effects, Photoshop and Illustrator
//          (components + overrides, image fill modes, polygon/star, live boolean, luminance mask, text stroke)
// Needs the Adobe apps it uses running. Creates its own documents, comps and project items and removes them
// (documents are closed without saving). usage: node dev/parity-cross.mjs [ps] [ai] [figma] [--keep]
import { writeFileSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runScript, makeWorkDir } from "../src/host.mjs";
import { transfer } from "../src/transfer.mjs";
import { resolveGradientStrips } from "../src/gradients.mjs";
import { loadPlugin } from "./figma-mock.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const OUT = mkdtempSync(join(tmpdir(), "creativelink-cross-"));
const KEEP = process.argv.includes("--keep");
const want = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const only = (k) => !want.length || want.includes(k);
let failed = 0;
const check = (cond, msg, extra = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}${!cond && extra ? "  " + extra : ""}`);
  if (!cond) failed++;
};
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol;
const run = (app, script, args = {}) => runScript(app, script, args, makeWorkDir());
let snip = 0;
function snippet(app, body, args = {}) {
  const f = join(OUT, `snippet-${++snip}.jsx`);
  writeFileSync(f, `function main(args) {\n${body}\n}\n`);
  return run(app, f, args);
}
const osa = (lines) => {
  try {
    return execFileSync("osascript", lines.flatMap((l) => ["-e", l]), { encoding: "utf8", timeout: 60_000 }).trim();
  } catch (e) {
    return "";
  }
};
const show = (v) => JSON.stringify(v);

// ---- tiny PNG writer ----------------------------------------------------------------------------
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
function pngBytes(w, h, px) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 4 + 1) + 1 + x * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---- creativelink/2 fixture helpers ------------------------------------------------------------------
const K = 0.5522847498;
const pt = (x, y) => [x, y, x, y, x, y];
const solid = (rgb, opacity = 1) => ({ type: "solid", rgb, opacity, blendMode: "normal" });
const grad = (x0, y0, x1, y1, a, b) => ({ type: "gradient", gradient: "linear", start: [x0, y0], end: [x1, y1], stops: [{ at: 0, mid: 0.5, rgb: a, opacity: 1 }, { at: 1, mid: 0.5, rgb: b, opacity: 1 }], opacity: 1, blendMode: "normal" });
const rectSub = (x, y, w, h, op = "add") => ({ closed: true, op, points: [pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)] });
const ellipseSub = (cx, cy, rx, ry, op = "add") => ({
  closed: true,
  op,
  points: [
    [cx + rx, cy, cx + rx, cy - K * ry, cx + rx, cy + K * ry],
    [cx, cy + ry, cx + K * rx, cy + ry, cx - K * rx, cy + ry],
    [cx - rx, cy, cx - rx, cy + K * ry, cx - rx, cy - K * ry],
    [cx, cy - ry, cx - K * rx, cy - ry, cx + K * rx, cy - ry],
  ],
});
const rectNode = (name, x, y, w, h, fill, extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [rectSub(x, y, w, h)], hint: { type: "rect", x, y, width: w, height: h, radius: [0, 0, 0, 0], rotation: 0 }, fills: fill ? [fill] : [], strokes: [], ...extra });
const ellipseNode = (name, cx, cy, rx, ry, fill) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [ellipseSub(cx, cy, rx, ry)], hint: { type: "ellipse", x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry, rotation: 0 }, fills: fill ? [fill] : [], strokes: [] });
const textRun = (text, extra = {}) => ({ from: 0, to: text.length, font: "ArialMT", family: "Arial", style: "Regular", size: 40, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const textNode = (name, text, x, y, extra = {}, runs) => ({ kind: "text", name, text, opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x, y }, runs: runs || [textRun(text)], ...extra });
const doc = (source, nodes, w = 800, h = 600) => ({ format: "creativelink/2", kind: "layers", source, unit: "pt", mode: "pixel", artboard: { name: "Cross", width: w, height: h, background: null }, nodes });

function find(nodes, name) {
  for (const n of nodes || []) {
    if (!n) continue;
    if (n.name === name) return n;
    const k = find(n.children, name) || (n.matte && find([n.matte.node], name));
    if (k) return k;
  }
  return null;
}
const effectTypes = (n) => ((n && n.effects) || []).map((e) => e.type).sort();
const firstText = (nodes) => {
  for (const n of nodes || []) {
    if (n.kind === "text") return n;
    const k = firstText(n.children) || (n.matte && firstText([n.matte.node]));
    if (k) return k;
  }
  return null;
};

// ---- per-app helpers ----------------------------------------------------------------------------
const PS_ID = "com.adobe.Photoshop";
const AI_ID = "com.adobe.illustrator";
const psDocs = [];
const aiDocs = [];
async function psNewDoc(name, w = 800, h = 600) {
  const r = await snippet("ps", `var d = app.documents.add(${w}, ${h}, 72, "${name}", NewDocumentMode.RGB, DocumentFill.TRANSPARENT); return { name: d.name };`);
  psDocs.push(r.name);
  return r.name;
}
async function psSelectAll() {
  await snippet("ps", `var d = new ActionDescriptor(); var r = new ActionReference(); r.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt")); d.putReference(charIDToTypeID("null"), r); executeAction(stringIDToTypeID("selectAllLayers"), d, DialogModes.NO); return { ok: 1 };`);
}
async function aiNewDoc(w = 800, h = 600) {
  const r = await snippet("ai", `app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS; var d = app.documents.add(DocumentColorSpace.RGB, ${w}, ${h}); return { name: d.name };`);
  aiDocs.push(r.name);
  return r.name;
}
async function aiSelectAll() {
  await snippet("ai", `app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS; var d = app.activeDocument; d.selection = null; for (var i = 0; i < d.layers.length; i++) { d.layers[i].hasSelectedArtwork = true; } return { n: d.selection.length };`);
}
const aeScratch = (action, args = {}) => run("ae", join(HERE, "ae-scratch.jsx"), { action, ...args });
async function aeNewComp(name, w = 800, h = 600) {
  return aeScratch("comp", { name, width: w, height: h });
}
async function readBack(app, target, extra = {}) {
  const d = await run(app, `${app}-read.jsx`, { what: "layers", raster: false, rasterScale: 1, mode: "pixel", textOnPath: true, target, ...extra });
  const warnings = [];
  resolveGradientStrips(d, warnings);
  return d;
}
async function cleanup(aeKeep) {
  if (KEEP) return console.log(`kept documents; dumps in ${OUT}`);
  for (const name of psDocs.splice(0)) await snippet("ps", `for (var i = app.documents.length - 1; i >= 0; i--) if (app.documents[i].name == "${name}") app.documents[i].close(SaveOptions.DONOTSAVECHANGES); return { ok: 1 };`).catch(() => {});
  for (const name of aiDocs.splice(0)) osa(["with timeout of 5 seconds", `tell application id "${AI_ID}" to close (every document whose name is "${name}") saving no`, "end timeout"]);
  if (aeKeep) await aeScratch("cleanup", { keep: aeKeep }).catch(() => {});
  console.log(`dumps in ${OUT}`);
}

// =================================================================================================
// Photoshop -> After Effects -> Photoshop
// =================================================================================================
const PS_FIXTURE = doc("photoshop", [
  rectNode("Live rect", 40, 40, 160, 100, solid([240, 160, 0])),
  ellipseNode("Live ellipse", 300, 90, 60, 50, solid([0, 140, 220])),
  rectNode("Styled", 420, 40, 160, 100, solid([90, 140, 220]), {
    effects: [
      { type: "dropShadow", rgb: [0, 0, 0], opacity: 0.6, blendMode: "multiply", x: 4, y: 6, blur: 10, spread: 0, noise: 0 },
      { type: "outerGlow", rgb: [255, 255, 190], opacity: 0.8, blendMode: "screen", size: 12, spread: 10, range: 50, noise: 0, jitter: 0, technique: "softer" },
      { type: "bevel", style: "innerBevel", technique: "smooth", depth: 100, direction: "up", size: 6, soften: 0, angle: 120, altitude: 30, highlight: { rgb: [255, 255, 255], opacity: 0.75, blendMode: "screen" }, shadow: { rgb: [0, 0, 0], opacity: 0.75, blendMode: "multiply" } },
      { type: "stroke", rgb: [0, 90, 0], opacity: 1, blendMode: "normal", size: 3, position: "outside" },
      { type: "colorOverlay", rgb: [255, 128, 0], opacity: 0.25, blendMode: "normal" },
    ],
  }),
  textNode("Stroked text", "Stroked", 40, 240, {}, [textRun("Stroked", { stroke: { rgb: [255, 0, 0], opacity: 1, width: 2, overFill: false }, kerning: "optical" })]),
  textNode("Gradient text", "Gradient", 340, 240, { fills: [grad(340, 0, 520, 0, [255, 0, 0], [0, 0, 255])] }, [textRun("Gradient", { rgb: [255, 0, 0] })]),
  { kind: "group", name: "Clipped", opacity: 1, blendMode: "passThrough", children: [rectNode("Clipped art", 40, 300, 200, 120, solid([0, 160, 0]))],
    matte: { node: ellipseNode("Clip base", 140, 360, 90, 50, solid([60, 60, 60])), type: "alpha", inverted: false, visible: true } },
  { kind: "adjustment", name: "Levels", opacity: 1, blendMode: "normal", adjustment: { type: "levels", inputBlack: 20, inputWhite: 230, gamma: 1.2, outputBlack: 10, outputWhite: 245 } },
  { kind: "adjustment", name: "Hue", opacity: 0.8, blendMode: "normal", adjustment: { type: "hueSaturation", hue: 30, saturation: -40, lightness: 10, colorize: false } },
]);

function checkPsFeatures(label, d) {
  const n = d.nodes;
  const levels = find(n, "Levels"), hue = find(n, "Hue");
  check(levels && levels.kind === "adjustment" && levels.adjustment.type === "levels" && near(levels.adjustment.gamma, 1.2, 0.02), `${label}: Levels adjustment`, show(levels && levels.adjustment));
  check(hue && hue.kind === "adjustment" && hue.adjustment.type === "hueSaturation" && near(hue.adjustment.hue, 30, 0.5) && near(hue.opacity, 0.8, 0.01), `${label}: Hue/Saturation adjustment`, show(hue && { a: hue.adjustment, o: hue.opacity }));
  const styled = find(n, "Styled");
  const want = ["bevel", "colorOverlay", "dropShadow", "outerGlow", "stroke"];
  check(styled && want.every((t) => effectTypes(styled).includes(t)), `${label}: layer styles kept (${want.join(", ")})`, show(effectTypes(styled)));
  const glow = styled && (styled.effects || []).find((e) => e.type === "outerGlow");
  check(glow && near(glow.size, 12, 0.6) && near(glow.opacity, 0.8, 0.02), `${label}: outer glow values`, show(glow));
  const rect = find(n, "Live rect"), ell = find(n, "Live ellipse");
  check(rect && rect.hint && rect.hint.type === "rect" && near(rect.hint.width, 160, 0.6), `${label}: live rectangle`, show(rect && rect.hint));
  check(ell && ell.hint && ell.hint.type === "ellipse" && near(ell.hint.width, 120, 0.6), `${label}: live ellipse`, show(ell && ell.hint));
  const st = find(n, "Stroked text");
  const r0 = st && st.runs && st.runs[0];
  check(r0 && r0.stroke && near(r0.stroke.width, 2, 0.3) && show(r0.stroke.rgb) === show([255, 0, 0]), `${label}: text stroke`, show(r0 && r0.stroke));
  check(r0 && r0.kerning === "optical", `${label}: optical kerning`, show(r0 && r0.kerning));
  const gt = find(n, "Gradient text");
  check(gt && gt.kind === "text" && gt.fills && gt.fills[0] && gt.fills[0].type === "gradient", `${label}: gradient text fill`, show(gt && { kind: gt.kind, fills: gt.fills }));
  // Photoshop's reader names a clipping stack's group after its base layer, inside the "Clipped" layer group
  const outer = find(n, "Clipped");
  const clip = outer && (outer.matte ? outer : (outer.children || []).find((k) => k.matte));
  check(clip && clip.matte.type === "alpha" && clip.matte.visible === true && find([clip.matte.node], "Clip base") && find(clip.children, "Clipped art"), `${label}: clipping matte (alpha, visible)`, show(outer && { matte: clip && clip.matte && { type: clip.matte.type, visible: clip.matte.visible, node: clip.matte.node && clip.matte.node.name }, children: (outer.children || []).map((k) => k.name) }));
}

async function testPs() {
  console.log("== Photoshop -> After Effects -> Photoshop");
  const aeKeep = (await aeScratch("snapshot")).ids;
  try {
    const fx = join(OUT, "ps-fixture.json");
    writeFileSync(fx, JSON.stringify(PS_FIXTURE));
    await psNewDoc("creativelink-cross-ps");
    const built = await run("ps", "ps-build.jsx", { input: fx, mode: "pixel" });
    check(built.created >= 8, `Photoshop built the fixture (${built.created})`, show(built.warnings));
    await psSelectAll();
    const original = await readBack("ps", "ae");
    writeFileSync(join(OUT, "1-ps.json"), JSON.stringify(original, null, 1));
    checkPsFeatures("Ps read (for Ae)", original);

    await aeNewComp("creativelink-cross-ps", 800, 600);
    const t1 = await transfer({ from: "ps", to: "ae", groupMode: "split" });
    console.log(`   ${t1.summary}`);
    for (const w of t1.warnings) console.log(`     warning: ${w}`);
    const inAe = await readBack("ae", "ps");
    writeFileSync(join(OUT, "2-ae.json"), JSON.stringify(inAe, null, 1));
    checkPsFeatures("Ae read (for Ps)", inAe);

    await psNewDoc("creativelink-cross-ps-back");
    const t2 = await transfer({ from: "ae", to: "ps" });
    console.log(`   ${t2.summary}`);
    for (const w of t2.warnings) console.log(`     warning: ${w}`);
    await psSelectAll();
    const back = await readBack("ps", "ae");
    writeFileSync(join(OUT, "3-ps.json"), JSON.stringify(back, null, 1));
    checkPsFeatures("Ps read after the round trip", back);
  } finally {
    await cleanup(aeKeep);
  }
}

// =================================================================================================
// Illustrator -> After Effects -> Illustrator
// =================================================================================================
const AI_FIXTURE = doc("illustrator", [
  { kind: "group", name: "Text clip", opacity: 1, blendMode: "normal", children: [rectNode("Behind text", 40, 40, 300, 110, solid([0, 90, 220]))],
    matte: { node: textNode("CLIP", "CLIP", 50, 130, {}, [textRun("CLIP", { size: 96, rgb: [0, 0, 0] })]), type: "alpha", inverted: false, visible: false } },
  textNode("Gradient title", "Gradient", 400, 120, { fills: [grad(400, 0, 640, 0, [255, 0, 0], [0, 0, 255])] }, [textRun("Gradient", { size: 60, rgb: [255, 0, 0] })]),
  { kind: "shape", name: "Lens", opacity: 1, blendMode: "normal", subpaths: [ellipseSub(140, 300, 80, 80), ellipseSub(220, 300, 80, 80, "intersect")], fills: [solid([220, 30, 30])], strokes: [] },
  textNode("Outlined", "Outlined", 400, 320, {}, [textRun("Outlined", { size: 50, stroke: { rgb: [0, 120, 0], opacity: 1, width: 1.5, overFill: true }, kerning: "optical" })]),
]);

function checkAiFeatures(label, d) {
  const n = d.nodes;
  const clip = find(n, "Text clip");
  const mnode = clip && clip.matte && clip.matte.node;
  check(mnode && (mnode.kind === "text" || firstText([mnode])) && clip.matte.type === "alpha", `${label}: text clip as a matte`, show(clip && { matte: clip.matte && { type: clip.matte.type, kind: mnode && mnode.kind }, mask: !!clip.mask }));
  const gt = find(n, "Gradient title");
  check(gt && gt.kind === "text" && gt.fills && gt.fills[0] && gt.fills[0].type === "gradient", `${label}: gradient text fill`, show(gt && { kind: gt.kind, fills: gt.fills }));
  const lens = find(n, "Lens");
  let b = null;
  if (lens && lens.subpaths) {
    const xs = [], ys = [];
    for (const sp of lens.subpaths) for (const p of sp.points) xs.push(p[0]), ys.push(p[1]);
    b = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  // the intersection of the two circles spans x 140..220, y ~ 230.7..369.3
  const okLens = lens && ((b && near(b[0], 140, 2) && near(b[2], 220, 2)) || (lens.subpaths || []).some((s) => s.op === "intersect") || lens.boolean);
  check(okLens, `${label}: intersect shape`, show({ bounds: b, ops: lens && (lens.subpaths || []).map((s) => s.op) }));
  const out = find(n, "Outlined");
  const r0 = out && out.runs && out.runs[0];
  check(r0 && r0.stroke && near(r0.stroke.width, 1.5, 0.3), `${label}: text stroke`, show(r0 && r0.stroke));
  check(r0 && r0.kerning === "optical", `${label}: optical kerning`, show(r0 && r0.kerning));
}

async function testAi() {
  console.log("== Illustrator -> After Effects -> Illustrator");
  const aeKeep = (await aeScratch("snapshot")).ids;
  try {
    const fx = join(OUT, "ai-fixture.json");
    writeFileSync(fx, JSON.stringify(AI_FIXTURE));
    await aiNewDoc();
    const built = await run("ai", "ai-build.jsx", { input: fx, mode: "pixel" });
    check(built.created >= 4, `Illustrator built the fixture (${built.created})`, show(built.warnings));
    await aiSelectAll();
    const original = await readBack("ai", "ae");
    writeFileSync(join(OUT, "1-ai.json"), JSON.stringify(original, null, 1));
    checkAiFeatures("Ai read (for Ae)", original);

    await aeNewComp("creativelink-cross-ai", 800, 600);
    const t1 = await transfer({ from: "ai", to: "ae", groupMode: "split" });
    console.log(`   ${t1.summary}`);
    for (const w of t1.warnings) console.log(`     warning: ${w}`);
    const inAe = await readBack("ae", "ai");
    writeFileSync(join(OUT, "2-ae.json"), JSON.stringify(inAe, null, 1));
    checkAiFeatures("Ae read (for Ai)", inAe);

    await aiNewDoc();
    const t2 = await transfer({ from: "ae", to: "ai" });
    console.log(`   ${t2.summary}`);
    for (const w of t2.warnings) console.log(`     warning: ${w}`);
    await aiSelectAll();
    const back = await readBack("ai", "ae");
    writeFileSync(join(OUT, "3-ai.json"), JSON.stringify(back, null, 1));
    checkAiFeatures("Ai read after the round trip", back);
  } finally {
    await cleanup(aeKeep);
  }
}

// =================================================================================================
// Figma (mock) -> After Effects, Photoshop, Illustrator
// =================================================================================================
const fsolid = (r, g, b, opacity = 1) => ({ type: "SOLID", visible: true, opacity, blendMode: "NORMAL", color: { r, g, b } });
const PHOTO = pngBytes(200, 100, (x, y) => (x < 100 ? [230, 30, 30, 255] : [30, 60, 230, 255]));

async function figmaScene() {
  const env = loadPlugin(join(ROOT, "figma", "code.js"), { fileName: "Cross.fig" });
  const { figma, page } = env.mock;
  await figma.loadFontAsync({ family: "Inter", style: "Regular" });
  const card = figma.createFrame();
  card.name = "Card";
  card.resize(800, 600);
  card.fills = [];
  const add = (n, name) => {
    card.appendChild(n);
    n.name = name;
    return n;
  };
  // a component (off the card) and two instances with different labels
  const comp = figma.createComponent();
  comp.name = "Button";
  comp.resize(160, 50);
  comp.x = -600;
  comp.fills = [fsolid(0.1, 0.4, 0.9)];
  const label = figma.createText();
  comp.appendChild(label);
  label.fontName = { family: "Inter", style: "Regular" };
  label.characters = "Label";
  label.fontSize = 20;
  label.name = "Label";
  label.x = 20;
  label.y = 12;
  const i1 = comp.createInstance();
  card.appendChild(i1);
  i1.name = "Buy";
  i1.x = 40;
  i1.y = 40;
  i1.children[0].characters = "Buy now";
  const i2 = comp.createInstance();
  card.appendChild(i2);
  i2.name = "Later";
  i2.x = 240;
  i2.y = 40;
  i2.children[0].characters = "Later";
  // star, polygon with rounded corners
  const star = add(figma.createStar(), "Star");
  star.resize(120, 120);
  star.x = 460;
  star.y = 20;
  star.pointCount = 5;
  star.innerRadius = 0.4;
  star.fills = [fsolid(0.8, 0.2, 0.5)];
  const hex = add(figma.createPolygon(), "Hexagon");
  hex.resize(120, 100);
  hex.x = 620;
  hex.y = 30;
  hex.pointCount = 6;
  hex.cornerRadius = 8;
  hex.fills = [fsolid(0.95, 0.6, 0)];
  // live boolean: rectangle minus ellipse
  const base = figma.createRectangle();
  base.resize(140, 100);
  base.x = 40;
  base.y = 180;
  base.name = "Base";
  const hole = figma.createEllipse();
  hole.resize(60, 60);
  hole.x = 120;
  hole.y = 200;
  hole.name = "Hole";
  card.appendChild(base);
  card.appendChild(hole);
  const bool = figma.subtract([base, hole], card);
  bool.name = "Cutout";
  bool.fills = [fsolid(0.2, 0.7, 0.3)];
  // image fill, FILL mode, real pixels
  const photo = add(figma.createRectangle(), "Photo");
  photo.resize(160, 120);
  photo.x = 240;
  photo.y = 170;
  const img = figma.createImage(new Uint8Array(PHOTO));
  photo.fills = [{ type: "IMAGE", visible: true, opacity: 1, blendMode: "NORMAL", imageHash: img.hash, scaleMode: "FILL" }];
  // luminance mask
  const lmask = add(figma.createRectangle(), "Ramp");
  lmask.resize(160, 100);
  lmask.x = 460;
  lmask.y = 180;
  lmask.fills = [{ type: "GRADIENT_LINEAR", visible: true, opacity: 1, blendMode: "NORMAL", gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: [{ position: 0, color: { r: 1, g: 1, b: 1, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 0, a: 1 } }] }];
  lmask.isMask = true;
  lmask.maskType = "LUMINANCE";
  const under = add(figma.createRectangle(), "Under");
  under.resize(160, 100);
  under.x = 460;
  under.y = 180;
  under.fills = [fsolid(1, 0, 0)];
  const lgroup = figma.group([lmask, under], card);
  lgroup.name = "Luma masked";
  // text with a stroke
  const t = add(figma.createText(), "Outlined");
  t.fontName = { family: "Inter", style: "Regular" };
  t.characters = "Outlined";
  t.fontSize = 48;
  t.fills = [fsolid(1, 1, 1)];
  t.strokes = [fsolid(0, 0, 0)];
  t.strokeWeight = 2;
  t.strokeAlign = "CENTER";
  t.x = 40;
  t.y = 360;
  page.selection = [card];
  // the mock's exportAsync returns a PNG header without pixels; give the Adobe apps real pixels of that size
  const proto = (() => {
    let p = Object.getPrototypeOf(photo);
    while (p && !Object.prototype.hasOwnProperty.call(p, "exportAsync")) p = Object.getPrototypeOf(p);
    return p;
  })();
  const original = proto.exportAsync;
  proto.exportAsync = async function (settings) {
    const b = await original.call(this, settings);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const w = dv.getUint32(16), h = dv.getUint32(20);
    return new Uint8Array(pngBytes(w, h, (x) => (x < w / 2 ? [230, 30, 30, 255] : [30, 60, 230, 255])));
  };
  return env;
}

function fakeFigma(plugin) {
  return {
    request: async (op, payload) => {
      if (op !== "read") throw new Error(`fake figma: ${op}`);
      return JSON.parse(JSON.stringify(await plugin.readDocument(payload.args)));
    },
  };
}

async function testFigma() {
  console.log("== Figma (mock) -> After Effects, Photoshop, Illustrator");
  const env = await figmaScene();
  const figmaDep = fakeFigma(env.plugin);
  const aeKeep = (await aeScratch("snapshot")).ids;
  try {
    // After Effects, components as precomps
    await aeNewComp("creativelink-cross-figma", 800, 600);
    const t1 = await transfer({ from: "figma", to: "ae", comps: true, groupMode: "split" }, { figma: figmaDep });
    console.log(`   ${t1.summary}`);
    for (const w of t1.warnings) console.log(`     warning: ${w}`);
    const info = await snippet(
      "ae",
      `var c = app.project.activeItem; var out = { layers: [], sources: {} };
       for (var i = 1; i <= c.numLayers; i++) { var L = c.layer(i); var o = { name: L.name, type: L.matchName };
         if (L.source && L.source.typeName === "Composition") { o.source = L.source.id; o.sourceComment = L.source.comment; }
         try { var ov = L.property("ADBE Layer Overrides"); if (ov) { o.overrides = []; for (var k = 1; k <= ov.numProperties; k++) { var p = ov.property(k); var v = null; try { v = p.value && p.value.text !== undefined ? p.value.text : p.value; } catch (e) {} o.overrides.push({ name: p.name, value: v }); } } } catch (e) {}
         try { if (L.hasTrackMatte) { var tm = L.trackMatteType; o.matte = "ALPHA_INVERTED"; if (tm === TrackMatteType.ALPHA) o.matte = "ALPHA"; if (tm === TrackMatteType.LUMA) o.matte = "LUMA"; if (tm === TrackMatteType.LUMA_INVERTED) o.matte = "LUMA_INVERTED"; } } catch (e) {}
         try { var root = L.property("ADBE Root Vectors Group"); if (root) { var mn = []; (function walk(g) { for (var j = 1; j <= g.numProperties; j++) { var q = g.property(j); mn.push(q.matchName); if (q.numProperties) walk(q); } })(root); o.contents = mn.join(","); } } catch (e) {}
         out.layers.push(o); }
       return out;`,
    );
    writeFileSync(join(OUT, "figma-ae.json"), JSON.stringify(info, null, 1));
    const byName = (nm) => info.layers.find((l) => l.name === nm);
    const buy = byName("Buy"), later = byName("Later");
    check(buy && later && buy.source && buy.source === later.source, "Ae: both instances share one component precomp", show({ buy, later }));
    const txt = (l) => (l && l.overrides ? l.overrides.map((o) => String(o.value)).join("|") : "");
    check(/Buy now/.test(txt(buy)) && /Later/.test(txt(later)), "Ae: instance text overrides via Essential Properties", show({ buy: buy && buy.overrides, later: later && later.overrides }));
    const star = byName("Star"), hex = byName("Hexagon"), cut = byName("Cutout");
    check(star && /ADBE Vector Shape - Star/.test(star.contents || ""), "Ae: live star", show(star));
    check(hex && /ADBE Vector Shape - Star/.test(hex.contents || "") && /ADBE Vector Filter - RC/.test(hex.contents || ""), "Ae: live polygon with Round Corners", show(hex));
    check(cut && /ADBE Vector Filter - Merge/.test(cut.contents || ""), "Ae: live boolean (Merge Paths)", show(cut));
    check(info.layers.some((l) => l.matte && /LUMA/.test(l.matte)), "Ae: luminance mask as a luma track matte", show(info.layers.map((l) => [l.name, l.matte])));
    const back = await readBack("ae", "figma");
    writeFileSync(join(OUT, "figma-ae-read.json"), JSON.stringify(back, null, 1));
    const out = find(back.nodes, "Outlined");
    check(out && out.runs && out.runs[0].stroke && near(out.runs[0].stroke.width, 2, 0.3), "Ae: text stroke", show(out && out.runs && out.runs[0].stroke));
    const photo = find(back.nodes, "Photo");
    check(photo && (photo.kind === "image" || (photo.children || []).some((k) => k.kind === "image")), "Ae: image fill placed", show(photo && { kind: photo.kind, fit: photo.fit }));

    // Photoshop
    await psNewDoc("creativelink-cross-figma");
    const t2 = await transfer({ from: "figma", to: "ps" }, { figma: figmaDep });
    console.log(`   ${t2.summary}`);
    for (const w of t2.warnings) console.log(`     warning: ${w}`);
    check(t2.created > 0, `Ps: built ${t2.created} layer(s)`);
    await psSelectAll();
    const ps = await readBack("ps", "figma");
    writeFileSync(join(OUT, "figma-ps-read.json"), JSON.stringify(ps, null, 1));
    const pout = find(ps.nodes, "Outlined");
    check(pout && pout.runs && pout.runs[0].stroke, "Ps: text stroke (as a Stroke style)", show(pout && pout.runs && pout.runs[0]));
    check(find(ps.nodes, "Buy") && find(ps.nodes, "Later"), "Ps: both instances built");

    // Illustrator
    await aiNewDoc();
    const t3 = await transfer({ from: "figma", to: "ai" }, { figma: figmaDep });
    console.log(`   ${t3.summary}`);
    for (const w of t3.warnings) console.log(`     warning: ${w}`);
    check(t3.created > 0, `Ai: built ${t3.created} item(s)`);
    await aiSelectAll();
    const ai = await readBack("ai", "figma");
    writeFileSync(join(OUT, "figma-ai-read.json"), JSON.stringify(ai, null, 1));
    const aout = find(ai.nodes, "Outlined");
    check(aout && aout.runs && aout.runs[0].stroke && near(aout.runs[0].stroke.width, 2, 0.3), "Ai: text stroke", show(aout && aout.runs && aout.runs[0].stroke));
    const acut = find(ai.nodes, "Cutout");
    check(acut && (acut.boolean || (acut.subpaths || []).length >= 2), "Ai: boolean kept (live or as subpaths)", show(acut && { boolean: !!acut.boolean, n: (acut.subpaths || []).length }));
  } finally {
    await cleanup(aeKeep);
  }
}

async function dryFigma() {
  // Figma side only (no Adobe app): what the plugin sends to each target
  const env = await figmaScene();
  for (const target of ["ae", "ps", "ai"]) {
    const d = JSON.parse(JSON.stringify(await env.plugin.readDocument({ target, comps: target === "ae", mode: "pixel", rasterScale: 1 })));
    writeFileSync(join(OUT, `figma-${target}.json`), JSON.stringify(d, null, 1));
    const line = (n) => `${n.name}:${n.kind}${n.component ? "[component]" : ""}${n.hint ? "[" + n.hint.type + "]" : ""}${n.boolean ? "[boolean]" : ""}${n.matte ? "[matte " + n.matte.type + "]" : ""}${n.fit ? "[fit " + n.fit.mode + "]" : ""}`;
    console.log(`  ${target}: ${d.nodes.map(line).join("  ")}`);
    if (d.warnings && d.warnings.length) console.log(`     warnings: ${d.warnings.join(" | ")}`);
  }
}

try {
  if (process.argv.includes("--dry-figma")) {
    await dryFigma();
    process.exit(0);
  }
  if (only("ps")) await testPs();
  if (only("ai")) await testAi();
  if (only("figma")) await testFigma();
} catch (e) {
  console.log(`  FAIL ${e.code || ""} ${e.message}`);
  failed++;
}
console.log(failed ? `${failed} check(s) failed` : "all cross-app checks passed");
process.exitCode = failed ? 1 : 0;
