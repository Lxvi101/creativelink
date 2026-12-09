#!/usr/bin/env node
// Tests for the shared ExtendScript helpers in jsx/lib/common.jsx (plain ES3, so they run in Node):
// curve lengths and Illustrator's path-text T values, trimming, arrowhead expansion, variable-font
// names and the path-text fallback.
// Run: node dev/common-test.mjs
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ctx = { CREATIVELINK_ARGS: {} };
vm.createContext(ctx);
vm.runInContext(readFileSync(join(ROOT, "jsx/lib/json.jsx"), "utf8") + readFileSync(join(ROOT, "jsx/lib/common.jsx"), "utf8"), ctx);
const C = ctx;
const j = (v) => JSON.parse(JSON.stringify(v));
const near = (a, b, tol = 1e-4, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg} got ${a}, expected ${b}`);
const pt = (x, y) => [x, y, x, y, x, y];

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  ok  " + name);
  } catch (e) {
    failures.push(name);
    console.log("  FAIL " + name + "\n       " + String(e.message).split("\n").join("\n       "));
  }
}

const line = { closed: false, op: "add", points: [pt(100, 300), pt(500, 300)] };
// a quarter circle of radius 100 (kappa handles), length ≈ 157.08
const K = 0.5522847498;
const arc = { closed: false, op: "add", points: [[100, 0, 100, 0, 100, K * 100], [0, 100, K * 100, 100, 0, 100]] };

test("lengths: straight line and quarter circle", () => {
  near(C.creativelinkPathLength(line), 400, 1e-6);
  near(C.creativelinkPathLength(arc), (Math.PI * 100) / 2, 0.03);
});

test("T values: segment index + bezier t, as Illustrator places path text", () => {
  // measured in Illustrator 31: T = 0.25 on a 400 pt line with handles on the anchors starts at 62.5 pt
  near(C.creativelinkLengthAtT(line, 0.25), 62.5, 1e-4);
  near(C.creativelinkLengthAtT(line, 0.75), 337.5, 1e-4);
  near(C.creativelinkTAtLength(line, 62.5).T, 0.25, 1e-5);
  const two = { closed: false, points: [pt(0, 0), pt(100, 0), pt(100, 100)] };
  near(C.creativelinkLengthAtT(two, 1.5), 150, 1e-4);
  const r = C.creativelinkTAtLength(two, 150);
  assert.equal(r.seg, 1);
  near(r.T, 1.5, 1e-5);
});

test("trim: shortens by arc length at each end, keeping the curve", () => {
  const t = C.creativelinkTrimSubpath(arc, 10, 20);
  near(C.creativelinkPathLength(t), (Math.PI * 100) / 2 - 30, 0.05);
  // still on the circle
  for (const p of t.points) near(Math.hypot(p[0], p[1]), 100, 0.05, "on circle");
  assert.equal(C.creativelinkTrimSubpath(line, 300, 200), null, "nothing left");
});

test("arrows: a triangle end head, the line shortened under it, paint copied", () => {
  const paint = { type: "solid", rgb: [255, 0, 0], opacity: 0.8, blendMode: "normal" };
  const n = { kind: "shape", name: "L", id: "7", opacity: 0.5, blendMode: "multiply", subpaths: [line], fills: [], strokes: [{ paint, width: 2, cap: "butt", join: "miter", arrows: ["none", "triangle"] }] };
  const g = j(C.creativelinkExpandArrows(n));
  assert.equal(g.kind, "group");
  assert.deepEqual([g.name, g.id, g.opacity, g.blendMode], ["L", "7", 0.5, "multiply"]);
  assert.equal(g.children.length, 2);
  const [ln, head] = g.children;
  assert.equal(ln.strokes[0].arrows, undefined, "arrows removed from the line");
  near(ln.subpaths[0].points[1][0], 500 - 2.4 * 2, 1e-4, "line end");
  assert.deepEqual(head.fills, [paint]);
  assert.deepEqual(head.subpaths[0].points[0].slice(0, 2), [500, 300], "tip on the end point");
  assert.ok(head.subpaths[0].points[1][0] < 500, "head points along the line");
});

test("arrows: line heads are stroked, start heads point backwards, closed paths drop arrows", () => {
  const paint = { type: "solid", rgb: [0, 0, 0], opacity: 1 };
  const g = j(C.creativelinkExpandArrows({ kind: "shape", name: "A", subpaths: [line], fills: [], strokes: [{ paint, width: 4, arrows: ["line", "circle"] }] }));
  const [ln, start, end] = g.children;
  assert.deepEqual(ln.subpaths[0].points, line.points, "no inset for line and circle heads");
  assert.equal(start.strokes[0].cap, "round");
  assert.ok(start.subpaths[0].points[0][0] > 100, "start chevron wings reach into the line (+x)");
  assert.equal(end.fills.length, 1);
  const closed = { kind: "shape", name: "Box", subpaths: [C.creativelinkRectSubpath(0, 0, 10, 10)], fills: [], strokes: [{ paint, width: 1, arrows: ["triangle", "triangle"] }] };
  const out = j(C.creativelinkExpandArrows(closed));
  assert.equal(out.kind, "shape");
  assert.equal(out.strokes[0].arrows, undefined);
});

test("variable fonts: generated names parse; ordinary names don't", () => {
  assert.deepEqual(j(C.creativelinkFontAxes("Inter_650.000wght_0ital")), { wght: 650, ital: 0 });
  assert.deepEqual(j(C.creativelinkFontAxes("SFPro_80wdth_600wght")), { wdth: 80, wght: 600 });
  assert.equal(C.creativelinkFontAxes("Inter-Regular"), null);
  assert.equal(C.creativelinkFontAxes("Font_Awesome-Regular"), null);
  assert.ok(C.creativelinkWeightStyles(650).indexOf("SemiBold") >= 0 || C.creativelinkWeightStyles(650).indexOf("Bold") >= 0);
});

test("path text fallback: point text where the text starts, turned to the path", () => {
  const diag = { closed: false, points: [pt(0, 0), pt(100, 100)] };
  const n = { kind: "text", name: "T", text: "x", align: "center", runs: [], frame: { type: "path", path: diag, start: 0, end: Math.hypot(100, 100) } };
  const out = j(C.creativelinkPathTextAsPoint(n, "Test"));
  assert.equal(out.frame.type, "point");
  near(out.frame.x, 50, 0.01);
  near(out.frame.y, 50, 0.01);
  near(out.rotation, 45, 0.01);
  assert.ok(C.CREATIVELINK_WARNINGS.some((w) => /can't script text on a path/.test(w)));
});

test("translate: path frames move with their node", () => {
  const n = { kind: "text", frame: { type: "path", path: { closed: false, points: [pt(0, 0), pt(10, 0)] } } };
  C.creativelinkTranslateNode(n, 5, 7);
  assert.deepEqual(j(n.frame.path.points[1]), [15, 7, 15, 7, 15, 7]);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
