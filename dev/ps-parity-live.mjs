#!/usr/bin/env node
// Live test for Photoshop's parity features: live rectangles/ellipses, shape operations, layer styles,
// adjustment layers, mattes and masks (clipping masks, vector/pixel masks), text stroke/kerning/direction/gradient
// fills, image keys, flatten, export scale, sequences per layer, artboards, 16/32-bit documents, placement inside
// a selected group, and busy detection. Builds fixtures in scratch documents, inspects them, reads them back
// (also as for After Effects) and closes every scratch document without saving. Needs Photoshop running.
// usage: node dev/ps-parity-live.mjs [--no-modal | --only-modal]
//   the dialog test opens an alert in Photoshop and clicks its OK button through System Events (needs Accessibility)
import { writeFileSync, mkdtempSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runScript, makeWorkDir } from "../src/host.mjs";
import { decodePng } from "../src/png.mjs";

const DEV = dirname(fileURLToPath(import.meta.url));
const OUT = mkdtempSync(join(tmpdir(), "creativelink-ps-parity-"));
const SCRATCH = "creativelink-test-parity";
const skipModal = process.argv.includes("--no-modal");
const onlyModal = process.argv.includes("--only-modal");
let failed = 0;
const check = (cond, msg, extra = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}${!cond && extra ? "  " + extra : ""}`);
  if (!cond) failed++;
};
const near = (a, b, tol = 0.6) => typeof a === "number" && Math.abs(a - b) <= tol;
const run = (script, args = {}) => runScript("ps", script, args, makeWorkDir());
let snip = 0;
function snippet(body, args = {}) {
  const f = join(OUT, `snippet-${++snip}.jsx`);
  writeFileSync(f, `function main(args) {\n${body}\n}\n`);
  return run(f, args);
}
const dump = (name, v) => writeFileSync(join(OUT, name), JSON.stringify(v, null, 1));
const flat = (nodes, out = []) => {
  for (const n of nodes || []) {
    out.push(n);
    flat(n.children, out);
    if (n.matte?.node) flat([n.matte.node], out);
  }
  return out;
};
const byName = (nodes) => Object.fromEntries(flat(nodes).map((n) => [n.name, n]));

// ---- a tiny PNG encoder (greyscale + alpha) for the luma matte fixture ----
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(w, h, grey) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = grey(x, y);
      raw.fill(v, y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3);
    }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---- fixture ----
const K = 0.5522847498;
const P = (x, y) => [x, y, x, y, x, y];
const solid = (rgb, opacity = 1) => ({ type: "solid", rgb, opacity, blendMode: "normal" });
const rect = (x, y, w, h, op = "add") => ({ closed: true, op, points: [P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h)] });
function ellipse(x, y, w, h) {
  const rx = w / 2, ry = h / 2, cx = x + rx, cy = y + ry;
  return { closed: true, op: "add", points: [[cx, y, cx - K * rx, y, cx + K * rx, y], [x + w, cy, x + w, cy - K * ry, x + w, cy + K * ry], [cx, y + h, cx + K * rx, y + h, cx - K * rx, y + h], [x, cy, x, cy + K * ry, x, cy - K * ry]] };
}
function rotated(sp, deg, cx, cy) {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return { ...sp, points: sp.points.map((p) => p.map((v, i) => (i % 2 ? cy + (p[i - 1] - cx) * s + (v - cy) * c : cx + (v - cx) * c - (p[i + 1] - cy) * s))) };
}
function roundRect(x, y, w, h, r) {
  const [tl, tr, br, bl] = r;
  return { closed: true, op: "add", points: [
    [x + tl, y, x + tl - K * tl, y, x + tl, y], [x + w - tr, y, x + w - tr, y, x + w - tr + K * tr, y],
    [x + w, y + tr, x + w, y + tr - K * tr, x + w, y + tr], [x + w, y + h - br, x + w, y + h - br, x + w, y + h - br + K * br],
    [x + w - br, y + h, x + w - br + K * br, y + h, x + w - br, y + h], [x + bl, y + h, x + bl, y + h, x + bl - K * bl, y + h],
    [x, y + h - bl, x, y + h - bl + K * bl, x, y + h - bl], [x, y + tl, x, y + tl, x, y + tl - K * tl]] };
}
const shape = (name, subpaths, extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths, fills: [solid([40, 120, 220])], strokes: [], ...extra });
const run0 = (text, extra = {}) => ({ from: 0, to: text.length, font: "MyriadPro-Regular", family: "Myriad Pro", style: "Regular", size: 30, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const text = (name, str, x, y, runs, extra = {}) => ({ kind: "text", name, text: str, opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x, y }, runs: runs || [run0(str)], ...extra });
const grad = { type: "gradient", gradient: "linear", start: [560, 80], end: [760, 80], stops: [{ at: 0, mid: 0.5, rgb: [255, 0, 0], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 }], opacity: 1, blendMode: "normal" };
const lumaFile = join(OUT, "luma.png");
writeFileSync(lumaFile, png(100, 60, (x) => (x < 50 ? 255 : 128)));
const ADJ = [
  { type: "brightnessContrast", brightness: 20, contrast: 30, legacy: false },
  { type: "hueSaturation", hue: 25, saturation: -30, lightness: 10, colorize: false },
  { type: "levels", inputBlack: 10, inputWhite: 240, gamma: 1.2, outputBlack: 5, outputWhite: 250, red: { inputBlack: 0, inputWhite: 230, gamma: 1, outputBlack: 0, outputWhite: 255 } },
  { type: "exposure", exposure: 1.25, offset: 0.02, gamma: 1.1 },
  { type: "vibrance", vibrance: 30, saturation: 10 },
  { type: "colorBalance", shadows: [10, -20, 30], midtones: [5, 0, -5], highlights: [0, 15, 0], preserveLuminosity: false },
  { type: "photoFilter", rgb: [0, 120, 255], density: 40, preserveLuminosity: true },
  { type: "channelMixer", red: [80, 20, 0, 0], green: [0, 100, 10, 5], blue: [0, 0, 90, -5], monochrome: false },
  { type: "invert" },
  { type: "posterize", levels: 6 },
  { type: "threshold", level: 100 },
  { type: "selectiveColor", method: "absolute", reds: [10, -10, 5, 0], blues: [0, 20, 0, -5], neutrals: [3, 3, 3, 3] },
];
const STYLES = [
  { type: "dropShadow", rgb: [0, 0, 0], opacity: 0.5, blendMode: "multiply", x: 0, y: 4, blur: 8, spread: 0, noise: 12 },
  { type: "dropShadow", rgb: [255, 0, 0], opacity: 0.4, blendMode: "multiply", x: 4, y: 0, blur: 4, spread: 0 },
  { type: "outerGlow", rgb: [255, 255, 0], opacity: 0.6, blendMode: "screen", size: 12, spread: 10, range: 40, noise: 5, jitter: 7, technique: "precise" },
  { type: "innerGlow", rgb: [255, 255, 255], opacity: 0.8, blendMode: "normal", size: 6, choke: 20, range: 50, noise: 0, jitter: 0, technique: "softer", source: "center" },
  { type: "bevel", style: "outerBevel", technique: "chiselHard", depth: 150, direction: "down", size: 8, soften: 2, angle: 45, altitude: 40, highlight: { rgb: [255, 250, 200], opacity: 0.7, blendMode: "colorDodge" }, shadow: { rgb: [20, 0, 60], opacity: 0.65, blendMode: "multiply" } },
  { type: "stroke", rgb: [0, 128, 0], opacity: 0.9, blendMode: "normal", size: 4, position: "inside" },
  { type: "satin", rgb: [10, 20, 30], opacity: 0.5, blendMode: "multiply", angle: 19, distance: 11, size: 14, invert: true },
  { type: "colorOverlay", rgb: [0, 0, 255], opacity: 0.45, blendMode: "overlay" },
  { type: "gradientOverlay", paint: grad, opacity: 0.85, blendMode: "normal", style: "reflected", angle: 30, reverse: true, align: true, scale: 80, offset: [10, -5] },
];
const fixture = {
  format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", artboard: { name: "Parity", width: 800, height: 600, background: null },
  nodes: [
    ...ADJ.map((a, i) => ({ kind: "adjustment", name: "Adj " + a.type, opacity: 1, blendMode: "normal", adjustment: a, ...(i === 0 ? { mask: [rect(0, 0, 400, 600)] } : {}) })),
    shape("Live rect", [roundRect(20, 20, 160, 80, [10, 20, 30, 0])], { hint: { type: "rect", x: 20, y: 20, width: 160, height: 80, radius: [10, 20, 30, 0], rotation: 0 } }),
    shape("Live rot", [rotated(roundRect(200, 20, 120, 60, [12, 12, 12, 12]), 30, 260, 50)], { hint: { type: "rect", x: 200, y: 20, width: 120, height: 60, radius: [12, 12, 12, 12], rotation: 30 }, fills: [{ ...grad, start: [200, 50], end: [320, 50] }] }),
    shape("Live ellipse", [ellipse(340, 20, 100, 70)], { hint: { type: "ellipse", x: 340, y: 20, width: 100, height: 70, rotation: 0 }, strokes: [{ paint: solid([0, 0, 0]), width: 3, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "center" }] }),
    shape("Bad hint", [rect(460, 20, 80, 80)], { hint: { type: "rect", x: 470, y: 20, width: 50, height: 80, radius: [0, 0, 0, 0], rotation: 0 } }),
    shape("Intersect", [rect(20, 130, 100, 100), rect(60, 160, 100, 100, "intersect")]),
    shape("Styled", [rect(200, 140, 120, 80)], { effects: STYLES, fillOpacity: 0.5 }),
    text("Fancy", "Fancy AV", 360, 200, [run0("Fancy", { kerning: "optical", stroke: { rgb: [255, 0, 0], opacity: 1, width: 4, overFill: false } }), { ...run0(" AV"), from: 5, to: 8, kern: 100, stroke: { rgb: [255, 0, 0], opacity: 1, width: 4, overFill: false } }], { fills: [grad] }),
    text("Arabic", "abc", 600, 200, [run0("abc", { kerning: "none" })], { direction: "rtl" }),
    // a clipping stack (Photoshop's reader convention: the group is named after its base)
    { kind: "group", name: "Clip base", opacity: 0.8, blendMode: "normal", matte: { node: shape("Clip base", [ellipse(20, 280, 160, 100)]), type: "alpha", inverted: false, visible: true },
      children: [shape("Clipped", [rect(60, 260, 200, 60)], { fills: [solid([230, 60, 30])] }), text("Clipped text", "Clip", 40, 360)] },
    { kind: "group", name: "Luma group", opacity: 1, blendMode: "passThrough", matte: { node: { kind: "image", name: "Luma group mask", file: lumaFile, x: 220, y: 280, width: 100, height: 60, rotation: 0, opacity: 1, blendMode: "normal", key: "test:luma:mask" }, type: "luma", inverted: false, visible: false },
      children: [shape("Under luma", [rect(220, 280, 100, 60)], { fills: [solid([0, 160, 80])] })] },
    { kind: "group", name: "Inverted", opacity: 1, blendMode: "passThrough", matte: { node: shape("Hole", [ellipse(370, 290, 40, 40)]), type: "alpha", inverted: true, visible: false },
      children: [shape("Holed", [rect(350, 270, 80, 80)], { fills: [solid([120, 0, 160])] })] },
    { kind: "group", name: "Masked text", opacity: 0.9, blendMode: "multiply", mask: [rect(460, 280, 60, 60)], children: [text("Masked text", "MASK", 450, 330, [run0("MASK", { size: 40 })])] },
    { kind: "image", name: "Photo", file: lumaFile, x: 600, y: 280, width: 100, height: 60, rotation: 0, opacity: 1, blendMode: "normal" },
  ],
};
const fx = join(OUT, "fixture.json");
writeFileSync(fx, JSON.stringify(fixture));

const closeScratch = () => snippet(`var n = 0; for (var i = app.documents.length - 1; i >= 0; i--) if (/^${SCRATCH}/.test(app.documents[i].name)) { app.documents[i].close(SaveOptions.DONOTSAVECHANGES); n++; } return { closed: n };`);
const newDoc = (suffix, w = 800, h = 600, extra = "") =>
  snippet(`var d = app.documents.add(${w}, ${h}, 72, '${SCRATCH}${suffix}', NewDocumentMode.RGB, DocumentFill.WHITE${extra}); return { name: d.name };`);
const selectAll = () => snippet("var d = new ActionDescriptor(); var r = new ActionReference(); r.putEnumerated(cID('Lyr '), cID('Ordn'), cID('Trgt')); d.putReference(cID('null'), r); executeAction(sID('selectAllLayers'), d, DialogModes.NO); return {};");

// Every top-level-and-nested layer: name, kind, clipping, masks, live shape type, effects keys, adjustment class.
const INSPECT = `
  var out = {};
  function walk(layers) {
    for (var i = 0; i < layers.length; i++) {
      var L = layers[i];
      try {
      var d = executeActionGet(psLayerRef(L.id));
      var o = { kind: d.getInteger(sID('layerKind')), clipped: psBool(d, 'group', false), userMask: psBool(d, 'hasUserMask', false), vectorMask: psBool(d, 'hasVectorMask', false), opacity: d.getInteger(cID('Opct')), fill: d.hasKey(sID('fillOpacity')) ? d.getInteger(sID('fillOpacity')) : 255, parent: L.parent && L.parent.typename === 'LayerSet' ? L.parent.name : null };
      if (d.hasKey(sID('keyOriginType')) && d.getList(sID('keyOriginType')).count) { var ko = d.getList(sID('keyOriginType')).getObjectValue(0); if (ko.hasKey(sID('keyOriginType'))) o.live = ko.getInteger(sID('keyOriginType')); }
      if (d.hasKey(sID('layerEffects'))) { var fx = d.getObjectValue(sID('layerEffects')); var ks = []; for (var k = 0; k < fx.count; k++) ks.push(typeIDToStringID(fx.getKey(k))); o.fx = ks; }
      if (o.kind === 2) o.adj = typeIDToStringID(d.getList(sID('adjustment')).getObjectType(0));
      if (o.kind === 3) { var tk = d.getObjectValue(sID('textKey')); o.kerning = tk.getList(sID('kerningRange')).count; var st = tk.getList(sID('textStyleRange')).getObjectValue(0).getObjectValue(sID('textStyle')); o.autoKern = st.hasKey(sID('autoKern')) ? typeIDToStringID(st.getEnumerationValue(sID('autoKern'))) : null; var ps = tk.getList(sID('paragraphStyleRange')).getObjectValue(0).getObjectValue(sID('paragraphStyle')); o.dir = ps.hasKey(sID('directionType')) ? typeIDToStringID(ps.getEnumerationValue(sID('directionType'))) : null; }
      out[L.name] = o;
      } catch (e) { out[L.name] = { error: String(e) + ' line ' + e.line }; }
      if (L.typename === 'LayerSet') walk(L.layers);
    }
  }
  walk(app.activeDocument.layers);
  var names = []; for (var j = 0; j < app.activeDocument.layers.length; j++) names.push(app.activeDocument.layers[j].name);
  return { layers: out, top: names };`;

async function testBuildRead() {
  console.log("== build the fixture, inspect, read back");
  await newDoc("");
  const b = await run("ps-build.jsx", { input: fx, mode: "pixel" });
  console.log(`  built ${b.created}; warnings: ${JSON.stringify(b.warnings)}`);
  const info = await snippet(INSPECT);
  dump("inspect.json", info);
  const L = info.layers;
  const errs = Object.entries(L).filter(([, o]) => o.error);
  if (errs.length) console.log("  inspect errors: " + JSON.stringify(errs));
  check(L["Live rect"]?.live === 2, "live rounded rectangle", JSON.stringify(L["Live rect"]));
  check(L["Live rot"]?.live === 2, "rotated live rectangle stays live", JSON.stringify(L["Live rot"]));
  check(L["Live ellipse"]?.live === 5, "live ellipse", JSON.stringify(L["Live ellipse"]));
  check(L["Bad hint"] && L["Bad hint"].live === undefined, "a hint that disagrees with the path falls back to the path", JSON.stringify(L["Bad hint"]));
  const adjOk = ADJ.every((a) => Object.values(L).some((o) => o.kind === 2) && L["Adj " + a.type]?.kind === 2);
  check(adjOk, "12 adjustment layers", JSON.stringify(Object.fromEntries(ADJ.map((a) => [a.type, L["Adj " + a.type]?.adj]))));
  check(L["Adj brightnessContrast"]?.vectorMask, "adjustment vector mask");
  const sfx = (L.Styled?.fx || []).join();
  check(["dropShadowMulti", "outerGlow", "innerGlow", "bevelEmboss", "frameFX", "chromeFX", "solidFill", "gradientFill"].every((k) => sfx.includes(k)), "all layer styles applied (two drop shadows)", sfx);
  check(near(L.Styled?.fill, 127.5, 1), "fill opacity 50 %", L.Styled?.fill);
  check((L.Fancy?.fx || []).join().includes("frameFX") && (L.Fancy?.fx || []).join().includes("gradientFill"), "text stroke + gradient fill as styles", JSON.stringify(L.Fancy?.fx));
  check(L.Fancy?.kerning === 3 && L.Fancy?.autoKern === "opticalKern", "text optical kerning + manual kerning on the 3 characters of its run", JSON.stringify(L.Fancy));
  check(L.Arabic?.dir === "dirRightToLeft" && L.Arabic?.autoKern === "manual", "rtl direction, kerning none", JSON.stringify(L.Arabic));
  check(L.Clipped?.clipped && L["Clipped text"]?.clipped && L["Clip base"] && !L["Clip base"].clipped && L["Clip base"].kind === 4, "clipping stack rebuilt in place", JSON.stringify([L["Clip base"], L.Clipped]));
  check(near(L["Clip base"]?.opacity, 204, 1), "clip base carries the group opacity", L["Clip base"]?.opacity);
  check(L["Luma group"]?.userMask && L["Inverted"]?.userMask, "pixel masks from luma / inverted mattes", JSON.stringify([L["Luma group"], L.Inverted]));
  check(L["Masked text"]?.kind === 3 && L["Masked text"]?.vectorMask, "masked text group unwrapped onto the text layer", JSON.stringify(L["Masked text"]));
  check(!Object.keys(L).some((n) => /mask$/i.test(n) && n !== "Masked text"), "temporary matte layers removed", Object.keys(L).join());
  // what the masks do: render each masked group alone
  const pixels = async (name) => {
    await snippet(`var g = null; function f(ls) { for (var i = 0; i < ls.length && !g; i++) { if (ls[i].name === ${JSON.stringify(name)}) g = ls[i]; else if (ls[i].typename === 'LayerSet') f(ls[i].layers); } } f(app.activeDocument.layers); psSelectLayer(g.id); return {};`);
    const r = await run("ps-read.jsx", { what: "layers", mode: "pixel", raster: true, flatten: true });
    return { node: r.nodes[0], png: r.nodes[0] && decodePng(r.nodes[0].file) };
  };
  const inv = await pixels("Inverted");
  check(inv.png && inv.png.rgba(40, 40)[3] === 0 && inv.png.rgba(4, 4)[3] === 255, "inverted alpha matte cuts a hole", JSON.stringify(inv.png && [inv.png.rgba(40, 40), inv.png.rgba(4, 4)]));
  const luma = await pixels("Luma group");
  check(luma.png && luma.png.rgba(20, 30)[3] === 255 && near(luma.png.rgba(80, 30)[3], 128, 3), "luma matte: white shows, 50 % grey half shows", JSON.stringify(luma.png && [luma.png.rgba(20, 30), luma.png.rgba(80, 30)]));

  await selectAll();
  const ae = await run("ps-read.jsx", { what: "layers", mode: "pixel", target: "ae" });
  dump("read-ae.json", ae);
  const n = byName(ae.nodes);
  console.log(`  read for Ae: ${ae.nodes.length} nodes; warnings: ${JSON.stringify(ae.warnings)}`);
  const lr = n["Live rect"];
  check(lr?.hint?.type === "rect" && JSON.stringify(lr.hint.radius.map(Math.round)) === "[10,20,30,0]", "per-corner radii read from the live shape", JSON.stringify(lr?.hint));
  check(n["Live rot"]?.hint && near(n["Live rot"].hint.rotation, 30, 0.5) && near(n["Live rot"].hint.width, 120, 1), "rotated rect hint", JSON.stringify(n["Live rot"]?.hint));
  const g = n["Live rot"]?.fills?.[0];
  check(g?.type === "gradient" && near(g.start[0], 200, 3) && near(g.end[0], 320, 3) && near(g.start[1], 50, 3), "rotated live shape keeps its gradient geometry", JSON.stringify(g && [g.start, g.end]));
  const isec = n.Intersect;
  check(isec?.kind === "shape" && isec.subpaths.some((s) => s.op === "intersect"), "intersect sent natively", JSON.stringify(isec?.subpaths?.map((s) => s.op)));
  for (const a of ADJ) {
    const got = n["Adj " + a.type]?.adjustment;
    const same = got && Object.keys(a).every((k) => JSON.stringify(got[k]) === JSON.stringify(a[k]) || (typeof a[k] === "number" && near(got[k], a[k], 0.01)));
    check(same, `adjustment ${a.type} round-trips`, JSON.stringify(got));
  }
  check(n["Adj brightnessContrast"]?.mask?.length === 1, "adjustment mask read");
  const st = n.Styled;
  const types = (st?.effects || []).map((e) => e.type).sort().join();
  check(types === "bevel,colorOverlay,dropShadow,dropShadow,gradientOverlay,innerGlow,outerGlow,satin,stroke", "styles read as effects", types);
  const E = Object.fromEntries((st?.effects || []).map((e) => [e.type, e]));
  check(E.outerGlow && near(E.outerGlow.size, 12) && E.outerGlow.spread === 10 && E.outerGlow.technique === "precise" && E.outerGlow.jitter === 7, "outer glow values", JSON.stringify(E.outerGlow));
  check(E.innerGlow && E.innerGlow.source === "center" && E.innerGlow.choke === 20, "inner glow values", JSON.stringify(E.innerGlow));
  check(E.bevel && E.bevel.style === "outerBevel" && E.bevel.technique === "chiselHard" && E.bevel.direction === "down" && E.bevel.angle === 45 && E.bevel.altitude === 40 && E.bevel.highlight.blendMode === "colorDodge", "bevel values", JSON.stringify(E.bevel));
  check(E.stroke && E.stroke.position === "inside" && near(E.stroke.size, 4), "stroke style values", JSON.stringify(E.stroke));
  check(E.satin && E.satin.invert === true && near(E.satin.distance, 11), "satin values", JSON.stringify(E.satin));
  check(E.gradientOverlay && E.gradientOverlay.style === "reflected" && E.gradientOverlay.reverse === true && E.gradientOverlay.scale === 80 && E.gradientOverlay.paint.stops.length === 2, "gradient overlay values", JSON.stringify(E.gradientOverlay && { ...E.gradientOverlay, paint: undefined }));
  check((st?.effects || []).some((e) => e.type === "dropShadow" && e.noise === 12), "shadow noise");
  check(near(st?.fillOpacity, 0.5, 0.01) && st?.fills?.[0]?.opacity === 1, "fillOpacity sent as node fillOpacity with styles", JSON.stringify([st?.fillOpacity, st?.fills?.[0]?.opacity]));
  const fancy = n.Fancy;
  check(fancy?.kind === "text" && fancy.runs[0].stroke && near(fancy.runs[0].stroke.width, 4) && fancy.runs[0].stroke.overFill === false, "text stroke read back as run stroke", JSON.stringify(fancy?.runs?.[0]?.stroke));
  check(fancy?.runs?.[0]?.kerning === "optical" && fancy.runs.some((r) => r.kern === 100 && r.from === 5 && r.to === 8), "kerning + kern read back", JSON.stringify(fancy?.runs?.map((r) => [r.from, r.to, r.kerning, r.kern])));
  check(fancy?.fills?.[0]?.type === "gradient" && fancy.fills[0].stops[0].rgb.join() === "255,0,0" && !(fancy.effects || []).length, "gradient overlay on text read as text fills", JSON.stringify(fancy?.fills?.[0]?.stops));
  check(n.Arabic?.direction === "rtl" && n.Arabic.runs[0].kerning === "none", "rtl + kerning none read back", JSON.stringify(n.Arabic && { d: n.Arabic.direction, k: n.Arabic.runs[0].kerning }));
  const clip = ae.nodes.find((x) => x.matte && x.matte.node?.name === "Clip base");
  check(clip && clip.matte.type === "alpha" && clip.matte.visible === true && clip.children.length === 2 && near(clip.opacity, 0.8, 0.01), "clipping mask → group matte (alpha, visible)", JSON.stringify(clip && { ...clip, matte: { ...clip.matte, node: clip.matte.node.kind } }));
  const lg = n["Luma group"];
  check(lg?.matte?.type === "luma" && lg.matte.node.kind === "image" && /:mask$/.test(lg.matte.node.key), "group pixel mask → luma matte image", JSON.stringify(lg?.matte && { ...lg.matte, node: lg.matte.node.key }));
  if (lg?.matte?.node?.file) {
    const p = decodePng(lg.matte.node.file);
    const left = p.rgba(Math.floor(p.width * 0.25), Math.floor(p.height / 2))[0], right = p.rgba(Math.floor(p.width * 0.75), Math.floor(p.height / 2))[0];
    check(near(left, 255, 2) && near(right, 128, 2), "luma matte pixels exact (255 | 128)", JSON.stringify([left, right, p.width, p.height]));
  }
  const mt = ae.nodes.find((x) => x.name === "Masked text");
  check(mt?.kind === "group" && mt.mask?.length === 1 && mt.children?.[0]?.kind === "text" && mt.blendMode === "multiply", "masked text sent as live text in a masked group", JSON.stringify(mt && { kind: mt.kind, mask: !!mt.mask, child: mt.children?.[0]?.kind }));
  const photo = n.Photo;
  check(photo?.kind === "image" && /^ps:\d+:\d+$/.test(photo.key || ""), "image key ps:<docId>:<layerId>", photo?.key);

  // other targets keep today's behaviour
  const ai = await run("ps-read.jsx", { what: "layers", mode: "pixel", target: "ai" });
  dump("read-ai.json", ai);
  const m = byName(ai.nodes);
  check(m.Styled?.kind === "image", "styles rasterized for Illustrator");
  check(!flat(ai.nodes).some((x) => x.kind === "adjustment") && ai.warnings.some((w) => /Skipped adjustment layer/.test(w)), "adjustments skipped for Illustrator");
  // Illustrator builds intersect through Effect › Pathfinder (CREATIVELINK_TARGETS.intersect)
  check(m.Intersect?.kind === "shape" && m.Intersect.subpaths?.some((s) => s.op === "intersect"), "intersect sent natively to Illustrator", JSON.stringify(m.Intersect && { kind: m.Intersect.kind, ops: (m.Intersect.subpaths || []).map((s) => s.op) }));
  check(m.Fancy?.kind === "text" && m.Fancy.runs[0].stroke && m.Fancy.fills?.[0]?.type === "gradient", "text stroke/gradient stay live for Illustrator", JSON.stringify(m.Fancy?.kind));
  check(!flat(ai.nodes).some((x) => x.matte), "no mattes for Illustrator");
  const aiClip = ai.nodes.find((x) => x.name === "Clip base");
  check(aiClip?.kind === "group" && aiClip.mask && aiClip.children[0].name === "Clip base", "clip stack with a shape base → masked group for Illustrator", JSON.stringify(aiClip && aiClip.kind));

  // Photoshop → Photoshop: read for Ps, build into a second document, compare the structure
  const ps = await run("ps-read.jsx", { what: "layers", mode: "pixel", target: "ps" });
  dump("read-ps.json", ps);
  const psFile = join(OUT, "read-ps.json");
  await newDoc("-copy");
  const b2 = await run("ps-build.jsx", { input: psFile, mode: "pixel" });
  console.log(`  Ps → Ps: built ${b2.created}; warnings: ${JSON.stringify(b2.warnings)}`);
  const info2 = await snippet(INSPECT);
  dump("inspect-copy.json", info2);
  const L2 = info2.layers;
  check(L2.Clipped?.clipped && L2["Clip base"] && !L2["Clip base"].parent, "Ps → Ps: clipping mask without an extra group", JSON.stringify([L2.Clipped, L2["Clip base"]]));
  check(L2["Luma group"]?.userMask, "Ps → Ps: group pixel mask", JSON.stringify(L2["Luma group"]));
  check(L2["Masked text"]?.kind === 3 && L2["Masked text"].vectorMask, "Ps → Ps: masked text", JSON.stringify(L2["Masked text"]));
  check(L2["Live rect"]?.live === 2 && L2["Live ellipse"]?.live === 5, "Ps → Ps: live shapes", JSON.stringify([L2["Live rect"], L2["Live ellipse"]]));
  check(ADJ.every((a) => L2["Adj " + a.type]?.kind === 2), "Ps → Ps: adjustment layers");
  check((L2.Styled?.fx || []).length >= 8, "Ps → Ps: layer styles", JSON.stringify(L2.Styled?.fx));
  const back = await (async () => {
    await selectAll();
    return run("ps-read.jsx", { what: "layers", mode: "pixel", target: "ps" });
  })();
  const nb = byName(back.nodes);
  check(JSON.stringify(nb["Adj levels"]?.adjustment) === JSON.stringify(byName(ps.nodes)["Adj levels"]?.adjustment), "Ps → Ps: levels identical after a second read");
  const lm = nb["Luma group"]?.matte?.node?.file;
  if (lm) {
    const p = decodePng(lm);
    check(near(p.rgba(Math.floor(p.width * 0.25), 2)[0], 255, 2) && near(p.rgba(Math.floor(p.width * 0.75), 2)[0], 128, 2), "Ps → Ps: luma mask pixels survive", JSON.stringify([p.rgba(Math.floor(p.width * 0.25), 2)[0], p.rgba(Math.floor(p.width * 0.75), 2)[0]]));
  } else check(false, "Ps → Ps: luma mask read again");
}

async function testFlattenScale() {
  console.log("== flatten, export scale, keys");
  await newDoc("-flat", 400, 300);
  await snippet(`var doc = app.activeDocument; function sq(n, x, y, rgb) { var l = doc.artLayers.add(); l.name = n; doc.selection.select([[x,y],[x+100,y],[x+100,y+80],[x,y+80]]); var c = new SolidColor(); c.rgb.red = rgb[0]; c.rgb.green = rgb[1]; c.rgb.blue = rgb[2]; doc.selection.fill(c); doc.selection.deselect(); return l; }
    var a = sq('A', 20, 20, [255,0,0]); var b = sq('B', 80, 60, [0,0,255]); b.opacity = 50;
    psSelectLayer(a.id); psSelectLayer(b.id, true); return {};`);
  const f = await run("ps-read.jsx", { what: "layers", mode: "pixel", raster: true, flatten: true, target: "ae" });
  check(f.nodes.length === 1 && f.nodes[0].kind === "image" && near(f.nodes[0].width, 160) && near(f.nodes[0].height, 120) && /^ps:\d+:\d+-\d+$/.test(f.nodes[0].key), "flatten: one image of the selection", JSON.stringify(f.nodes.map((x) => [x.kind, x.width, x.height, x.key])));
  if (f.nodes[0]?.file) {
    const p = decodePng(f.nodes[0].file);
    const mix = p.rgba(90, 70); // A under B at 50 %
    check(near(mix[0], 128, 3) && near(mix[2], 128, 3), "flatten blends the layers as shown", JSON.stringify(mix));
  }
  const s = await run("ps-read.jsx", { what: "layers", mode: "pixel", raster: true, rasterScale: 2, target: "ae" });
  const img = s.nodes.find((x) => x.name === "A");
  const p2 = img && decodePng(img.file);
  check(img && near(img.width, 100) && p2.width === 200 && p2.height === 160, "rasterScale 2: PNG at 2×, box in model units", JSON.stringify(img && [img.width, p2.width, p2.height]));
  const s1 = await run("ps-read.jsx", { what: "layers", mode: "physical", raster: true, rasterScale: 1, target: "ai" });
  const p1 = decodePng(s1.nodes.find((x) => x.name === "A").file);
  check(p1.width === 100, "rasterScale below the layer's pixels: native size kept", p1.width);
}

async function testDepths() {
  console.log("== 16- and 32-bit documents");
  for (const bits of ["SIXTEEN", "THIRTYTWO"]) {
    await snippet(`var d = app.documents.add(200, 100, 72, '${SCRATCH}-${bits}', NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, BitsPerChannelType.${bits});
      var l = d.artLayers.add(); l.name = 'Pix'; d.selection.select([[10,10],[90,10],[90,60],[10,60]]); var c = new SolidColor(); c.rgb.red = 200; c.rgb.green = 100; c.rgb.blue = 50; d.selection.fill(c); d.selection.deselect(); return {};`);
    try {
      const r = await run("ps-read.jsx", { what: "layers", mode: "pixel", target: "ae" });
      const im = r.nodes[0];
      const p = im && decodePng(im.file);
      const px = p && p.rgba(40, 25);
      // 32-bit documents hold linear values: Photoshop's 8-bit conversion shows them gamma-encoded, as on screen
      const want = bits === "THIRTYTWO" ? [200, 100, 50].map((v) => 255 * Math.pow(v / 255, 1 / 2.2)) : [200, 100, 50];
      check(im?.kind === "image" && near(im.width, 80) && px && px[3] === 255 && want.every((v, i) => near(px[i], v, 3)), `${bits}-bit layer exported as an 8-bit PNG`, JSON.stringify([im?.width, px, want.map(Math.round), r.warnings]));
    } catch (e) {
      check(false, `${bits}-bit read`, e.message);
    }
  }
}

async function testSequence() {
  console.log("== sequences: one per layer");
  await run(resolve(DEV, "ps-sequence-fixture.jsx")); // "ps-sequence": a group "Anim" with Red and Blue, 3 frames
  await snippet("var doc = app.activeDocument; var g = doc.layerSets.getByName('Anim'); psSelectLayer(g.layers[0].id); psSelectLayer(g.layers[1].id, true); return { doc: doc.name };");
  const r = await run("ps-read.jsx", { what: "sequence", mode: "pixel", target: "ae" });
  dump("sequence.json", r);
  check(r.nodes?.length === 2 && r.nodes.every((n) => n.kind === "sequence" && n.files.length === 3 && /^ps:\d+:\d+$/.test(n.key) && n.startTime === 0), "two sequences, 3 frames each, with keys and startTime", JSON.stringify(r.nodes?.map((n) => [n.name, n.files.length, n.key, n.startTime])));
  const red = r.nodes?.find((n) => n.name === "Red");
  if (red) {
    const f1 = decodePng(red.files[0]), f2 = decodePng(red.files[1]);
    check(f1.width === 200 && f1.rgba(50, 50)[3] === 255 && f2.rgba(50, 50)[3] === 0, "full-canvas frames; hidden frames transparent", JSON.stringify([f1.width, f1.rgba(50, 50), f2.rgba(50, 50)]));
  }
  await snippet("for (var i = app.documents.length - 1; i >= 0; i--) if (app.documents[i].name === 'ps-sequence') app.documents[i].close(SaveOptions.DONOTSAVECHANGES); return {};");
}

async function testArtboardAndPlacement() {
  console.log("== artboards, placement in a selected group");
  await newDoc("-ab", 600, 400);
  await snippet("var doc = app.activeDocument; var l = doc.artLayers.add(); l.name = 'Existing'; return {};");
  const abDoc = join(OUT, "artboard.json");
  writeFileSync(abDoc, JSON.stringify({ format: "creativelink/2", kind: "artboard", source: "figma", unit: "pt", mode: "pixel", artboard: { name: "From Figma", width: 300, height: 250, background: { type: "solid", rgb: [255, 200, 0], opacity: 1, blendMode: "normal" } } }));
  const b = await run("ps-build.jsx", { input: abDoc, mode: "pixel" });
  const abs = await snippet(`var out = []; var r = new ActionReference(); r.putEnumerated(cID('Dcmn'), cID('Ordn'), cID('Trgt')); var n = executeActionGet(r).getInteger(sID('numberOfLayers'));
    for (var i = 1; i <= n; i++) { var lr = new ActionReference(); lr.putIndex(cID('Lyr '), i); var ld = executeActionGet(lr); if (!psBool(ld, 'artboardEnabled', false)) continue; var a = ld.getObjectValue(sID('artboard')); var rc = a.getObjectValue(sID('artboardRect'));
      out.push({ name: ld.getString(cID('Nm  ')), l: rc.getDouble(sID('left')), t: rc.getDouble(sID('top')), r: rc.getDouble(sID('right')), b: rc.getDouble(sID('bottom')), bg: a.hasKey(sID('artboardBackgroundType')) ? a.getInteger(sID('artboardBackgroundType')) : null }); }
    return { abs: out, docs: app.documents.length };`);
  const nb = abs.abs.find((a) => a.name === "From Figma");
  check(abs.abs.length === 2 && nb && nb.l === 700 && nb.r === 1000 && nb.b === 250, "canvas became an artboard; new one 100 px to its right", JSON.stringify(abs.abs));
  check(nb?.bg === 4, "custom artboard background", JSON.stringify([nb?.bg, b.warnings]));
  // B3: with a group selected, new layers land at the top inside it (in an artboard and in a plain document;
  // a group outside every artboard of an artboard document would get auto-nested into the artboard below)
  const one = join(OUT, "one.json");
  writeFileSync(one, JSON.stringify({ format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", artboard: { name: "x", width: 100, height: 100 }, nodes: [shape("Placed", [rect(10, 10, 50, 50)])] }));
  for (const where of ["artboard", "plain"]) {
    if (where === "plain") await newDoc("-b3", 300, 200);
    await snippet(`var doc = app.activeDocument; var host = ${where === "artboard" ? "doc.layerSets.getByName('From Figma')" : "doc"}; var g = host.layerSets.add(); g.name = 'Target group'; var a = g.artLayers.add(); a.name = 'Inside'; doc.activeLayer = g; return {};`);
    await run("ps-build.jsx", { input: one, mode: "pixel" });
    const got = await snippet("var g = null; function f(ls) { for (var i = 0; i < ls.length && !g; i++) { if (ls[i].name === 'Target group') g = ls[i]; else if (ls[i].typename === 'LayerSet') f(ls[i].layers); } } f(app.activeDocument.layers); return { first: g.layers[0].name, n: g.layers.length };");
    check(got.first === "Placed" && got.n === 2, `built at the top of the selected group (${where})`, JSON.stringify(got));
  }
}

async function testModal() {
  console.log("== busy detection");
  const osa = (lines) => new Promise((res) => execFile("osascript", lines.flatMap((l) => ["-e", l]), { timeout: 60_000 }, (err, out) => res(err ? String(err.message) : String(out))));
  const alert = osa(["with timeout of 50 seconds", 'tell application id "com.adobe.Photoshop" to do javascript "alert(\\"CreativeLink busy test\\"); 1"', "end timeout"]);
  await new Promise((r) => setTimeout(r, 2000));
  let code = null, msg = "";
  try {
    await run("ps-info.jsx");
  } catch (e) {
    code = e.code;
    msg = e.message;
  }
  const clicked = await osa(['tell application "System Events" to tell (first process whose bundle identifier is "com.adobe.Photoshop") to click button "OK" of (first window whose subrole is "AXDialog")']);
  const alerted = await alert;
  if (code !== "MODAL") console.log("  (alert: " + JSON.stringify(alerted) + ", click: " + JSON.stringify(clicked) + ")");
  check(code === "MODAL" && /dialog open/.test(msg), "a dialog in Photoshop → MODAL", `${code} ${msg}`);
  const ok = await run("ps-info.jsx").then(() => true, () => false);
  check(ok, "Photoshop answers again after the dialog is closed");
}

try {
  await closeScratch();
  for (const t of onlyModal ? [] : [testBuildRead, testFlattenScale, testDepths, testSequence, testArtboardAndPlacement]) {
    try {
      await t();
    } catch (e) {
      failed++;
      console.log("ERROR", e.code || "", e.message);
    }
  }
  if (!skipModal) await testModal();
} finally {
  await closeScratch().catch(() => null);
}
console.log(`\n${failed ? failed + " check(s) failed" : "all checks passed"}; dumps in ${OUT}`);
process.exitCode = failed ? 1 : 0;
