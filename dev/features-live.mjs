#!/usr/bin/env node
// Live test for arrowheads, text on a path and variable-font instances in After Effects, Illustrator and
// Photoshop: builds one fixture in each app, inspects the result, and reads it back. Needs the apps running
// and the Inter variable font installed. Creates its own comp / documents and removes them afterwards
// (Illustrator: builds into a new document that is closed without saving at the end).
// usage: node dev/features-live.mjs [ae] [ai] [ps]   (default: all three)
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { runScript, makeWorkDir } from "../src/host.mjs";
import { resolveGradientStrips } from "../src/gradients.mjs";

const OUT = mkdtempSync(join(tmpdir(), "creativelink-features-"));
const want = process.argv.slice(2);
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

const K = 0.5522847498;
const pt = (x, y) => [x, y, x, y, x, y];
const black = { type: "solid", rgb: [0, 0, 0], opacity: 1, blendMode: "normal" };
const curve = { closed: false, op: "add", points: [[450, 300, 450, 300, 520, 200], [750, 300, 680, 200, 750, 300]] };
const straight = { closed: false, op: "add", points: [pt(450, 440), pt(750, 440)] };
const run0 = (text, extra = {}) => ({ from: 0, to: text.length, font: "Inter-Regular", family: "Inter", style: "Regular", size: 28, rgb: [20, 20, 20], opacity: 1, tracking: 0, leading: null, ...extra });
const textNode = (name, text, frame, align = "left", extra = {}) => ({ kind: "text", name, text, opacity: 1, blendMode: "normal", align, rotation: 0, frame, runs: [run0(text, extra)] });
const fixture = {
  format: "creativelink/2", kind: "layers", source: "figma", unit: "pt", mode: "pixel", artboard: { name: "Features", width: 800, height: 500, background: null },
  nodes: [
    { kind: "shape", name: "Pointer", opacity: 1, blendMode: "normal", fills: [],
      subpaths: [{ closed: false, op: "add", points: [[100, 100, 100, 100, 200, 40], [400, 150, 300, 150, 400, 150]] }],
      strokes: [{ paint: black, width: 4, cap: "round", join: "round", miterLimit: 4, dashes: [], dashOffset: 0, align: "center", arrows: ["line", "triangle"] }] },
    { kind: "shape", name: "Diamonds", opacity: 1, blendMode: "normal", fills: [],
      subpaths: [{ closed: false, op: "add", points: [pt(100, 250), pt(400, 250)] }],
      strokes: [{ paint: { type: "solid", rgb: [220, 30, 30], opacity: 1, blendMode: "normal" }, width: 3, cap: "butt", join: "miter", miterLimit: 4, dashes: [], dashOffset: 0, align: "center", arrows: ["diamond", "reverseTriangle"] }] },
    textNode("Curvy", "CreativeLink on a curve", { type: "path", path: curve, start: 20 }),
    textNode("Centred", "Centred", { type: "path", path: straight, start: 0, end: 300 }, "center"),
    textNode("Weight 650", "Weight 650", { type: "point", x: 100, y: 400 }, "left", { font: "Inter_650.000wght_0ital", style: "Weight-650.000", axes: { wght: 650, ital: 0 }, axisVector: [14, 650] }),
    textNode("Fallback", "Fallback 650", { type: "point", x: 100, y: 470 }, "left", { font: "Bogus_650wght", axes: { wght: 650 } }),
  ],
};
const fx = join(OUT, "fixture.json");
writeFileSync(fx, JSON.stringify(fixture));
const byName = (nodes) => Object.fromEntries((nodes || []).map((n) => [n.name, n]));
const curveLen = (() => {
  // polyline estimate of the fixture curve's length
  const [A, B] = curve.points;
  let L = 0, prev = [A[0], A[1]];
  for (let i = 1; i <= 400; i++) {
    const t = i / 400, u = 1 - t;
    const p = [u * u * u * A[0] + 3 * u * u * t * A[4] + 3 * u * t * t * B[2] + t * t * t * B[0], u * u * u * A[1] + 3 * u * u * t * A[5] + 3 * u * t * t * B[3] + t * t * t * B[1]];
    L += Math.hypot(p[0] - prev[0], p[1] - prev[1]);
    prev = p;
  }
  return L;
})();

async function testAe() {
  console.log("== After Effects");
  // remember item ids, not indexes: Ae orders project items by name
  const before = (await snippet("ae", "var o = []; for (var i = 1; i <= app.project.numItems; i++) o.push(app.project.item(i).id); var c = app.project.items.addComp('CreativeLink features test', 800, 500, 1, 5, 30); c.openInViewer(); return { ids: ',' + o.join(',') + ',' };")).ids;
  try {
    const t0 = Date.now();
    const b = await run("ae", "ae-build.jsx", { input: fx, mode: "pixel" });
    console.log(`  built ${b.created} layers in ${((Date.now() - t0) / 1000).toFixed(1)}s; warnings: ${JSON.stringify(b.warnings)}`);
    const info = await snippet("ae", `
      var c = app.project.activeItem, out = {};
      function L(n) { for (var i = 1; i <= c.numLayers; i++) if (c.layer(i).name === n) return c.layer(i); return null; }
      function heads(name) {
        var g = L(name).property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group");
        var names = []; for (var i = 1; i <= g.numProperties; i++) names.push(g.property(i).name);
        var hc = g.property(1).property("ADBE Vectors Group"), line = g.property(2).property("ADBE Vectors Group");
        var v = line.property("ADBE Vector Shape - Group").property("ADBE Vector Shape").value.vertices;
        var o = { groups: names, heads: [], first: v[0], last: v[v.length - 1] };
        for (var k = 1; k <= hc.numProperties; k++) {
          var tg = hc.property(k).property("ADBE Vector Transform Group");
          o.heads.push({ name: hc.property(k).name, pos: tg.property("ADBE Vector Position").value, rot: tg.property("ADBE Vector Rotation").value, err: tg.property("ADBE Vector Position").expressionError });
        }
        return o;
      }
      out.pointer = heads("Pointer");
      out.diamonds = heads("Diamonds");
      var cv = L("Curvy"), po = cv.property("ADBE Text Properties").property("ADBE Text Path Options");
      out.curvy = { path: po.property("ADBE Text Path").value, first: po.property("ADBE Text First Margin").value, masks: cv.property("ADBE Mask Parade").numProperties };
      out.vf = L("Weight 650").property("ADBE Text Properties").property("ADBE Text Document").value.font;
      var fb = L("Fallback"), an = fb.property("ADBE Text Properties").property("ADBE Text Animators");
      out.fallback = { font: fb.property("ADBE Text Properties").property("ADBE Text Document").value.font, animators: an.numProperties };
      if (an.numProperties) { var ap = an.property(1).property("ADBE Text Animator Properties"); out.fallback.name = an.property(1).name; var vf = ap.property("ADBE Text VF Axis 1"); out.fallback.axis = vf ? vf.name + "=" + vf.value : "missing"; }
      out.widths = { vf: L("Weight 650").sourceRectAtTime(0, false).width };
      return out;`);
    const P = info.pointer, D = info.diamonds;
    check(P.groups.join() === "Arrowheads,Line", "Pointer: Arrowheads above Line", JSON.stringify(P.groups));
    check(P.heads.map((h) => h.name).join() === "Start: line,End: triangle", "Pointer: head groups", JSON.stringify(P.heads.map((h) => h.name)));
    check(!P.heads.some((h) => h.err), "head expressions evaluate", JSON.stringify(P.heads.map((h) => h.err)));
    check(near(P.heads[0].pos[0], P.first[0], 0.05) && near(P.heads[0].pos[1], P.first[1], 0.05), "start head on the first point", JSON.stringify([P.heads[0].pos, P.first]));
    check(near(P.heads[1].pos[0], P.last[0], 0.05) && near(P.heads[1].pos[1], P.last[1], 0.05), "end head on the last point (through the inset trim)", JSON.stringify([P.heads[1].pos, P.last]));
    const startAngle = (Math.atan2(-60, 100) * 180) / Math.PI + 180;
    check(near(P.heads[0].rot, startAngle, 0.5) && near(P.heads[1].rot, 0, 0.5), "heads point along the path", JSON.stringify([P.heads[0].rot, P.heads[1].rot, startAngle]));
    check(near(D.heads[1].pos[0], D.last[0], 0.05), "reverse triangle sits on the end despite the inset", JSON.stringify([D.heads[1].pos, D.last]));
    check(info.curvy.path === 1 && info.curvy.masks === 1 && near(info.curvy.first, 20, 1e-6), "Curvy: mask 1 as text path, First Margin 20", JSON.stringify(info.curvy));
    check(info.vf === "Inter_650.000wght_0ital", "generated instance name resolves natively", info.vf);
    check(info.fallback.font === "Inter-Regular" && info.fallback.animators === 1 && /=650$/.test(info.fallback.axis || ""), "unknown instance: Inter-Regular + Font Axes animator", JSON.stringify(info.fallback));
    // read back
    const r = resolveGradientStrips(await run("ae", "ae-read.jsx", { what: "layers", mode: "pixel" }));
    writeFileSync(join(OUT, "ae-read.json"), JSON.stringify(r, null, 1));
    const n = byName(r.nodes);
    check(JSON.stringify(n.Pointer?.strokes?.[0]?.arrows) === '["line","triangle"]', "read: Pointer arrows", JSON.stringify(n.Pointer?.strokes?.[0]));
    check(JSON.stringify(n.Diamonds?.strokes?.[0]?.arrows) === '["diamond","reverseTriangle"]', "read: Diamonds arrows");
    const pp = n.Pointer?.subpaths?.[0]?.points;
    check(pp && near(pp[1][0], 400, 0.01) && near(pp[1][1], 150, 0.01), "read: untrimmed line geometry", JSON.stringify(pp));
    const cf = n.Curvy?.frame;
    check(cf?.type === "path" && near(cf.start, 20, 0.01) && near(cf.end, curveLen, 0.5), "read: Curvy path frame and brackets", JSON.stringify(cf && { start: cf.start, end: cf.end, L: curveLen }));
    const cc = n.Centred?.frame;
    check(cc?.type === "path" && near(cc.start, 0, 0.01) && near(cc.end, 300, 0.01), "read: centred path text brackets", JSON.stringify(cc && { start: cc.start, end: cc.end }));
    const vr = n["Weight 650"]?.runs?.[0];
    check(vr && vr.axes?.wght === 650 && JSON.stringify(vr.axisVector) === "[14,650]", "read: axes and design vector", JSON.stringify(vr && { font: vr.font, axes: vr.axes, v: vr.axisVector }));
    check(n.Fallback?.kind === "image", "read: animated-axes text is sent as an image (animators)", n.Fallback?.kind);
    const r2 = resolveGradientStrips(await run("ae", "ae-read.jsx", { what: "layers", mode: "pixel", textOnPath: false }));
    check(byName(r2.nodes).Curvy?.kind === "image", "read for Ps/Figma: path text as an image");
  } finally {
    await snippet("ae", `var keep = ${JSON.stringify(before)}; for (var i = app.project.numItems; i >= 1; i--) { var it = app.project.item(i); if (keep.indexOf("," + it.id + ",") < 0) try { it.remove(); } catch (e) {} } return { left: app.project.numItems };`);
  }
}

async function testAi() {
  console.log("== Illustrator");
  const docName = (await snippet("ai", "app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS; return { doc: app.documents.add(DocumentColorSpace.RGB, 800, 500).name };")).doc;
  try {
    const b = await run("ai", "ai-build.jsx", { input: fx, mode: "pixel" });
    console.log(`  built ${b.created}; warnings: ${JSON.stringify(b.warnings)}`);
    check(b.warnings.some((w) => /can't set variable font axes/.test(w)), "warns that axes can't be scripted");
    const r = await run("ai", "ai-read.jsx", { what: "layers", mode: "pixel" });
    writeFileSync(join(OUT, "ai-read.json"), JSON.stringify(r, null, 1));
    const n = byName(r.nodes);
    check(n.Pointer?.kind === "group" && n.Pointer.children.length === 3, "Pointer: line + 2 heads", JSON.stringify(n.Pointer?.children?.map((c) => c.name)));
    const line = n.Pointer?.children?.find((c) => c.name === "Pointer");
    check(line && near(line.subpaths[0].points[1][0], 400 - 2.4 * 4, 0.6), "Pointer: line shortened under the triangle", JSON.stringify(line?.subpaths?.[0]?.points?.[1]));
    const cf = n.Curvy?.frame;
    check(cf?.type === "path" && near(cf.start, 20, 0.05) && near(cf.end, curveLen, 0.5), "Curvy: path type with brackets", JSON.stringify(cf && { start: cf.start, end: cf.end, L: curveLen }));
    const cc = n.Centred?.frame;
    check(cc?.type === "path" && n.Centred.align === "center" && near(cc.end, 300, 0.5), "Centred: centred path type", JSON.stringify(cc && { start: cc.start, end: cc.end }));
    const vr = n["Weight 650"]?.runs?.[0];
    check(vr && /^Inter-(SemiBold|Bold)$/.test(vr.font), "variable instance → nearest named style", vr?.font);
    check(/^Inter-(SemiBold|Bold)$/.test(n.Fallback?.runs?.[0]?.font || ""), "no design vector: nearest by weight name", n.Fallback?.runs?.[0]?.font);
  } finally {
    try {
      execFileSync("osascript", ["-e", "with timeout of 5 seconds", "-e", `tell application id "com.adobe.illustrator" to close (every document whose name is "${docName}") saving no`, "-e", "end timeout"], { stdio: "ignore" });
    } catch {}
  }
}

async function testPs() {
  console.log("== Photoshop");
  const docName = (await snippet("ps", "return { doc: app.documents.add(800, 500, 72, 'CreativeLink features test', NewDocumentMode.RGB, DocumentFill.WHITE).name };")).doc;
  try {
    const b = await run("ps", "ps-build.jsx", { input: fx, mode: "pixel" });
    console.log(`  built ${b.created}; warnings: ${JSON.stringify(b.warnings)}`);
    check(b.warnings.some((w) => /can't script text on a path/.test(w)), "path text → straight text, with a warning");
    check(b.warnings.some((w) => /Bogus_650wght/.test(w)), "unknown instance warns", JSON.stringify(b.warnings));
    check(!b.warnings.some((w) => /Inter_650/.test(w)), "the known instance builds without a warning");
    await snippet("ps", "var d = new ActionDescriptor(); var r = new ActionReference(); r.putEnumerated(cID('Lyr '), cID('Ordn'), cID('Trgt')); d.putReference(cID('null'), r); executeAction(sID('selectAllLayers'), d, DialogModes.NO); return {};");
    const r = await run("ps", "ps-read.jsx", { what: "layers", mode: "pixel" });
    writeFileSync(join(OUT, "ps-read.json"), JSON.stringify(r, null, 1));
    const flat = [];
    const walk = (ns) => (ns || []).forEach((x) => { flat.push(x); walk(x.children); });
    walk(r.nodes);
    const n = Object.fromEntries(flat.map((x) => [x.name, x]));
    const top = byName(r.nodes);
    check(top.Pointer?.kind === "group" && top.Pointer.children.length === 3, "Pointer: line + 2 heads", JSON.stringify(top.Pointer?.children?.map((c) => c.name)));
    const pl = top.Pointer?.children?.[0]?.subpaths?.[0]?.points;
    check(pl && near(pl[1][0], 400 - 2.4 * 4 * 0.99, 1.5), "Pointer: line shortened under the triangle", JSON.stringify(pl?.[1]));
    check(n["Diamonds start arrow"]?.fills?.[0]?.rgb?.join() === "220,30,30", "head filled with the stroke colour");
    const vr = n["Weight 650"]?.runs?.[0];
    check(vr && vr.font === "Inter_650.000wght_0ital" && JSON.stringify(vr.axisVector) === "[14,650]", "fontDesignAxes applied", JSON.stringify(vr && { font: vr.font, v: vr.axisVector }));
    check(n.Curvy?.kind === "text" && n.Curvy.frame.type === "point", "Curvy built as point text");
  } finally {
    await snippet("ps", `for (var i = app.documents.length - 1; i >= 0; i--) if (app.documents[i].name === ${JSON.stringify(docName)}) app.documents[i].close(SaveOptions.DONOTSAVECHANGES); return {};`);
  }
}

try {
  if (only("ae")) await testAe();
  if (only("ps")) await testPs();
  if (only("ai")) await testAi();
} catch (e) {
  failed++;
  console.log("ERROR", e.code || "", e.message);
}
console.log(`\n${failed ? failed + " check(s) failed" : "all checks passed"}; dumps in ${OUT}`);
process.exitCode = failed ? 1 : 0;
