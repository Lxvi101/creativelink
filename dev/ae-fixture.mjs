// Writes a creativelink/2 test document that exercises the After Effects builder:
// hints (rounded/rotated rect, ellipse), multiple fills/strokes, inside/outside strokes, gradient
// strokes and radial fills with stop opacity, xor/intersect/mixed subpath ops, nested groups with
// opacity and a mask, area text with styled runs, a comp node, effects and blend modes.
// usage: node dev/ae-fixture.mjs out.json
import { writeFileSync } from "node:fs";

const K = 0.5522847498;
const pt = (x, y) => [x, y, x, y, x, y];

function rot(p, cx, cy, deg) {
  const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  const f = (x, y) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  const a = f(p[0], p[1]), i = f(p[2], p[3]), o = f(p[4], p[5]);
  return [...a, ...i, ...o];
}

function rectPath(x, y, w, h, r = 0, deg = 0) {
  let pts;
  if (!r) pts = [pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)];
  else {
    const k = r * K, x1 = x + w, y1 = y + h;
    pts = [
      [x + r, y, x + r - k, y, x + r, y], [x1 - r, y, x1 - r, y, x1 - r + k, y],
      [x1, y + r, x1, y + r - k, x1, y + r], [x1, y1 - r, x1, y1 - r, x1, y1 - r + k],
      [x1 - r, y1, x1 - r + k, y1, x1 - r, y1], [x + r, y1, x + r, y1, x + r - k, y1],
      [x, y1 - r, x, y1 - r + k, x, y1 - r], [x, y + r, x, y + r, x, y + r - k],
    ];
  }
  if (deg) pts = pts.map((p) => rot(p, x + w / 2, y + h / 2, deg));
  return { closed: true, op: "add", points: pts };
}

function ellipsePath(x, y, w, h) {
  const cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2, kx = rx * K, ky = ry * K;
  return {
    closed: true, op: "add",
    points: [
      [cx, y, cx - kx, y, cx + kx, y], [x + w, cy, x + w, cy - ky, x + w, cy + ky],
      [cx, y + h, cx + kx, y + h, cx - kx, y + h], [x, cy, x, cy + ky, x, cy - ky],
    ],
  };
}

const op = (sp, o) => ({ ...sp, op: o });
const solid = (rgb, opacity = 1, blendMode = "normal") => ({ type: "solid", rgb, opacity, blendMode });
const stroke = (paint, width, extra = {}) => ({ paint, width, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "center", ...extra });
const shape = (name, subpaths, fills, strokes = [], extra = {}) => ({ kind: "shape", name, opacity: 1, blendMode: "normal", subpaths, fills, strokes, ...extra });
const run = (from, to, extra = {}) => ({ from, to, font: "Helvetica", size: 20, rgb: [30, 30, 30], opacity: 1, tracking: 0, leading: null, baselineShift: 0, hScale: 100, vScale: 100, caps: "normal", baseline: "normal", ...extra });

const nodes = [
  shape("Rounded rect", [rectPath(20, 20, 160, 100, 16)], [solid([220, 40, 40]), solid([40, 40, 220], 0.3, "multiply")],
    [stroke(solid([0, 0, 0]), 8, { align: "inside" }), stroke(solid([255, 255, 255]), 2, { dashes: [6, 4], cap: "round" })],
    { hint: { type: "rect", x: 20, y: 20, width: 160, height: 100, radius: [16, 16, 16, 16], rotation: 0 } }),
  shape("Rotated rect", [rectPath(220, 40, 120, 60, 0, 30)], [solid([40, 180, 90])],
    [stroke({ type: "gradient", gradient: "linear", start: [220, 70], end: [340, 70], stops: [{ at: 0, mid: 0.5, rgb: [255, 0, 0], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 }] }, 6, { join: "bevel" })],
    { hint: { type: "rect", x: 220, y: 40, width: 120, height: 60, radius: [0, 0, 0, 0], rotation: 30 } }),
  shape("Ellipse", [ellipsePath(380, 20, 140, 100)],
    [{ type: "gradient", gradient: "radial", start: [450, 70], end: [520, 70], stops: [{ at: 0, mid: 0.5, rgb: [255, 255, 0], opacity: 1 }, { at: 0.5, mid: 0.5, rgb: [255, 0, 128], opacity: 0.5 }, { at: 1, mid: 0.5, rgb: [0, 0, 128], opacity: 1 }] }],
    [], { hint: { type: "ellipse", x: 380, y: 20, width: 140, height: 100, rotation: 0 } }),
  shape("Xor", [rectPath(560, 20, 80, 80), op(rectPath(600, 60, 80, 80), "xor")], [solid([130, 60, 200])]),
  shape("Intersect", [ellipsePath(20, 160, 100, 100), op(ellipsePath(70, 160, 100, 100), "intersect")], [solid([255, 140, 0])]),
  shape("Mixed ops", [rectPath(200, 160, 120, 120), op(rectPath(230, 190, 60, 60), "subtract"), op(ellipsePath(270, 230, 70, 70), "add")], [solid([0, 150, 200])]),
  {
    kind: "group", name: "Card", opacity: 0.5, blendMode: "normal",
    mask: [rectPath(360, 160, 200, 140, 24)],
    children: [
      shape("Card bg", [rectPath(340, 150, 240, 160)], [solid([250, 220, 120])]),
      {
        kind: "group", name: "Inner", opacity: 0.8, blendMode: "normal",
        children: [
          shape("Dot A", [ellipsePath(380, 180, 60, 60)], [solid([200, 0, 0])]),
          shape("Dot B", [ellipsePath(520, 260, 80, 80)], [solid([0, 0, 200])]),
        ],
      },
      { kind: "text", name: "Card title", opacity: 1, blendMode: "normal", text: "Card", runs: [run(0, 4, { size: 28, font: "Helvetica-Bold" })], align: "left", rotation: 0, frame: { type: "point", x: 460, y: 220 } },
    ],
  },
  {
    kind: "text", name: "Area text", opacity: 1, blendMode: "normal", text: "Area text with STYLE\rSecond paragraph",
    runs: [run(0, 10), run(10, 15, { rgb: [200, 0, 100], caps: "smallCaps" }), run(15, 20, { baseline: "superscript", size: 20 }), run(20, 37, { tracking: 50, font: "Helvetica-Bold" })],
    align: "center", rotation: 0, frame: { type: "area", x: 20, y: 320, width: 220, height: 80 },
  },
  {
    kind: "comp", name: "Badge", opacity: 1, blendMode: "normal", x: 600, y: 320, width: 160, height: 120,
    background: solid([30, 30, 60]),
    children: [
      shape("Badge dot", [ellipsePath(20, 20, 80, 80)], [solid([255, 200, 0])], [], { hint: { type: "ellipse", x: 20, y: 20, width: 80, height: 80, rotation: 0 } }),
      { kind: "text", name: "Badge label", opacity: 1, blendMode: "normal", text: "AE", runs: [run(0, 2, { size: 30, rgb: [255, 255, 255] })], align: "left", rotation: 0, frame: { type: "point", x: 105, y: 70 } },
    ],
  },
  shape("Shadowed", [rectPath(270, 330, 80, 60)], [solid([255, 255, 255])], [], { effects: [{ type: "dropShadow", rgb: [0, 0, 0], opacity: 0.6, blendMode: "multiply", x: 4, y: 6, blur: 6, spread: 0 }] }),
  shape("Blurred", [ellipsePath(380, 330, 70, 70)], [solid([0, 200, 120])], [], { effects: [{ type: "layerBlur", radius: 4 }] }),
  shape("Inner shadowed", [rectPath(480, 330, 90, 60)], [solid([240, 240, 240])], [], { effects: [{ type: "innerShadow", rgb: [0, 0, 0], opacity: 0.8, blendMode: "multiply", x: 0, y: 4, blur: 6, spread: 0 }] }),
  shape("Screen dot", [ellipsePath(680, 180, 90, 90)], [solid([0, 120, 255])], [], { blendMode: "screen", opacity: 0.9 }),
  {
    // shapes only: one shape layer with --merge
    kind: "group", name: "Logo", opacity: 1, blendMode: "normal",
    mask: [rectPath(600, 110, 180, 60)],
    children: [
      shape("Logo ring", [ellipsePath(610, 100, 70, 70)], [], [stroke(solid([20, 20, 20]), 5)]),
      {
        kind: "group", name: "Logo inner", opacity: 0.6, blendMode: "normal",
        children: [
          shape("Logo dot 1", [ellipsePath(700, 120, 30, 30)], [solid([255, 0, 90])]),
          shape("Logo dot 2", [rectPath(740, 120, 30, 30, 0, 45)], [solid([90, 0, 255])], [], { hint: { type: "rect", x: 740, y: 120, width: 30, height: 30, radius: [0, 0, 0, 0], rotation: 45 } }),
        ],
      },
    ],
  },
];

const doc = {
  format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", document: "ae-fixture",
  artboard: { name: "AE fixture", width: 800, height: 460, background: solid([255, 255, 255]), frameRate: 30, duration: 10 },
  warnings: [], nodes,
};
writeFileSync(process.argv[2] || "ae-fixture.json", JSON.stringify(doc, null, 1));
