#!/usr/bin/env node
// Tests for the Figma plugin main thread (figma/code.js) without Figma:
//   1. pure logic: SVG path parsing, winding/ops, gradient maths, text units, colours, blend modes
//   2. read/build/dispatch smoke tests against the mock figma global in dev/figma-mock.mjs
//   3. a build → read round trip
// Run: node dev/figma-test.mjs
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadPlugin, makePng, makeJpeg, makeWebp } from "./figma-mock.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CODE = join(ROOT, "figma", "code.js");

let passed = 0;
const failures = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const j = (v) => JSON.parse(JSON.stringify(v)); // strip vm-realm prototypes

test("Figma's sandbox accepts the plugin code and manifest", async () => {
  const { readFileSync } = await import("node:fs");
  // Figma (SES) refuses code that merely looks like a dynamic import, even inside a comment.
  const code = readFileSync(CODE, "utf8");
  const bad = code.split("\n").findIndex((l) => /(^|[^.])\bimport\s*(\(|\/[/*])/.test(l));
  ok(bad < 0, `code.js line ${bad + 1} looks like an import expression`);
  ok(!/<!--|-->/.test(code), "code.js has an HTML comment token");
  // Figma only takes domain names, and localhost only under devAllowedDomains.
  const m = JSON.parse(readFileSync(join(ROOT, "figma", "manifest.json"), "utf8"));
  const urls = [...(m.networkAccess.allowedDomains || []), ...(m.networkAccess.devAllowedDomains || [])];
  ok(!urls.some((u) => /\d+\.\d+\.\d+\.\d+/.test(u)), "no IP addresses in the manifest");
  ok(!(m.networkAccess.allowedDomains || []).some((u) => /localhost/.test(u)), "localhost only in devAllowedDomains");
});

function ok(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function eq(a, b, msg) {
  const A = JSON.stringify(j(a)), B = JSON.stringify(j(b));
  if (A !== B) throw new Error(`${msg || "not equal"}\n    got:      ${A}\n    expected: ${B}`);
}
function near(a, b, tol = 1e-3, msg) {
  if (Array.isArray(a) || Array.isArray(b)) {
    ok(Array.isArray(a) && Array.isArray(b) && a.length === b.length, `${msg || "near"}: shape ${JSON.stringify(j(a))} vs ${JSON.stringify(j(b))}`);
    a.forEach((v, i) => near(v, b[i], tol, msg));
    return;
  }
  if (!(Math.abs(a - b) <= tol)) throw new Error(`${msg || "not near"}: got ${a}, expected ${b}`);
}
const solid = (r, g, b, opacity = 1) => ({ type: "SOLID", visible: true, opacity, blendMode: "NORMAL", color: { r, g, b } });

// ---------------------------------------------------------------------------------------------
// 1. Pure logic
// ---------------------------------------------------------------------------------------------

const { plugin: P } = loadPlugin(CODE);

test("parse: absolute M/L/Z merges the repeated closing vertex", () => {
  const s = j(P.parseSvgPath("M0 0L100 0L100 100L0 100L0 0Z"));
  eq(s.length, 1);
  ok(s[0].closed, "closed");
  eq(s[0].points.map((p) => [p[0], p[1]]), [[0, 0], [100, 0], [100, 100], [0, 100]]);
  eq(s[0].points[0], [0, 0, 0, 0, 0, 0], "straight corners have handles on the anchor");
});

test("parse: relative commands, H/V, and m after z starts at the subpath start", () => {
  const s = j(P.parseSvgPath("m10 10 l20 0 l0 20 z m5 5 h3 v3 h-3 z"));
  eq(s.length, 2);
  eq(s[0].points.map((p) => [p[0], p[1]]), [[10, 10], [30, 10], [30, 30]]);
  eq(s[1].points.map((p) => [p[0], p[1]]), [[15, 15], [18, 15], [18, 18], [15, 18]]);
});

test("parse: cubic handles land on the neighbouring vertices", () => {
  const s = j(P.parseSvgPath("M 0 0 C 10 0 20 10 20 20"));
  eq(s[0].points, [[0, 0, 0, 0, 10, 0], [20, 20, 20, 10, 20, 20]]);
  ok(!s[0].closed);
});

test("parse: relative cubic and smooth cubic reflection", () => {
  const s = j(P.parseSvgPath("M 10 10 c 10 0 20 10 20 20 s 20 20 20 20"));
  const p = s[0].points;
  eq(p[1].slice(0, 4), [30, 30, 30, 20], "relative c");
  eq(p[1].slice(4), [30, 40], "S reflects the previous control point");
  eq(p[2].slice(0, 4), [50, 50, 50, 50]);
});

test("parse: quadratic and T become exact cubics", () => {
  const s = j(P.parseSvgPath("M0 0 Q 10 0 10 10 T 10 30"));
  const p = s[0].points;
  near(p[0].slice(4), [20 / 3, 0]);
  near(p[1].slice(2, 4), [10, 10 - 20 / 3]);
  // T reflects (10,0) about (10,10) → (10,20)
  near(p[1].slice(4), [10, 10 + 20 / 3]);
  near(p[2].slice(0, 4), [10, 30, 10, 30 - 20 / 3]);
});

test("parse: implicit line-tos after M, compact numbers and exponents", () => {
  eq(j(P.parseSvgPath("M 0 0 10 0 10 10"))[0].points.length, 3);
  const s = j(P.parseSvgPath("M0-5L.5.5l1e1-1E1"));
  eq(s[0].points.map((p) => [p[0], p[1]]), [[0, -5], [0.5, 0.5], [10.5, -9.5]]);
});

test("parse: a curved closing segment keeps its incoming handle on the first point", () => {
  const s = j(P.parseSvgPath("M 0 0 C 10 0 10 10 0 10 C -10 10 -10 0 0 0 Z"));
  eq(s[0].points.length, 2);
  eq(s[0].points[0], [0, 0, -10, 0, 10, 0]);
  ok(s[0].closed);
});

test("parse: lowercase z, uppercase Z and several subpaths", () => {
  const s = j(P.parseSvgPath("M0 0 L10 0 L10 10 z M20 20 L30 20 L30 30 Z"));
  eq(s.length, 2);
  ok(s[0].closed && s[1].closed);
});

test("svg: subpaths → strict Figma path data → same subpaths", () => {
  const d = "M 0 0 C 10 0 20 10 20 20 L 0 20 Z M 5 5 L 6 5 L 6 6 Z M 30 0 L 40 10";
  const s = j(P.parseSvgPath(d));
  const out = P.subpathsToSvg(s, 0, 0);
  ok(/^(?:[MLCQZ]|-?\d+(?:\.\d+)?)(?: (?:[MLCQZ]|-?\d+(?:\.\d+)?))*$/.test(out), "strict format: " + out);
  eq(j(P.parseSvgPath(out)), s);
  eq(P.subpathsToSvg(s, 5, 5).split(" ").slice(0, 3), ["M", "-5", "-5"], "offset applied");
});

test("svg: curved closing segment is emitted before Z", () => {
  const s = j(P.parseSvgPath("M 0 0 C 10 0 10 10 0 10 C -10 10 -10 0 0 0 Z"));
  eq(P.subpathsToSvg(s, 0, 0), "M 0 0 C 10 0 10 10 0 10 C -10 10 -10 0 0 0 Z");
});

test("bounds: exact curve extrema, not control points", () => {
  const s = j(P.parseSvgPath("M 0 0 C 0 -40 100 -40 100 0"));
  const b = j(P.subpathBounds(s));
  near(b, [0, -30, 100, 0]);
});

test("ops: NONZERO donut → add/subtract, EVENODD → add/xor", () => {
  const donut = "M 0 0 L 100 0 L 100 100 L 0 100 Z M 25 25 L 25 75 L 75 75 L 75 25 Z";
  eq(j(P.assignOps(P.parseSvgPath(donut), "NONZERO")).map((s) => s.op), ["add", "subtract"]);
  eq(j(P.assignOps(P.parseSvgPath(donut), "EVENODD")).map((s) => s.op), ["add", "xor"]);
  const same = "M 0 0 L 100 0 L 100 100 L 0 100 Z M 25 25 L 75 25 L 75 75 L 25 75 Z";
  eq(j(P.assignOps(P.parseSvgPath(same), "NONZERO")).map((s) => s.op), ["add", "add"]);
});

test("ops → winding: subtract re-orients the hole for NONZERO; xor gives EVENODD", () => {
  const ctx = { warnings: [], warned: {} };
  const same = j(P.parseSvgPath("M 0 0 L 100 0 L 100 100 L 0 100 Z M 25 25 L 75 25 L 75 75 L 25 75 Z"));
  same[0].op = "add";
  same[1].op = "subtract";
  const prep = j(P.prepareSubpaths(same, ctx));
  eq(prep.windingRule, "NONZERO");
  ok(P.signedArea(prep.subs[0]) * P.signedArea(prep.subs[1]) < 0, "hole wound the other way");
  same[1].op = "xor";
  eq(j(P.prepareSubpaths(same, ctx)).windingRule, "EVENODD");
  eq(j(P.prepareSubpaths([{ closed: false, points: [[0, 0], [5, 5]] }], ctx)).windingRule, "NONE", "open only");
});

test("arc: ellipseArcPoints hits the ellipse at segment ends", () => {
  const pts = j(P.ellipseArcPoints(50, 25, 50, 25, 0, Math.PI));
  eq(pts.length, 3);
  near(pts[0].slice(0, 2), [100, 25]);
  near(pts[1].slice(0, 2), [50, 50]);
  near(pts[2].slice(0, 2), [0, 25]);
});

test("matrix: decompose(boxMatrix) round trip, flips detected", () => {
  for (const rot of [0, 30, -45, 90, 179]) {
    const M = P.boxMatrix(10, 20, 80, 40, rot);
    const d = j(P.decompose(M, 80, 40));
    near([d.x, d.y, d.width, d.height, d.rotation], [10, 20, 80, 40, rot], 1e-6, "rot " + rot);
    ok(!d.flipped);
  }
  const flipped = j(P.decompose([[1, 0, 0], [0, -1, 50]], 100, 50));
  ok(flipped.flipped);
  near([flipped.x, flipped.y, flipped.rotation], [0, 0, 0]);
  const inv = P.mInv([[0, -1, 5], [1, 0, 7]]);
  near(j(P.mMul(inv, [[0, -1, 5], [1, 0, 7]])).flat(), [1, 0, 0, 0, 1, 0], 1e-9);
});

test("gradient read: identity transform on a 200×100 node", () => {
  const lin = j(P.gradientPoints("GRADIENT_LINEAR", [[1, 0, 0], [0, 1, 0]], [[1, 0, 0], [0, 1, 0]], 200, 100));
  near(lin.start, [0, 50]);
  near(lin.end, [200, 50]);
  const rad = j(P.gradientPoints("GRADIENT_RADIAL", [[1, 0, 0], [0, 1, 0]], [[1, 0, 0], [0, 1, 0]], 200, 100));
  near(rad.start, [100, 50]);
  near(rad.end, [200, 50]);
  near(rad.ratio, 0.5, 1e-9, "Figma's default radial on a 2:1 box is an ellipse");
});

test("gradient: start/end → gradientTransform → start/end round trips", () => {
  const cases = [
    { M: [[1, 0, 0], [0, 1, 0]], w: 100, h: 100, s: [0, 50], e: [100, 50] },
    { M: P.boxMatrix(40, 30, 200, 80, 25), w: 200, h: 80, s: [60, 10], e: [210, 140] },
    { M: [[1, 0, 300], [0, -1, 400]], w: 50, h: 120, s: [310, 390], e: [330, 300] },
  ];
  for (const c of cases) {
    for (const kind of ["linear", "radial"]) {
      const gt = j(P.gradientTransformFor(kind, c.s, c.e, c.M, c.w, c.h));
      const back = j(P.gradientPoints(kind === "linear" ? "GRADIENT_LINEAR" : "GRADIENT_RADIAL", gt, c.M, c.w, c.h));
      near(back.start, c.s, 1e-6, kind + " start");
      near(back.end, c.e, 1e-6, kind + " end");
      if (kind === "radial") near(back.ratio, 1, 1e-6, "built radials are circular");
    }
  }
});

test("gradient read: skewed Figma handles give an equivalent perpendicular gradient", () => {
  // Gradient x must agree at every point: x_g(P) from the original vs the rebuilt transform.
  const M = P.boxMatrix(0, 0, 300, 100, 0);
  const gtSkew = [[0.8, 0.6, -0.1], [-0.3, 1.4, 0.05]];
  const pts = j(P.gradientPoints("GRADIENT_LINEAR", gtSkew, M, 300, 100));
  const rebuilt = j(P.gradientTransformFor("linear", pts.start, pts.end, M, 300, 100));
  const xg = (gt, x, y) => gt[0][0] * (x / 300) + gt[0][1] * (y / 100) + gt[0][2];
  for (const [x, y] of [[0, 0], [300, 0], [150, 50], [17, 93], [260, 12]]) near(xg(rebuilt, x, y), xg(gtSkew, x, y), 1e-9);
});

test("stops: off-centre midpoint becomes an extra stop", () => {
  const out = j(P.figmaStops([{ at: 0, mid: 0.25, rgb: [0, 0, 0], opacity: 1 }, { at: 1, rgb: [255, 255, 255], opacity: 0 }]));
  eq(out.length, 3);
  near(out[1].position, 0.25);
  near([out[1].color.r, out[1].color.a], [0.5, 0.5]);
  eq(j(P.figmaStops([{ at: 0.5, rgb: [255, 0, 0] }])).length, 2, "single stop padded");
});

test("text units: letter spacing ⇄ tracking, line height, PostScript names", () => {
  eq(P.trackingFromFigma({ unit: "PIXELS", value: 1.2 }, 24), 50);
  eq(P.trackingFromFigma({ unit: "PERCENT", value: 5 }, 24), 50);
  eq(P.trackingFromFigma({ unit: "PIXELS", value: -0.48 }, 16), -30);
  eq(j(P.letterSpacingFromTracking(50)), { unit: "PERCENT", value: 5 });
  eq(j(P.letterSpacingFromTracking(-25)), { unit: "PERCENT", value: -2.5 });
  eq(P.lineHeightPx({ unit: "PERCENT", value: 150 }, 20), 30);
  eq(P.lineHeightPx({ unit: "PIXELS", value: 18 }, 20), 18);
  eq(P.lineHeightPx({ unit: "AUTO" }, 20), null);
  eq(P.postScriptName("Helvetica Neue", "Bold Italic"), "HelveticaNeue-BoldItalic");
  eq(P.titleCase("hello wORLD-wide", " "), "Hello World-Wide");
});

test("colours: Figma 0–1 ⇄ CreativeLink 0–255", () => {
  eq(j(P.rgbOf({ r: 1, g: 0.5, b: 0 })), [255, 128, 0]);
  eq(j(P.rgbOf({ r: 1.2, g: -1, b: 0.0019 })), [255, 0, 0]);
  const c = j(P.figmaRgb([255, 128, 0]));
  near([c.r, c.g, c.b], [1, 128 / 255, 0], 1e-9);
  eq(j(P.rgbOf(P.figmaRgb([12, 200, 99]))), [12, 200, 99]);
});

test("blend modes: Figma ⇄ Photoshop AM names", () => {
  eq(P.readBlend("LINEAR_BURN", false), "linearBurn");
  eq(P.readBlend("PASS_THROUGH", true), "passThrough");
  eq(P.readBlend("PASS_THROUGH", false), "normal");
  const ctx = { warnings: [], warned: {} };
  eq(P.figmaBlend("linearDodge", false, ctx), "LINEAR_DODGE");
  eq(P.figmaBlend("normal", true, ctx), "PASS_THROUGH");
  eq(P.figmaBlend("vividLight", false, ctx), "NORMAL");
  ok(ctx.warnings.length === 1 && /vividLight/.test(ctx.warnings[0]), "unknown mode warns");
});

test("png: size from IHDR", () => {
  eq(j(P.pngSize(makePng(640, 480))), { width: 640, height: 480 });
  eq(P.pngSize(new Uint8Array([1, 2, 3])), null);
});

// ---------------------------------------------------------------------------------------------
// 2. Smoke tests against the mock
// ---------------------------------------------------------------------------------------------

async function scene() {
  const env = loadPlugin(CODE, { fileName: "Poster.fig" });
  const { figma, classes } = env.mock;
  await figma.loadFontAsync({ family: "Inter", style: "Regular" });
  await figma.loadFontAsync({ family: "Inter", style: "Bold" });

  const card = figma.createFrame();
  card.name = "Card";
  card.resize(400, 300);
  card.x = 1000;
  card.y = 500;

  const add = (n, name) => {
    card.appendChild(n);
    n.name = name;
    return n;
  };
  const box = add(figma.createRectangle(), "Box");
  box.resize(100, 50);
  box.x = 20;
  box.y = 20;
  box.cornerRadius = 8;
  box.fills = [solid(1, 0, 0)];
  box.strokes = [solid(0, 0, 1)];
  box.strokeWeight = 2;
  box.effects = [{ type: "DROP_SHADOW", color: { r: 0, g: 0, b: 0, a: 0.25 }, offset: { x: 0, y: 4 }, radius: 8, spread: 0, visible: true, blendMode: "NORMAL" }];

  const oval = add(figma.createEllipse(), "Oval");
  oval.resize(80, 40);
  oval.relativeTransform = P.boxMatrix(200, 40, 80, 40, 30);
  oval.fills = [{ type: "GRADIENT_LINEAR", visible: true, opacity: 0.8, blendMode: "NORMAL", gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } }] }];

  const line = add(figma.createVector(), "Pen");
  line.relativeTransform = [[1, 0, 50], [0, 1, 200]];
  line.vectorPaths = [{ windingRule: "NONE", data: "M 0 0 L 50 50" }];
  line.strokes = [solid(0, 0.5, 0)];
  line.strokeWeight = 3;
  line.strokeCap = "ROUND";

  const text = add(figma.createText(), "Title");
  text.fontName = { family: "Inter", style: "Regular" };
  text.characters = "Hello\nworld";
  text.fontSize = 24;
  text.setRangeFontName(0, 5, { family: "Inter", style: "Bold" });
  text.setRangeFills(0, 5, [solid(1, 0, 0)]);
  text.setRangeLetterSpacing(0, 11, { unit: "PIXELS", value: 1.2 });
  text.setRangeTextDecoration(6, 11, "UNDERLINE");
  text.relativeTransform = [[1, 0, 30], [0, 1, 120]];

  const maskShape = add(figma.createRectangle(), "Window");
  maskShape.resize(60, 60);
  maskShape.x = 300;
  maskShape.y = 200;
  maskShape.isMask = true;
  maskShape.maskType = "VECTOR";
  const masked = add(figma.createRectangle(), "Behind window");
  masked.resize(100, 100);
  masked.x = 280;
  masked.y = 180;
  const maskGroup = figma.group([maskShape, masked], card);
  maskGroup.name = "Masked";

  const photo = add(figma.createRectangle(), "Photo");
  photo.resize(120, 80);
  photo.x = 10;
  photo.y = 210;
  photo.fills = [{ type: "IMAGE", visible: true, opacity: 1, blendMode: "NORMAL", imageHash: "abc", scaleMode: "FILL" }];

  const conic = add(figma.createRectangle(), "Conic");
  conic.resize(40, 40);
  conic.x = 150;
  conic.y = 150;
  conic.fills = [{ type: "GRADIENT_ANGULAR", visible: true, opacity: 1, blendMode: "NORMAL", gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: [] }];

  const noisy = add(figma.createRectangle(), "Grain");
  noisy.resize(30, 30);
  noisy.x = 350;
  noisy.y = 10;
  noisy._effects = [{ type: "NOISE", visible: true }];

  const sided = add(figma.createRectangle(), "Underlined");
  sided.resize(90, 20);
  sided.x = 250;
  sided.y = 260;
  sided.strokes = [solid(0, 0, 0)];
  sided.strokeWeight = figma.mixed;
  sided.strokeTopWeight = 0;
  sided.strokeBottomWeight = 4;

  const ghost = add(figma.createRectangle(), "Hidden");
  ghost.visible = false;

  return { ...env, card, box, oval, line, text, maskGroup, photo, conic, noisy, sided };
}

function allNodes(page) {
  const out = [];
  const walk = (n) => (n.children || []).forEach((c) => { out.push(c); walk(c); });
  walk(page);
  return out;
}

test("read layers: a selected top-level frame is the artboard and its children are sent", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const before = allNodes(page).length;
  page.selection = [s.card];
  const doc = j(await s.plugin.readDocument({ what: "layers", rasterScale: 2 }));
  eq([doc.format, doc.kind, doc.source, doc.unit, doc.mode, doc.document], ["creativelink/2", "layers", "figma", "pt", "pixel", "Poster.fig"]);
  eq(doc.artboard, { name: "Card", width: 400, height: 300, background: { type: "solid", rgb: [255, 255, 255], opacity: 1, blendMode: "normal" } });
  eq(doc.nodes.map((n) => n.name), ["Box", "Oval", "Pen", "Title", "Masked", "Photo", "Conic", "Grain", "Underlined"], "back to front, hidden skipped");
  eq(allNodes(page).length, before, "no temporary nodes left behind");
  ok(!allNodes(page).some((n) => n.name === "CreativeLink temp"));

  const [box, oval, pen, title, masked, photo, conic, grain, sided] = doc.nodes;
  // rectangle
  eq(box.kind, "shape");
  eq(box.hint, { type: "rect", x: 20, y: 20, width: 100, height: 50, radius: [8, 8, 8, 8], rotation: 0 });
  eq(box.subpaths[0].points[0].slice(0, 2), [20, 20]);
  eq(box.fills, [{ type: "solid", rgb: [255, 0, 0], opacity: 1, blendMode: "normal" }]);
  eq(box.strokes[0], { paint: { type: "solid", rgb: [0, 0, 255], opacity: 1, blendMode: "normal" }, width: 2, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "center" });
  eq(box.effects, [{ type: "dropShadow", rgb: [0, 0, 0], opacity: 0.25, blendMode: "normal", x: 0, y: 4, blur: 8, spread: 0 }]);
  // rotated ellipse with a gradient
  eq(oval.hint, { type: "ellipse", x: 200, y: 40, width: 80, height: 40, rotation: 30 });
  const M = P.boxMatrix(200, 40, 80, 40, 30);
  near(oval.fills[0].start, j(P.mApply(M, 0, 20)), 1e-3);
  near(oval.fills[0].end, j(P.mApply(M, 80, 20)), 1e-3);
  eq([oval.fills[0].gradient, oval.fills[0].opacity, oval.fills[0].stops[1].opacity], ["linear", 0.8, 0.5]);
  // open vector keeps open, absolute in the frame
  ok(!pen.subpaths[0].closed);
  eq(pen.subpaths[0].points.map((p) => p.slice(0, 2)), [[50, 200], [100, 250]]);
  eq([pen.fills.length, pen.strokes[0].cap, pen.strokes[0].width], [0, "round", 3]);
  // text
  eq(title.kind, "text");
  eq(title.text, "Hello\rworld");
  eq(title.runs.map((r) => [r.from, r.to, r.font, r.family, r.style, r.size, r.tracking, r.underline]), [
    [0, 5, "Inter-Bold", "Inter", "Bold", 24, 50, false],
    [5, 6, "Inter-Regular", "Inter", "Regular", 24, 50, false],
    [6, 11, "Inter-Regular", "Inter", "Regular", 24, 50, true],
  ]);
  eq(title.runs[0].rgb, [255, 0, 0]);
  eq(title.runs[0].leading, null);
  eq(title.frame, { type: "point", x: 30, y: 120 + 0.95 * 24 }, "point text anchored on the first baseline");
  // masks
  eq(masked.kind, "group");
  eq(masked.children.length, 1, "the mask group wraps what it clips");
  eq(masked.children[0].kind, "group");
  eq(masked.children[0].mask[0].points.map((p) => p.slice(0, 2)), [[300, 200], [360, 200], [360, 260], [300, 260]]);
  eq(masked.children[0].children[0].name, "Behind window");
  // image fill → clipped group with an image child
  eq(photo.kind, "group");
  eq(photo.mask[0].points[0].slice(0, 2), [10, 210]);
  const img = photo.children[0];
  eq([img.kind, img.ext, img.x, img.y, img.width, img.height, img.rotation], ["image", "png", 10, 210, 120, 80, 0]);
  eq(j(P.pngSize(s.mock.figma.base64Decode(img.data))), { width: 240, height: 160 }, "exported at rasterScale 2");
  // angular gradient → rendered
  eq([conic.kind, conic.children[0].kind], ["group", "image"]);
  // unsupported effect → raster
  eq([grain.kind, grain.opacity, grain.effects], ["image", 1, undefined]);
  ok(doc.warnings.some((w) => /Grain.*rasterized/.test(w)), "raster warning");
  // single-sided stroke → fill + outline
  eq(sided.kind, "group");
  eq(sided.children.map((c) => c.name), ["Underlined", "Underlined stroke"]);
  eq(sided.children[1].fills[0].rgb, [0, 0, 0]);
  eq(sided.children[1].subpaths.map((p) => p.op), ["add", "xor"]);
});

test("read layers: selection inside a frame measures from the top-level frame", async () => {
  const s = await scene();
  s.mock.page.selection = [s.oval, s.box]; // click order ≠ z order
  const doc = j(await s.plugin.readDocument({ what: "layers" }));
  eq(doc.artboard.name, "Card");
  eq(doc.nodes.map((n) => n.name), ["Box", "Oval"]);
  eq(doc.nodes[0].hint.x, 20);
});

test("read layers: a rotated container is undone, loose selection uses the selection bounds", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const tilted = figma.createFrame();
  tilted.name = "Tilted";
  tilted.resize(200, 100);
  tilted.relativeTransform = P.boxMatrix(-800, 0, 200, 100, 90);
  const kid = figma.createRectangle();
  tilted.appendChild(kid);
  kid.resize(20, 10);
  kid.x = 10;
  kid.y = 15;
  page.selection = [kid];
  let doc = j(await s.plugin.readDocument({}));
  eq(doc.nodes[0].hint, { type: "rect", x: 10, y: 15, width: 20, height: 10, radius: [0, 0, 0, 0], rotation: 0 });

  const loose = figma.createRectangle();
  loose.resize(50, 40);
  loose.x = -500;
  loose.y = -300;
  page.selection = [loose];
  doc = j(await s.plugin.readDocument({}));
  eq([doc.artboard.width, doc.artboard.height], [50, 40]);
  eq([doc.nodes[0].hint.x, doc.nodes[0].hint.y], [0, 0]);
  ok(loose.parent === page, "loose shapes are never grouped");
});

test("read layers: raster mode exports each item with effects baked in", async () => {
  const s = await scene();
  s.mock.page.selection = [s.box];
  const doc = j(await s.plugin.readDocument({ raster: true, rasterScale: 1 }));
  eq(doc.nodes.length, 1);
  const n = doc.nodes[0];
  eq([n.kind, n.x, n.y, n.width, n.height, n.opacity], ["image", 10, 10, 120, 70, 1], "render bounds include the shadow");
  s.mock.page.selection = [s.card];
  const whole = j(await s.plugin.readDocument({ raster: true }));
  eq(whole.nodes.length, 1, "a selected frame rasterizes as one image");
});

test("read: comps for underscore names and for components when asked", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const inner = figma.createFrame();
  s.card.appendChild(inner);
  inner.name = "_Badge";
  inner.resize(50, 50);
  inner.x = 100;
  inner.y = 100;
  const dot = figma.createRectangle();
  inner.appendChild(dot);
  dot.resize(10, 10);
  dot.x = 5;
  dot.y = 5;
  page.selection = [inner];
  const doc = j(await s.plugin.readDocument({}));
  const comp = doc.nodes[0];
  eq([comp.kind, comp.x, comp.y, comp.width, comp.height], ["comp", 100, 100, 50, 50]);
  eq(comp.background.rgb, [255, 255, 255]);
  eq(comp.children[0].hint.x, 5, "children in comp coordinates");
});

test("read artboard, guides and swatches", async () => {
  const s = await scene();
  const { figma, page, styles } = s.mock;
  s.card.guides = [{ axis: "X", offset: 100 }, { axis: "Y", offset: 50 }];
  page.selection = [s.box];
  const ab = j(await s.plugin.readDocument({ what: "artboard" }));
  eq([ab.kind, ab.artboard.name, ab.artboard.width], ["artboard", "Card", 400]);
  const g = j(await s.plugin.readDocument({ what: "guides" }));
  eq(g.guides, [{ orientation: "vertical", position: 100 }, { orientation: "horizontal", position: 50 }]);
  const a = figma.createPaintStyle();
  a.name = "Brand/Red";
  a.paints = [solid(0.9, 0.1, 0.1)];
  const b = figma.createPaintStyle();
  b.name = "Fade";
  b.paints = [{ type: "GRADIENT_LINEAR", visible: true }];
  const sw = j(await s.plugin.readDocument({ what: "swatches" }));
  eq(sw.swatches, [{ name: "Brand/Red", rgb: [230, 26, 26] }]);
  ok(sw.warnings.some((w) => /1 paint style is not a single solid/.test(w)));
  page.selection = [];
  await s.plugin.readDocument({ what: "artboard" }).then(() => ok(false, "should fail"), (e) => eq(e.code, "NO_SELECTION"));
});

// --- build ---------------------------------------------------------------------------------------

const PNG4 = Buffer.from(makePng(4, 4)).toString("base64");
const square = (x, y, w, h, reverse) => {
  const pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([a, b]) => [a, b, a, b, a, b]);
  return { closed: true, op: "add", points: reverse ? pts.reverse() : pts };
};

function posterDoc() {
  const hole = square(225, 25, 50, 50);
  hole.op = "subtract";
  return {
    format: "creativelink/2",
    kind: "layers",
    source: "illustrator",
    unit: "pt",
    mode: "pixel",
    document: "poster.ai",
    artboard: { name: "Poster", width: 600, height: 400, background: { type: "solid", rgb: [250, 250, 245], opacity: 1 } },
    nodes: [
      {
        kind: "shape", name: "Card", opacity: 0.9, blendMode: "multiply",
        subpaths: [square(10, 10, 100, 50)],
        hint: { type: "rect", x: 10, y: 10, width: 100, height: 50, radius: [4, 4, 4, 4], rotation: 15 },
        fills: [{ type: "gradient", gradient: "linear", start: [10, 35], end: [110, 35], stops: [{ at: 0, mid: 0.5, rgb: [255, 0, 0], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 }], opacity: 0.5, blendMode: "normal" }],
        strokes: [
          { paint: { type: "solid", rgb: [255, 0, 0], opacity: 1 }, width: 2, cap: "round", join: "round", miterLimit: 4, dashes: [4, 2], dashOffset: 0, align: "inside" },
          { paint: { type: "solid", rgb: [0, 0, 255], opacity: 1 }, width: 6, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "outside" },
        ],
        effects: [{ type: "dropShadow", rgb: [0, 0, 0], opacity: 0.5, blendMode: "multiply", x: 2, y: 3, blur: 6, spread: 1 }, { type: "layerBlur", radius: 2 }],
      },
      { kind: "shape", name: "Donut", subpaths: [square(200, 0, 100, 100), hole], fills: [{ type: "solid", rgb: [0, 128, 0], opacity: 1 }], strokes: [] },
      {
        kind: "text", name: "Headline", text: "Hi there\rLine 2",
        runs: [
          { from: 0, to: 8, font: "Inter-Bold", family: "Inter", style: "Bold", size: 20, rgb: [10, 20, 30], opacity: 1, tracking: 25, leading: null, caps: "allCaps", underline: true },
          { from: 8, to: 15, font: "Roboto-Regular", size: 14, rgb: [200, 0, 0], opacity: 0.5, tracking: 0, leading: 18, baseline: "superscript" },
        ],
        align: "center", rotation: 0, frame: { type: "point", x: 50, y: 300 },
      },
      {
        kind: "text", name: "Body", text: "Area text",
        runs: [{ from: 0, to: 9, font: "ComicSans-Regular", family: "Comic Sans", style: "Regular", size: 12, rgb: [0, 0, 0], opacity: 1 }],
        align: "justifyLeft", rotation: 10, frame: { type: "area", x: 300, y: 200, width: 150, height: 80 },
      },
      { kind: "image", name: "Logo", data: PNG4, ext: "png", x: 400, y: 10, width: 40, height: 40, rotation: 0 },
      { kind: "image", name: "Huge", data: Buffer.from(makePng(8000, 4000)).toString("base64"), ext: "png", x: 0, y: 0, width: 80, height: 40, rotation: 0 },
      {
        kind: "group", name: "Clip", opacity: 1, blendMode: "normal",
        mask: [square(0, 300, 50, 50)],
        children: [{ kind: "shape", name: "Inside", subpaths: [square(0, 290, 80, 80)], fills: [{ type: "solid", rgb: [1, 2, 3], opacity: 1 }], strokes: [] }],
      },
      {
        kind: "comp", name: "Precomp", x: 450, y: 250, width: 100, height: 100,
        background: { type: "solid", rgb: [0, 0, 0], opacity: 1 },
        children: [{ kind: "shape", name: "In comp", subpaths: [square(10, 10, 20, 20)], fills: [{ type: "solid", rgb: [255, 255, 255], opacity: 1 }], strokes: [] }],
      },
      { kind: "sequence", name: "Frames", files: ["/tmp/a.png"], data: PNG4, ext: "png", frameRate: 24, x: 500, y: 0, width: 50, height: 50 },
      { kind: "mystery", name: "???" },
    ],
    warnings: [],
  };
}

function autoAnswerDownscale(mock) {
  const orig = mock.figma.ui.postMessage;
  mock.figma.ui.postMessage = (msg) => {
    orig(msg);
    if (msg.type === "downscale") {
      ok(msg.max === 4096 && msg.bytes, "downscale request carries the bytes");
      setTimeout(() => mock.figma.ui.onmessage({ type: "ui-reply", id: msg.id, bytes: makePng(4096, 2048) }), 5);
    }
  };
}

test("build layers: new frame, every node kind, fonts awaited, one undo step", async () => {
  const s = await scene();
  const { figma, page, events, notes } = s.mock;
  autoAnswerDownscale(s.mock);
  page.selection = [];
  const res = j(await s.plugin.buildDocument(posterDoc(), {}));
  const frame = page.children[page.children.length - 1];
  eq([frame.name, frame.x, frame.y, frame.width, frame.height], ["Poster", 1500, 500, 600, 400], "placed 100 px right of the card");
  eq(j(frame.fills)[0].color, j(P.figmaRgb([250, 250, 245])));
  eq(res.document, "Poster.fig");
  eq(res.frame, "Poster");
  ok(res.created >= 14, "created " + res.created);
  ok(res.warnings.some((w) => /Comic Sans.*Inter Regular/.test(w)), "font fallback warning");
  ok(notes.some((n) => /Comic Sans/.test(n.text)), "font fallback notify");
  ok(res.warnings.some((w) => /mystery/.test(w)), "unknown kind warning");
  ok(res.warnings.some((w) => /Superscript/.test(w)), "superscript warning");
  ok(res.warnings.some((w) => /4096/.test(w)), "downscale warning");

  // one undo step after everything (async work included)
  const last = (pred) => events.map((e, i) => (pred(e) ? i : -1)).filter((i) => i >= 0).pop();
  const undo = last((e) => e[0] === "commitUndo");
  ok(undo > last((e) => e[0] === "setRange") && undo > last((e) => e[0] === "create" && e[1] !== "TEXT") - 0, "commitUndo comes last");
  ok(events.some((e) => e[0] === "scroll" && e[1][0] === frame.id), "scrolled to the new frame");
  const sel = page.selection;
  eq(sel.length, 9, "the top-level results are selected");

  const kids = frame.children;
  // 1. two stroke styles → a group of the shape and a stacked stroke copy
  const card = kids[0];
  eq([card.type, card.name, card.blendMode, card.opacity], ["GROUP", "Card", "MULTIPLY", 0.9]);
  const [rect, stroke2] = card.children;
  eq([rect.type, rect.strokeWeight, rect.strokeAlign, rect.strokeCap, rect.strokeJoin], ["RECTANGLE", 2, "INSIDE", "ROUND", "ROUND"]);
  eq(j(rect.dashPattern), [4, 2]);
  eq([stroke2.strokeWeight, stroke2.strokeAlign, j(stroke2.fills).length], [6, "OUTSIDE", 0]);
  near(j(rect.relativeTransform).flat(), j(P.boxMatrix(10, 10, 100, 50, 15)).flat(), 1e-9);
  eq(rect.topLeftRadius, 4);
  const gf = j(rect.fills)[0];
  eq([gf.type, gf.opacity], ["GRADIENT_LINEAR", 0.5]);
  const back = j(P.gradientPoints("GRADIENT_LINEAR", gf.gradientTransform, j(rect.relativeTransform), rect.width, rect.height));
  near(back.start, [10, 35], 1e-6);
  near(back.end, [110, 35], 1e-6);
  const fx = j(card.effects);
  eq(fx.map((e) => e.type), ["DROP_SHADOW", "LAYER_BLUR"]);
  eq([fx[0].blendMode, fx[0].color.a, fx[0].spread], ["MULTIPLY", 0.5, 1]);
  // 2. donut vector: NONZERO with the hole reversed, positioned despite normalisation
  const donut = kids[1];
  eq(donut.type, "VECTOR");
  const vp = j(donut.vectorPaths)[0];
  eq(vp.windingRule, "NONZERO");
  const subs = j(P.parseSvgPath(vp.data));
  ok(P.signedArea(subs[0]) * P.signedArea(subs[1]) < 0, "hole wound opposite");
  const bb = donut.absoluteBoundingBox;
  near([bb.x - frame.x, bb.y - frame.y, bb.width, bb.height], [200, 0, 100, 100], 1e-6);
  // 3. point text
  const head = kids[2];
  eq([head.type, head.characters, head.textAutoResize, head.textAlignHorizontal], ["TEXT", "Hi there\nLine 2", "WIDTH_AND_HEIGHT", "CENTER"]);
  const segs = j(head.getStyledTextSegments(["fontName", "fontSize", "letterSpacing", "lineHeight", "textCase", "textDecoration", "fills"]));
  eq(segs.map((g) => [g.start, g.end, g.fontName.family, g.fontName.style, g.fontSize]), [[0, 8, "Inter", "Bold", 20], [8, 15, "Roboto", "Regular", 14]]);
  eq([segs[0].letterSpacing, segs[0].textCase, segs[0].textDecoration], [{ unit: "PERCENT", value: 2.5 }, "UPPER", "UNDERLINE"]);
  eq([segs[1].lineHeight, segs[1].fills[0].opacity], [{ unit: "PIXELS", value: 18 }, 0.5]);
  const baseline = 0.95 * 20;
  near(j(P.mApply(j(head.relativeTransform), head.width / 2, baseline)), [50, 300], 1e-6, "baseline anchor");
  // 4. area text: rotated box, fallback font
  const body = kids[3];
  eq([body.textAutoResize, body.width, body.height, body.textAlignHorizontal], ["NONE", 150, 80, "JUSTIFIED"]);
  near(j(body.relativeTransform).flat(), j(P.boxMatrix(300, 200, 150, 80, 10)).flat(), 1e-9);
  eq(j(body.fontName), { family: "Inter", style: "Regular" });
  // 5./6. images
  const logo = kids[4];
  eq([logo.type, j(logo.fills)[0].type, j(logo.fills)[0].scaleMode, logo.width, logo.x], ["RECTANGLE", "IMAGE", "CROP", 40, 400]);
  ok(events.some((e) => e[0] === "createImage" && e[1] === 33));
  // 7. mask group: mask at the bottom, vector mask
  const clip = kids[6];
  eq([clip.type, clip.children[0].isMask, clip.children[0].maskType, clip.children[1].name], ["GROUP", true, "VECTOR", "Inside"]);
  // 8. comp → clipping frame with children in its own coordinates
  const comp = kids[7];
  eq([comp.type, comp.clipsContent, comp.x, comp.y, comp.width], ["FRAME", true, 450, 250, 100]);
  eq([comp.children[0].name, comp.children[0].absoluteBoundingBox.x - frame.x], ["In comp", 460]);
  // 9. sequence → first frame
  eq([kids[8].type, kids[8].name, j(kids[8].fills)[0].type], ["RECTANGLE", "Frames", "IMAGE"]);
  eq(kids.length, 9);
});

test("build: into a selected frame, and into an auto-layout frame without reflow", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  page.selection = [s.card];
  const before = page.children.length;
  const doc = { format: "creativelink/2", kind: "layers", artboard: { name: "X", width: 10, height: 10 }, nodes: [{ kind: "shape", name: "Dot", subpaths: [square(5, 6, 7, 8)], hint: { type: "ellipse", x: 5, y: 6, width: 7, height: 8, rotation: 0 }, fills: [], strokes: [] }] };
  await s.plugin.buildDocument(doc, {});
  eq(page.children.length, before, "no new frame");
  const dot = s.card.children[s.card.children.length - 1];
  eq([dot.type, dot.x, dot.y], ["ELLIPSE", 5, 6]);

  const auto = figma.createFrame();
  auto.layoutMode = "HORIZONTAL";
  auto.x = 3000;
  page.selection = [auto];
  const grouped = { ...doc, nodes: [{ kind: "group", name: "G", children: [doc.nodes[0], { ...doc.nodes[0], hint: { type: "rect", x: 40, y: 40, width: 5, height: 5, rotation: 0 } }] }] };
  await s.plugin.buildDocument(grouped, {});
  const g = auto.children[0];
  eq([g.type, g.layoutPositioning], ["GROUP", "ABSOLUTE"]);
  near([g.absoluteBoundingBox.x - auto.x, g.absoluteBoundingBox.y - auto.y], [5, 6], 1e-9);
});

test("build artboard, guides and swatches", async () => {
  const s = await scene();
  const { figma, page, styles } = s.mock;
  page.selection = [];
  const ab = j(await s.plugin.buildDocument({ format: "creativelink/2", kind: "artboard", artboard: { name: "Card", width: 1920, height: 1080, background: { type: "solid", rgb: [0, 0, 0], opacity: 1 } } }, {}));
  const f = page.children[page.children.length - 1];
  eq([ab.created, f.name, f.width, f.height], [1, "Card 2", 1920, 1080], "unique name");
  page.selection = [s.box];
  const g = j(await s.plugin.buildDocument({ format: "creativelink/2", kind: "guides", artboard: { name: "A", width: 1, height: 1 }, guides: [{ orientation: "vertical", position: 12 }, { orientation: "horizontal", position: 34 }] }, {}));
  eq(g.created, 2);
  eq(j(s.card.guides), [{ axis: "X", offset: 12 }, { axis: "Y", offset: 34 }], "guides go to the frame holding the selection");
  const old = figma.createPaintStyle();
  old.name = "Brand red";
  const sw = j(await s.plugin.buildDocument({ format: "creativelink/2", kind: "swatches", artboard: { name: "A", width: 1, height: 1 }, swatches: [{ name: "Brand red", rgb: [230, 40, 40] }, { name: "Ink", rgb: [10, 10, 10] }] }, {}));
  eq(sw.created, 2);
  eq(styles.map((st) => st.name), ["Brand red", "Ink"], "existing style updated, new one created");
  eq(j(styles[0].paints)[0].color, j(P.figmaRgb([230, 40, 40])));
});

test("build: creativelink/1 documents (singular fill) are upgraded", async () => {
  const s = await scene();
  s.mock.page.selection = [];
  await s.plugin.buildDocument({ format: "creativelink/1", artboard: { name: "Old", width: 50, height: 50 }, nodes: [{ kind: "shape", name: "Legacy", subpaths: [square(0, 0, 10, 10)], fill: { type: "solid", rgb: [255, 0, 0], opacity: 1 }, stroke: null }] }, {});
  const f = s.mock.page.children[s.mock.page.children.length - 1];
  eq(j(f.children[0].fills)[0].color, { r: 1, g: 0, b: 0 });
});

// ---------------------------------------------------------------------------------------------
// 3. Round trip: build a document, select the frame, read it back
// ---------------------------------------------------------------------------------------------

test("round trip: build → read keeps geometry, gradients, text anchors and runs", async () => {
  const s = await scene();
  const { page } = s.mock;
  autoAnswerDownscale(s.mock);
  page.selection = [];
  await s.plugin.buildDocument(posterDoc(), {});
  const frame = page.children[page.children.length - 1];
  page.selection = [frame];
  const doc = j(await s.plugin.readDocument({}));
  eq(doc.artboard.name, "Poster");
  const byName = Object.fromEntries(doc.nodes.map((n) => [n.name, n]));
  const card = byName.Card;
  eq(card.kind, "group");
  const rect = card.children[0];
  near([rect.hint.x, rect.hint.y, rect.hint.width, rect.hint.height, rect.hint.rotation], [10, 10, 100, 50, 15], 1e-3);
  near(rect.fills[0].start, [10, 35], 1e-3);
  near(rect.fills[0].end, [110, 35], 1e-3);
  eq(card.children[1].strokes[0].width, 6);
  const head = byName.Headline;
  near([head.frame.x, head.frame.y], [50, 300], 1e-3);
  eq(head.text, "Hi there\rLine 2");
  eq(head.runs.map((r) => [r.from, r.to, r.font, r.size, r.tracking, r.caps, r.leading]), [
    [0, 8, "Inter-Bold", 20, 25, "allCaps", null],
    [8, 15, "Roboto-Regular", 14, 0, "normal", 18],
  ]);
  const body = byName.Body;
  near([body.frame.x, body.frame.y, body.frame.width, body.frame.height, body.rotation], [300, 200, 150, 80, 10], 1e-3);
  const donut = byName.Donut;
  eq(donut.subpaths.map((p) => p.op), ["add", "subtract"]);
  const xs = donut.subpaths[1].points.map((p) => p[0]).sort((a, b) => a - b), ys = donut.subpaths[1].points.map((p) => p[1]).sort((a, b) => a - b);
  near([xs[0], xs[3], ys[0], ys[3]], [225, 275, 25, 75], 1e-6, "hole where it was");
  const clip = byName.Clip;
  eq([clip.kind, clip.children[0].kind, clip.children[0].mask.length], ["group", "group", 1]);
  eq(byName.Precomp.kind, "group", "comps come back as clipping frames (role frame)");
  eq(byName.Precomp.role, "frame");
});

test("arrows: per-vertex caps read as stroke arrows, in path order, and build back as caps", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const arrow = figma.createVector();
  s.card.appendChild(arrow);
  arrow.name = "Pointer";
  arrow.relativeTransform = [[1, 0, 100], [0, 1, 100]];
  arrow.vectorPaths = [{ windingRule: "NONE", data: "M 0 0 L 120 0" }];
  arrow.strokes = [solid(0, 0, 0)];
  arrow.strokeWeight = 2;
  arrow.strokeCap = "ROUND";
  const net = arrow.vectorNetwork;
  net.vertices[1].strokeCap = "ARROW_EQUILATERAL";
  await arrow.setVectorNetworkAsync(net);
  eq(arrow.strokeCap === figma.mixed, true, "mixed caps");
  page.selection = [arrow];
  const doc = j(await s.plugin.readDocument({}));
  const n = doc.nodes[0];
  eq(n.kind, "shape", "not outlined: " + JSON.stringify(n).slice(0, 200));
  eq(n.strokes[0].arrows, ["none", "triangle"]);
  eq(n.strokes[0].cap, "round", "the plain end's cap");
  // reversed geometry: the arrow moves to the start
  const rev = figma.createVector();
  s.card.appendChild(rev);
  rev.vectorPaths = [{ windingRule: "NONE", data: "M 120 0 L 0 0" }];
  rev.strokes = [solid(0, 0, 0)];
  rev.strokeWeight = 2;
  const net2 = rev.vectorNetwork;
  net2.vertices[0].strokeCap = "DIAMOND_FILLED";
  await rev.setVectorNetworkAsync(net2);
  page.selection = [rev];
  const d2 = j(await s.plugin.readDocument({}));
  eq(d2.nodes[0].strokes[0].arrows, ["diamond", "none"]);
  // build
  page.selection = [];
  const built = j(await s.plugin.buildDocument({
    format: "creativelink/2", kind: "layers", source: "aftereffects", unit: "pt", mode: "pixel", artboard: { name: "Arrows", width: 300, height: 200 },
    nodes: [{ kind: "shape", name: "Back", opacity: 1, blendMode: "normal", fills: [],
      subpaths: [{ closed: false, op: "add", points: [[10, 10, 10, 10, 10, 10], [200, 10, 200, 10, 200, 10]] }],
      strokes: [{ paint: { type: "solid", rgb: [0, 0, 0], opacity: 1 }, width: 3, cap: "butt", join: "miter", dashes: [], arrows: ["circle", "reverseTriangle"] }] }],
  }, {}));
  ok(built.created >= 1, "built");
  const frame = page.children[page.children.length - 1];
  const v = frame.children[0];
  eq(v.vectorNetwork.vertices.map((x) => x.strokeCap), ["CIRCLE_FILLED", "TRIANGLE_FILLED"]);
});

test("variable fonts: generated instance names pick the nearest weight style; path text becomes point text", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  page.selection = [];
  const path = { closed: false, op: "add", points: [[0, 100, 0, 100, 0, 100], [200, 100, 200, 100, 200, 100]] };
  const res = j(await s.plugin.buildDocument({
    format: "creativelink/2", kind: "layers", source: "photoshop", unit: "pt", mode: "pixel", artboard: { name: "VF", width: 300, height: 200 },
    nodes: [
      { kind: "text", name: "Heavy", text: "Hi", opacity: 1, blendMode: "normal", align: "left", rotation: 0, frame: { type: "point", x: 10, y: 40 },
        runs: [{ from: 0, to: 2, font: "Inter_650.000wght_0ital", family: "Inter", style: "Regular", size: 20, rgb: [0, 0, 0], axes: { wght: 650, ital: 0 }, axisVector: [14, 650] }] },
      { kind: "text", name: "Curve", text: "On a path", opacity: 1, blendMode: "normal", align: "center", rotation: 0, frame: { type: "path", path, start: 0, end: 200 },
        runs: [{ from: 0, to: 9, font: "Inter-Regular", family: "Inter", style: "Regular", size: 20, rgb: [0, 0, 0] }] },
    ],
  }, {}));
  const frame = page.children[page.children.length - 1];
  const [heavy, curve] = frame.children;
  eq(j(heavy.fontName), { family: "Inter", style: "Bold" }, "650 → nearest installed weight (the mock has Regular and Bold)");
  ok(res.warnings.some((w) => /can't set variable font axes/.test(w)), "axes warning");
  ok(res.warnings.some((w) => /no text on a path/.test(w)), "path text warning");
  ok(curve.characters === "On a path", "path text built");
});

// ---------------------------------------------------------------------------------------------
// 3b. parity features
// ---------------------------------------------------------------------------------------------

const lin = (stops) => ({ type: "GRADIENT_LINEAR", visible: true, opacity: 1, blendMode: "NORMAL", gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: stops });
const docOf = (nodes, name = "Doc") => ({ format: "creativelink/2", kind: "layers", source: "photoshop", unit: "pt", mode: "pixel", artboard: { name, width: 400, height: 300 }, nodes });
const lastFrame = (page) => page.children[page.children.length - 1];
const bytesOf = (mock, data) => mock.figma.base64Decode(data);

test("image fills: original bytes with fit, filters and key for Ae/Figma/dump; rendered PNG for Ps", async () => {
  const s = await scene();
  const { figma, page, addImage } = s.mock;
  const photoPng = makePng(300, 200);
  addImage("abc", photoPng);
  addImage("jpg1", makeJpeg(640, 480));
  addImage("webp1", makeWebp(64, 32));
  const add = (name, fills, x, y) => {
    const r = figma.createRectangle();
    s.card.appendChild(r);
    r.name = name;
    r.resize(100, 50);
    r.x = x;
    r.y = y;
    r.fills = fills;
    return r;
  };
  const crop = add("Cropped", [{ type: "IMAGE", visible: true, opacity: 0.8, blendMode: "NORMAL", imageHash: "jpg1", scaleMode: "CROP", imageTransform: [[0.5, 0, 0.25], [0, 0.5, 0.1]], filters: { exposure: 0.5, contrast: 0, saturation: -0.25 } }], 10, 10);
  const tile = add("Tiled", [solid(0, 0, 1), { type: "IMAGE", visible: true, opacity: 1, blendMode: "MULTIPLY", imageHash: "abc", scaleMode: "TILE", scalingFactor: 0.5 }, solid(1, 1, 0, 0.5)], 130, 10);
  const webp = add("Webp", [{ type: "IMAGE", visible: true, opacity: 1, blendMode: "NORMAL", imageHash: "webp1", scaleMode: "FIT" }], 250, 10);
  page.selection = [s.photo, crop, tile, webp];
  const before = allNodes(page).length;
  const doc = j(await s.plugin.readDocument({ target: "ae", rasterScale: 2 }));
  eq(allNodes(page).length, before, "no temporary nodes left behind");
  const by = Object.fromEntries(doc.nodes.map((n) => [n.name, n]));

  const photo = by.Photo;
  eq([photo.kind, photo.mask[0].points[0].slice(0, 2)], ["group", [10, 210]]);
  const img = photo.children[0];
  eq([img.kind, img.ext, img.x, img.y, img.width, img.height, img.rotation, img.key], ["image", "png", 10, 210, 120, 80, 0, `figma:${s.photo.id}:0`]);
  eq(img.fit, { mode: "fill", imageWidth: 300, imageHeight: 200 });
  eq(Buffer.from(bytesOf(s.mock, img.data)).equals(Buffer.from(photoPng)), true, "the original bytes, not a render");
  ok(!("filters" in img), "no filters when they're all zero");

  const c = by.Cropped.children[0];
  eq([c.ext, c.opacity, c.fit.mode, c.fit.imageWidth, c.fit.imageHeight], ["jpg", 0.8, "crop", 640, 480]);
  eq(c.fit.transform, [[0.5, 0, 0.25], [0, 0.5, 0.1]]);
  eq(c.filters, { exposure: 0.5, contrast: 0, saturation: -0.25, temperature: 0, tint: 0, highlights: 0, shadows: 0 });

  const t = by.Tiled;
  eq(t.children.map((k) => k.kind), ["shape", "image", "shape"], "plain paints around the image keep their order");
  eq(t.children[0].fills.map((f) => f.rgb), [[0, 0, 255]]);
  eq([t.children[1].fit, t.children[1].blendMode, t.children[1].key], [{ mode: "tile", imageWidth: 300, imageHeight: 200, scale: 0.5 }, "multiply", `figma:${tile.id}:1`]);
  eq(t.children[2].fills[0].opacity, 0.5);

  const w = by.Webp.children[0];
  eq([w.ext, w.fit.mode, w.fit.imageWidth], ["png", "fit", 64], "WebP is re-encoded as PNG");
  eq(j(P.pngSize(bytesOf(s.mock, w.data))), { width: 64, height: 32 });

  // Photoshop can't fit images: the visible, cropped image is rendered as before.
  const ps = j(await s.plugin.readDocument({ target: "ps", rasterScale: 2 }));
  const psImg = ps.nodes.find((n) => n.name === "Photo").children[0];
  eq([psImg.kind, psImg.fit, psImg.key], ["image", undefined, undefined]);
  eq(j(P.pngSize(bytesOf(s.mock, psImg.data))), { width: 240, height: 160 }, "rendered at rasterScale 2");
  // a missing image (hash unknown) falls back to the render too
  s.photo.fills = [{ type: "IMAGE", visible: true, opacity: 1, blendMode: "NORMAL", imageHash: "gone", scaleMode: "FILL" }];
  page.selection = [s.photo];
  const gone = j(await s.plugin.readDocument({ target: "ae", rasterScale: 1 })).nodes[0].children[0];
  eq([gone.kind, gone.fit], ["image", undefined]);
});

test("image fit: built as Figma image paints (scale mode, crop transform, tile scale, filters) and read back", async () => {
  const s = await scene();
  const { page } = s.mock;
  page.selection = [];
  const big = Buffer.from(makePng(8192, 4096)).toString("base64");
  const base = { kind: "image", opacity: 1, blendMode: "normal", data: PNG4, ext: "png", x: 10, y: 20, width: 100, height: 50, rotation: 0 };
  const nodes = [
    { ...base, name: "Fill", fit: { mode: "fill", imageWidth: 4, imageHeight: 4 }, filters: { exposure: 0.5, contrast: 0, saturation: 2, temperature: 0, tint: 0, highlights: 0, shadows: 0 } },
    { ...base, name: "Fit", fit: { mode: "fit", imageWidth: 4, imageHeight: 4 } },
    { ...base, name: "Crop", fit: { mode: "crop", imageWidth: 4, imageHeight: 4, transform: [[0.5, 0, 0.25], [0, 0.5, 0.1]] } },
    { ...base, name: "Tile", data: big, fit: { mode: "tile", imageWidth: 8192, imageHeight: 4096, scale: 0.5 } },
    { ...base, name: "Stretch", fit: { mode: "stretch", imageWidth: 4, imageHeight: 4 } },
    { ...base, name: "Plain" },
  ];
  const orig = s.mock.figma.ui.postMessage;
  s.mock.figma.ui.postMessage = (msg) => {
    orig(msg);
    if (msg.type === "downscale") setTimeout(() => s.mock.figma.ui.onmessage({ type: "ui-reply", id: msg.id, bytes: makePng(4096, 2048) }), 5);
  };
  const res = j(await s.plugin.buildDocument(docOf(nodes, "Fits"), {}));
  const frame = lastFrame(page);
  const paint = (name) => j(frame.children.find((n) => n.name === name).fills)[0];
  eq(paint("Fill"), { type: "IMAGE", imageHash: paint("Fill").imageHash, scaleMode: "FILL", filters: { exposure: 0.5, saturation: 1 } }, "filters clamped to Figma's -1…1");
  eq(paint("Fit").scaleMode, "FIT");
  eq([paint("Crop").scaleMode, paint("Crop").imageTransform], ["CROP", [[0.5, 0, 0.25], [0, 0.5, 0.1]]]);
  eq([paint("Tile").scaleMode, paint("Tile").scalingFactor], ["TILE", 1], "tile scale compensates the 2× downscale");
  eq([paint("Stretch").scaleMode, paint("Stretch").imageTransform], ["CROP", [[1, 0, 0], [0, 1, 0]]]);
  eq([paint("Plain").scaleMode, paint("Plain").imageTransform], ["CROP", [[1, 0, 0], [0, 1, 0]]], "no fit: stretched as before");
  ok(res.warnings.some((w) => /Tile.*4096/.test(w)), "downscale warning");
  // read back: the paint's settings come out as the same fit
  page.selection = [frame.children.find((n) => n.name === "Crop")];
  const back = j(await s.plugin.readDocument({ target: "ae" })).nodes[0].children[0];
  eq([back.fit.mode, back.fit.transform, back.fit.imageWidth], ["crop", [[0.5, 0, 0.25], [0, 0.5, 0.1]], 4]);
});

test("polygons and stars: live hints on read, live nodes on build, vectors when the hint disagrees", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const poly = figma.createPolygon();
  s.card.appendChild(poly);
  poly.name = "Hex";
  poly.resize(100, 80);
  poly.pointCount = 6;
  poly.relativeTransform = P.boxMatrix(20, 30, 100, 80, 20);
  const star = figma.createStar();
  s.card.appendChild(star);
  star.name = "Star";
  star.resize(60, 60);
  star.innerRadius = 0.5;
  star.cornerRadius = 3;
  star.x = 200;
  star.y = 100;
  const flipped = figma.createPolygon();
  s.card.appendChild(flipped);
  flipped.name = "Down";
  flipped.resize(40, 40);
  flipped.relativeTransform = [[1, 0, 300], [0, -1, 240]];
  page.selection = [poly, star, flipped];
  const doc = j(await s.plugin.readDocument({ target: "ae" }));
  const [hex, st, down] = doc.nodes;
  eq(hex.hint, { type: "polygon", x: 20, y: 30, width: 100, height: 80, points: 6, radius: 0, rotation: 20 });
  eq(st.hint, { type: "star", x: 200, y: 100, width: 60, height: 60, points: 5, innerRatio: 0.5, radius: 3, rotation: 0 });
  eq([down.hint.type, down.hint.x, down.hint.y, down.hint.rotation], ["polygon", 300, 200, 180], "a mirrored polygon is the same polygon turned 180°");
  // the hint describes the same corners as the subpaths
  for (const n of [hex, st, down]) {
    const pts = j(P.polyHintPoints(n.hint));
    const sp = n.subpaths[0].points.map((p) => p.slice(0, 2));
    eq(sp.length, pts.length, n.name + " corner count");
    // the same corners (a mirror reverses their order)
    sp.forEach((p, i) => ok(pts.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3), n.name + " corner " + i + " " + JSON.stringify(p)));
  }
  // build: live nodes, positioned like the source
  page.selection = [];
  const res = j(await s.plugin.buildDocument(docOf([hex, st, down, { ...hex, name: "Liar", hint: { ...hex.hint, width: 300 } }], "Polys"), {}));
  const kids = lastFrame(page).children;
  eq(kids.map((k) => k.type), ["POLYGON", "STAR", "POLYGON", "VECTOR"], "a hint that disagrees with the subpaths falls back to a vector");
  eq([kids[0].pointCount, kids[1].pointCount, kids[1].innerRadius, kids[1].cornerRadius], [6, 5, 0.5, 3]);
  near(j(kids[0].relativeTransform).flat(), j(P.boxMatrix(20, 30, 100, 80, 20)).flat(), 1e-9);
  near(j(kids[2].relativeTransform).flat(), j(P.boxMatrix(300, 200, 40, 40, 180)).flat(), 1e-9);
  eq(res.warnings.filter((w) => /polygon|star/i.test(w)), []);
});

test("booleans: live operands for Ae/Ai/Figma, nested booleans, Figma ops in child order; flattened for Ps", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const mk = (fn, x, y, w, h) => {
    const n = fn();
    s.card.appendChild(n);
    n.resize(w, h);
    n.x = x;
    n.y = y;
    return n;
  };
  const base = mk(() => figma.createRectangle(), 10, 10, 100, 100);
  base.name = "Base";
  const hole = mk(() => figma.createEllipse(), 30, 30, 40, 40);
  hole.name = "Hole";
  const cut = figma.subtract([base, hole], s.card);
  cut.name = "Cut";
  cut.fills = [solid(1, 0, 0)];
  const a = mk(() => figma.createRectangle(), 200, 10, 50, 50);
  const b = mk(() => figma.createRectangle(), 220, 30, 50, 50);
  const inner = figma.intersect([a, b], s.card);
  inner.name = "Overlap";
  const c = mk(() => figma.createEllipse(), 260, 60, 30, 30);
  const outer = figma.exclude([inner, c], s.card);
  outer.name = "Outer";
  outer.fills = [solid(0, 0, 1)];
  outer.strokes = [solid(0, 0, 0)];
  outer.strokeWeight = 2;
  page.selection = [cut, outer];
  const doc = j(await s.plugin.readDocument({ target: "ae" }));
  const [rc, ro] = doc.nodes;
  eq([rc.kind, rc.fills[0].rgb, rc.boolean.op], ["shape", [255, 0, 0], "subtract"]);
  ok(rc.subpaths.length >= 2, "flattened result kept");
  eq(rc.boolean.operands.map((o) => [o.kind, o.name, o.hint && o.hint.type, o.fills.length, o.strokes.length]), [["shape", "Base", "rect", 0, 0], ["shape", "Hole", "ellipse", 0, 0]], "bottom child first, paints ignored");
  eq(rc.boolean.operands[1].hint, { type: "ellipse", x: 30, y: 30, width: 40, height: 40, rotation: 0 });
  eq(ro.boolean.op, "xor");
  eq(ro.boolean.operands[0].boolean.op, "intersect", "nested boolean");
  eq(ro.boolean.operands[0].boolean.operands.length, 2);
  eq(ro.strokes[0].width, 2);
  for (const target of ["ai", "figma"]) ok(j(await s.plugin.readDocument({ target })).nodes[0].boolean, target + " gets live booleans");
  const ps = j(await s.plugin.readDocument({ target: "ps" }));
  ok(!ps.nodes[0].boolean && ps.nodes[0].subpaths.length >= 2, "Ps gets the flattened subpaths only");

  // build: figma.subtract/exclude of the operands, painted by the boolean
  page.selection = [];
  const res = j(await s.plugin.buildDocument(docOf([rc, ro, { ...rc, name: "Lonely", boolean: { op: "add", operands: [rc.boolean.operands[0]] } }], "Bools"), {}));
  const kids = lastFrame(page).children;
  eq(kids.map((k) => [k.type, k.name]), [["BOOLEAN_OPERATION", "Cut"], ["BOOLEAN_OPERATION", "Outer"], ["VECTOR", "Lonely"]]);
  eq([kids[0].booleanOperation, kids[0].children.map((k) => [k.type, k.name])], ["SUBTRACT", [["RECTANGLE", "Base"], ["ELLIPSE", "Hole"]]]);
  eq(j(kids[0].fills)[0].color, { r: 1, g: 0, b: 0 });
  near([kids[0].children[1].x, kids[0].children[1].y], [30, 30], 1e-9, "operands stay where they were");
  eq([kids[1].booleanOperation, kids[1].children[0].type, kids[1].children[0].booleanOperation], ["EXCLUDE", "BOOLEAN_OPERATION", "INTERSECT"]);
  eq([kids[1].strokeWeight, j(kids[1].strokes)[0].color], [2, { r: 0, g: 0, b: 0 }]);
  eq(res.warnings.filter((w) => /boolean/i.test(w)), [], "a one-operand boolean quietly uses its subpaths");
});

test("masks: luminance, non-shape and VISIBLE masks become mattes; plain shape masks stay vector clips", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const masked = (maskNode, name) => {
    s.card.appendChild(maskNode);
    maskNode.isMask = true;
    const content = figma.createRectangle();
    s.card.appendChild(content);
    content.name = name + " content";
    content.resize(80, 80);
    content.x = 20;
    content.y = 20;
    const g = figma.group([maskNode, content], s.card);
    g.name = name;
    return g;
  };
  const lumaRect = figma.createRectangle();
  lumaRect.name = "Luma";
  lumaRect.resize(50, 50);
  lumaRect.fills = [lin([{ position: 0, color: { r: 0, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 1, g: 1, b: 1, a: 1 } }])];
  lumaRect.maskType = "LUMINANCE";
  const g1 = masked(lumaRect, "G1");
  const txt = figma.createText();
  txt.fontName = { family: "Inter", style: "Regular" };
  txt.characters = "MASK";
  txt.name = "Text mask";
  const g2 = masked(txt, "G2");
  const vis = figma.createEllipse();
  vis.name = "Logo VISIBLE";
  vis.resize(40, 40);
  const g3 = masked(vis, "G3");
  const fade = figma.createRectangle();
  fade.name = "Fade";
  fade.resize(40, 40);
  fade.fills = [solid(0, 0, 0, 0.5)];
  const g4 = masked(fade, "G4");
  const plain = figma.createRectangle();
  plain.name = "Plain";
  plain.resize(40, 40);
  const g5 = masked(plain, "G5");
  page.selection = [g1, g2, g3, g4, g5];

  const doc = j(await s.plugin.readDocument({ target: "ae" }));
  const inner = doc.nodes.map((g) => g.children[0]);
  eq(inner.map((g) => (g.matte ? g.matte.type + (g.matte.visible ? "+visible" : "") : g.mask ? "vector" : "?")), ["luma", "alpha", "alpha+visible", "alpha", "vector"]);
  eq([inner[0].matte.node.kind, inner[0].matte.node.name, inner[0].matte.node.fills[0].type, inner[0].matte.inverted], ["shape", "Luma", "gradient", false]);
  eq(inner[1].matte.node.kind, "text", "text mattes stay text");
  eq(inner[0].children.map((c) => c.name), ["G1 content"]);
  eq(doc.warnings.filter((w) => /mask/i.test(w)), [], "nothing lost, nothing to warn about");
  // Illustrator can't take mattes: vector clips, with the old warnings
  const ai = j(await s.plugin.readDocument({ target: "ai" }));
  eq(ai.nodes.map((g) => !!g.children[0].mask && !g.children[0].matte), [true, true, true, true, true]);
  ok(ai.warnings.some((w) => /Luminance mask .Luma. was sent as a vector mask/.test(w)), "luma warning for Ai");

  // build: mask layers with the matte's type, a visible copy below, both clips nested
  page.selection = [];
  const shape = (name, x) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths: [square(x, 0, 50, 50)], fills: [{ type: "solid", rgb: [255, 255, 255], opacity: 1 }], strokes: [] });
  const res = j(await s.plugin.buildDocument(docOf([
    { kind: "group", name: "Luma", opacity: 1, blendMode: "normal", matte: { node: shape("M1", 0), type: "luma", inverted: true, visible: false }, children: [shape("C1", 0)] },
    { kind: "group", name: "Shown", opacity: 0.5, blendMode: "normal", matte: { node: shape("M2", 100), type: "alpha", inverted: false, visible: true }, children: [shape("C2", 100)] },
    { kind: "group", name: "Both", opacity: 1, blendMode: "normal", mask: [square(200, 0, 30, 30)], matte: { node: shape("M3", 200), type: "alpha" }, children: [shape("C3", 200)] },
  ], "Mattes"), {}));
  const kids = lastFrame(page).children;
  const [luma, shown, both] = kids;
  eq(luma.children.map((c) => [c.name, c.isMask, c.isMask ? c.maskType : null]), [["M1", true, "LUMINANCE"], ["C1", false, null]]);
  ok(res.warnings.some((w) => /inverted/.test(w)), "inverted matte warning");
  eq(shown.children.map((c) => [c.name, c.isMask]), [["M2 (visible)", false], ["M2", true], ["C2", false]]);
  eq(shown.opacity, 0.5);
  eq([both.children[0].isMask, both.children[0].maskType, both.children[1].type, both.children[1].children[0].maskType], [true, "VECTOR", "GROUP", "ALPHA"]);
});

test("text: strokes and gradient fills, read and built", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const mk = (name, chars) => {
    const t = figma.createText();
    s.card.appendChild(t);
    t.name = name;
    t.fontName = { family: "Inter", style: "Regular" };
    t.characters = chars;
    t.fontSize = 20;
    return t;
  };
  const out = mk("Outlined", "Out");
  out.strokes = [solid(1, 0, 0)];
  out.strokeWeight = 2;
  out.strokeAlign = "OUTSIDE";
  const ctr = mk("Centred", "Mid");
  ctr.strokes = [solid(0, 0, 1, 0.5)];
  ctr.strokeWeight = 3;
  ctr.strokeAlign = "CENTER";
  const grad = mk("Rainbow", "Grad");
  grad.fills = [lin([{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } }])];
  page.selection = [out, ctr, grad];
  const doc = j(await s.plugin.readDocument({ target: "ae" }));
  const [o, c, g] = doc.nodes;
  eq(o.runs[0].stroke, { rgb: [255, 0, 0], opacity: 1, width: 4, overFill: false }, "outside = a centred stroke twice as wide, under the fill");
  eq(c.runs[0].stroke, { rgb: [0, 0, 255], opacity: 0.5, width: 3, overFill: true });
  eq([g.fills.length, g.fills[0].type, g.fills[0].gradient, g.runs[0].rgb], [1, "gradient", "linear", [255, 0, 0]]);
  near(g.fills[0].start, [grad.x, grad.y + grad.height / 2], 1e-6);
  eq(doc.warnings.filter((w) => /stroke|gradient/.test(w)), [], "no 'dropped' warnings any more");

  page.selection = [];
  await s.plugin.buildDocument(docOf([o, c, g], "Texts"), {});
  const [bo, bc, bg] = lastFrame(page).children;
  eq([bo.strokeWeight, bo.strokeAlign, j(bo.strokes)[0].color], [2, "OUTSIDE", { r: 1, g: 0, b: 0 }]);
  eq([bc.strokeWeight, bc.strokeAlign, j(bc.strokes)[0].opacity], [3, "CENTER", 0.5]);
  const gf = j(bg.fills)[0];
  eq(gf.type, "GRADIENT_LINEAR");
  const back = j(P.gradientPoints("GRADIENT_LINEAR", gf.gradientTransform, j(bg.relativeTransform), bg.width, bg.height));
  near(back.start, g.fills[0].start, 1e-6);
  near(back.end, g.fills[0].end, 1e-6);
});

test("components: instances carry their main component, every text override and main-component text ids", async () => {
  const s = await scene();
  const { figma, page } = s.mock;
  const comp = figma.createComponent();
  comp.name = "Button";
  comp.resize(120, 40);
  comp.x = -500;
  const label = figma.createText();
  comp.appendChild(label);
  label.fontName = { family: "Inter", style: "Regular" };
  label.characters = "Label";
  label.name = "Label";
  const sub = figma.createText();
  comp.appendChild(sub);
  sub.fontName = { family: "Inter", style: "Regular" };
  sub.characters = "Sub";
  sub.name = "Sub";
  sub.y = 20;
  const inst = comp.createInstance();
  s.card.appendChild(inst);
  inst.x = 50;
  inst.y = 60;
  const [iLabel, iSub] = inst.children;
  eq(iLabel.id, `I${inst.id};${label.id}`, "mock sublayer ids look like Figma's");
  iLabel.characters = "Buy\nnow";
  iSub.characters = "Today";
  page.selection = [inst];

  const doc = j(await s.plugin.readDocument({ target: "ae", comps: true }));
  const c = doc.nodes[0];
  eq([c.kind, c.x, c.y, c.width, c.height], ["comp", 50, 60, 120, 40]);
  eq(c.component, { main: comp.id, name: "Button" });
  eq(c.overrides, [{ id: label.id, text: "Buy\rnow" }, { id: sub.id, text: "Today" }], "all overrides, not just the first");
  eq(c.children.filter((k) => k.kind === "text").map((k) => [k.id, k.text]), [[label.id, "Buy\rnow"], [sub.id, "Today"]]);
  // without comps the instance is a group and keeps Figma's ids
  const plain = j(await s.plugin.readDocument({ target: "ae" })).nodes[0];
  eq([plain.kind, plain.role, plain.children.find((k) => k.kind === "text").id], ["group", "instance", iLabel.id]);
  // the main component itself, and a variant of a component set
  const set = new s.mock.classes.FrameNode("COMPONENT_SET");
  page.appendChild(set);
  set.name = "Chip";
  const variant = figma.createComponent();
  set.appendChild(variant);
  variant.name = "State=On";
  const vi = variant.createInstance();
  s.card.appendChild(vi);
  page.selection = [vi];
  eq(j(await s.plugin.readDocument({ comps: true })).nodes[0].component, { main: variant.id, name: "Chip/State=On" });
  const holder = figma.createFrame();
  holder.appendChild(comp);
  page.selection = [comp];
  const main = j(await s.plugin.readDocument({ comps: true })).nodes[0];
  eq([main.kind, main.component, main.overrides, main.children.find((k) => k.name === "Label").id], ["comp", { main: comp.id, name: "Button" }, undefined, label.id]);
  // comps also turns nested frames into comps ("Figma frames to Ae precomps")
  const nested = figma.createFrame();
  s.card.appendChild(nested);
  nested.name = "Panel";
  nested.resize(30, 30);
  page.selection = [nested];
  eq(j(await s.plugin.readDocument({ comps: true })).nodes[0].kind, "comp");
  eq(j(await s.plugin.readDocument({})).nodes[0].kind, "group");
  // a missing main component: still a comp, with a warning
  inst._main = null;
  page.selection = [inst];
  const lost = j(await s.plugin.readDocument({ comps: true }));
  eq([lost.nodes[0].kind, lost.nodes[0].component], ["comp", undefined]);
  ok(lost.warnings.some((w) => /main component .* is missing/.test(w)));
});

test("components: nested instance ids map to the main component's own ids", () => {
  eq(P.mainNodeId("I1:2;3:4", "1:2"), "3:4");
  eq(P.mainNodeId("I1:2;5:6;3:4", "1:2"), "I5:6;3:4", "text inside a nested instance");
  eq(P.mainNodeId("I1:2;5:6;3:4", "I1:2;5:6"), "3:4", "relative to a nested instance comp");
  eq(P.mainNodeId("9:9", "1:2"), "9:9", "not a sublayer of this instance");
});

test("flatten: one image of the whole selection, the user's nodes untouched", async () => {
  const s = await scene();
  const { page, events } = s.mock;
  page.selection = [s.box, s.oval, s.line];
  const before = allNodes(page).map((n) => n.id + ":" + (n.parent && n.parent.id)).join(",");
  const doc = j(await s.plugin.readDocument({ raster: true, flatten: true, rasterScale: 1 }));
  eq(doc.nodes.length, 1);
  const n = doc.nodes[0];
  eq([n.kind, n.name, n.opacity], ["image", "Box_Oval_Pen", 1]);
  const right = 200 + 40 + (40 * Math.cos(Math.PI / 6) + 20 * Math.sin(Math.PI / 6));
  near([n.x, n.y], [10, 10], 1e-6, "from the shadow of Box");
  near(n.x + n.width, right, 1e-3, "to the right of the rotated oval");
  eq(allNodes(page).map((x) => x.id + ":" + (x.parent && x.parent.id)).join(","), before, "nothing regrouped or left behind");
  eq(events.filter((e) => e[0] === "export").length, 1, "a single export");
  // without flatten: one image per item
  eq(j(await s.plugin.readDocument({ raster: true })).nodes.length, 3);
});

test("build: adjustments skipped, glows as shadows, other styles warned, kerning and direction ignored silently", async () => {
  const s = await scene();
  const { page } = s.mock;
  page.selection = [];
  const res = j(await s.plugin.buildDocument(docOf([
    { kind: "adjustment", name: "Levels 1", opacity: 1, blendMode: "normal", adjustment: { type: "levels", inputBlack: 10 } },
    {
      kind: "shape", name: "Glowing", opacity: 1, blendMode: "normal", subpaths: [square(0, 0, 50, 50)], fills: [{ type: "solid", rgb: [0, 0, 0], opacity: 1 }], strokes: [],
      effects: [
        { type: "outerGlow", rgb: [255, 255, 0], opacity: 0.6, blendMode: "screen", size: 10, spread: 20, range: 50, technique: "softer" },
        { type: "innerGlow", rgb: [0, 255, 0], opacity: 0.4, blendMode: "normal", size: 8, choke: 50, source: "edge" },
        { type: "bevel", style: "innerBevel", size: 5 },
        { type: "satin", rgb: [0, 0, 0], opacity: 0.5 },
      ],
    },
    {
      kind: "text", name: "RTL", text: "abc", align: "right", direction: "rtl", rotation: 0, frame: { type: "point", x: 10, y: 100 },
      runs: [{ from: 0, to: 3, font: "Inter-Regular", family: "Inter", style: "Regular", size: 12, rgb: [0, 0, 0], kerning: "optical", kern: 40 }],
    },
  ], "Styles"), {}));
  const kids = lastFrame(page).children;
  eq(kids.map((k) => k.name), ["Glowing", "RTL"], "the adjustment layer was skipped");
  ok(res.warnings.some((w) => /adjustment layers.*Levels 1.*levels/.test(w)), "adjustment warning");
  const fx = j(kids[0].effects);
  eq(fx.map((e) => [e.type, e.offset.x, e.offset.y, e.blendMode]), [["DROP_SHADOW", 0, 0, "SCREEN"], ["INNER_SHADOW", 0, 0, "NORMAL"]]);
  near([fx[0].radius, fx[0].spread, fx[0].color.a, fx[1].radius, fx[1].spread], [8, 2, 0.6, 4, 4]);
  ok(res.warnings.some((w) => /bevel/.test(w)) && res.warnings.some((w) => /satin/.test(w)), "other styles warn");
  eq(res.warnings.filter((w) => /kern|direction|rtl/i.test(w)), [], "kerning, kern and direction are ignored silently");
});

test("settings: the plugin window's settings live in clientStorage and come back with init", async () => {
  const s = await scene();
  const { figma, uiOut, storage } = s.mock;
  await figma.ui.onmessage({ type: "settings", settings: { groupMode: "single", comps: true, scale: 3, switch: false, flatten: true } });
  eq(j(storage.get("creativelink.settings")), { groupMode: "single", comps: true, scale: 3, switch: false, flatten: true });
  await figma.ui.onmessage({ type: "ready" });
  const init = uiOut.filter((m) => m.type === "init").pop();
  eq(j(init.settings), { groupMode: "single", comps: true, scale: 3, switch: false, flatten: true });
  const fresh = loadPlugin(CODE);
  await fresh.mock.figma.ui.onmessage({ type: "ready" });
  eq(j(fresh.mock.uiOut.filter((m) => m.type === "init").pop().settings), {}, "nothing stored yet: empty settings, the UI fills in defaults");
});

// ---------------------------------------------------------------------------------------------
// 4. Dispatch through figma.ui.onmessage
// ---------------------------------------------------------------------------------------------

test("dispatch: ready → init, requests answered in order, errors reported", async () => {
  const s = await scene();
  const { figma, page, uiOut, notes } = s.mock;
  const send = (m) => figma.ui.onmessage(m);
  send({ type: "ready" });
  const init = uiOut.filter((m) => m.type === "init").pop();
  eq([init.name, init.version], ["Poster.fig", "1.0.3"]);

  page.selection = [];
  await send({ type: "request", id: "r1", op: "read", args: { what: "layers" } });
  let res = uiOut.filter((m) => m.type === "response").pop();
  eq(j(res), { type: "response", id: "r1", ok: false, error: { code: "NO_SELECTION", message: "Select something in Figma first." } });
  ok(notes.some((n) => n.error && /Select something/.test(n.text)), "error toast");

  page.selection = [s.box];
  const p1 = send({ type: "request", id: "r2", op: "read", args: { what: "layers" } });
  const p2 = send({ type: "request", id: "r3", op: "build", doc: { format: "creativelink/2", kind: "layers", artboard: { name: "In", width: 10, height: 10 }, nodes: [] }, quiet: true });
  const p3 = send({ type: "request", id: "r4", op: "explode" });
  await Promise.all([p1, p2, p3]);
  const answers = uiOut.filter((m) => m.type === "response").slice(-3);
  eq(answers.map((a) => [a.id, a.ok]), [["r2", true], ["r3", true], ["r4", false]]);
  eq(answers[0].result.nodes[0].name, "Box");
  eq(answers[2].error.code, "BAD_REQUEST");
  ok(uiOut.some((m) => m.type === "log" && /Read 1 layer/.test(m.text)));

  const before = notes.length;
  await send({ type: "request", id: "r5", op: "build", doc: { format: "creativelink/2", kind: "layers", artboard: { name: "In", width: 10, height: 10 }, nodes: [] } });
  ok(notes.length === before + 1 && /Created 0 layers/.test(notes[notes.length - 1].text), "build toast when not quiet");
  send({ type: "notify", text: "Sent 3 layers to After Effects" });
  eq(notes[notes.length - 1].text, "Sent 3 layers to After Effects");
});

// ---------------------------------------------------------------------------------------------

for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`  ok  ${t.name}`);
  } catch (e) {
    failures.push(t.name);
    console.log(`  FAIL ${t.name}\n    ${String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n    ")}`);
  }
}
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
