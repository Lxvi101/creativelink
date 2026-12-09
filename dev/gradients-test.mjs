#!/usr/bin/env node
// Tests for src/png.mjs and src/gradients.mjs: PNG decoding, fitting gradient stops to rendered ramps, and
// resolving After Effects' `stopsFrom` strips in a document.
// Run: node dev/gradients-test.mjs
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePng } from "../src/png.mjs";
import { fitStops, resolveGradientStrips, aepGradientStops } from "../src/gradients.mjs";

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

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4), crc = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// RGBA PNG; each row uses a different filter so the decoder's filters get exercised
function encodePng(w, h, px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const f = y % 5, row = Buffer.alloc(w * 4 + 1);
    row[0] = f;
    for (let x = 0; x < w * 4; x++) {
      const cur = px(Math.floor(x / 4), y)[x % 4];
      const a = x >= 4 ? px(Math.floor(x / 4) - 1, y)[x % 4] : 0, b = y ? px(Math.floor(x / 4), y - 1)[x % 4] : 0, c = x >= 4 && y ? px(Math.floor(x / 4) - 1, y - 1)[x % 4] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[1 + x] = (cur - pred) & 255;
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

// 8-bit ramp through stops [[t, [r,g,b,a]], ...], straight colour, n samples from t = 0 to 1
function ramp(stops, n = 1025) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k], [t1, c1] = stops[k + 1];
    const f = t <= t0 ? 0 : t >= t1 ? 1 : (t - t0) / (t1 - t0);
    out.push(c0.map((v, j) => Math.round(v + (c1[j] - v) * f)));
  }
  return out;
}
const brief = (stops) => stops.map((s) => [s.at, s.rgb, s.opacity]);

test("png: every filter type decodes back to the pixels", () => {
  const px = (x, y) => [(x * 37 + y * 11) & 255, (x * 5) & 255, (y * 29) & 255, (x + y * 3) & 255];
  const png = decodePng(encodePng(13, 7, px));
  assert.equal(png.width, 13);
  for (let y = 0; y < 7; y++) for (let x = 0; x < 13; x++) assert.deepEqual(png.rgba(x, y), px(x, y));
});

test("fit: two stops stay two stops, exactly", () => {
  assert.deepEqual(brief(fitStops(ramp([[0, [255, 200, 0, 255]], [1, [0, 120, 255, 255]]]))), [[0, [255, 200, 0], 1], [1, [0, 120, 255], 1]]);
});

test("fit: a middle stop with half opacity", () => {
  assert.deepEqual(brief(fitStops(ramp([[0, [255, 0, 0, 255]], [0.5, [0, 255, 0, 127.5]], [1, [0, 0, 255, 255]]]))), [[0, [255, 0, 0], 1], [0.5, [0, 255, 0], 0.5], [1, [0, 0, 255], 1]]);
});

test("fit: stops inside the ramp, flat ends dropped", () => {
  assert.deepEqual(brief(fitStops(ramp([[0.2, [255, 200, 0, 255]], [0.65, [10, 20, 30, 255]], [0.8, [0, 120, 255, 255]]]))), [[0.2, [255, 200, 0], 1], [0.65, [10, 20, 30], 1], [0.8, [0, 120, 255], 1]]);
});

test("fit: transparent stretch keeps its neighbour's colour, no stops for invisible colour noise", () => {
  const r = ramp([[0, [255, 0, 0, 0]], [1, [255, 0, 0, 255]]]).map((p, i) => (p[3] === 0 ? [i % 7, 99, 3, 0] : p));
  assert.deepEqual(brief(fitStops(r)), [[0, [255, 0, 0], 0], [1, [255, 0, 0], 1]]);
});

test("resolve: stopsFrom strips (premultiplied) become stops; a missing render warns", () => {
  const dir = mkdtempSync(join(tmpdir(), "creativelink-grad-"));
  const rows = [ramp([[0, [255, 0, 0, 255]], [1, [0, 0, 255, 128]]], 33), ramp([[0, [0, 0, 0, 255]], [1, [255, 255, 255, 255]]], 33)];
  // premultiply like After Effects' raw render; 2 px margins, bands of 2 rows
  const file = join(dir, "strip.png");
  writeFileSync(file, encodePng(37, 4, (x, y) => {
    const s = rows[Math.floor(y / 2)][Math.max(0, Math.min(32, x - 2))];
    return [Math.round((s[0] * s[3]) / 255), Math.round((s[1] * s[3]) / 255), Math.round((s[2] * s[3]) / 255), s[3]];
  }));
  const g1 = { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: [], stopsFrom: { file, y: 1, x0: 2, x1: 34, premultiplied: true } };
  const g2 = { type: "gradient", gradient: "radial", start: [0, 0], end: [1, 0], stops: [], stopsFrom: { file, y: 3, x0: 2, x1: 34, premultiplied: true } };
  const g3 = { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: [], stopsFrom: { file: join(dir, "nope.png"), y: 0, x0: 0, x1: 10 } };
  const doc = { nodes: [{ kind: "group", children: [{ kind: "shape", name: "A", fills: [g1], strokes: [{ paint: g2 }] }, { kind: "shape", name: "B", fills: [g3], strokes: [] }] }] };
  const warnings = [];
  resolveGradientStrips(doc, warnings);
  assert.equal(g1.stopsFrom, undefined);
  assert.deepEqual(brief(g1.stops).map((s) => [s[0], s[1].map((v) => Math.abs(v - Math.round(v / 255) * 255) <= 2 ? Math.round(v / 255) * 255 : v), s[2]]), [[0, [255, 0, 0], 1], [1, [0, 0, 255], 0.5]]);
  assert.deepEqual(brief(g2.stops), [[0, [0, 0, 0], 1], [1, [255, 255, 255], 1]]);
  assert.equal(g3.stops.length, 2);
  assert.ok(warnings.some((w) => /"B"/.test(w)), JSON.stringify(warnings));
});

// A tiny After Effects project (RIFX) laid out as Ae 27 saves one: comp item 5 with layer 7 whose second shape
// group has a G-Fill (see aepGradientStops in src/gradients.mjs).
function aepFixture(dir, xmls) {
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const chunk = (id, data) => Buffer.concat([Buffer.from(id, "latin1"), u32(data.length), data, Buffer.alloc(data.length % 2)]);
  const list = (type, ...kids) => { const body = Buffer.concat([Buffer.from(type, "latin1"), ...kids]); return Buffer.concat([Buffer.from("LIST", "latin1"), u32(body.length), body]); };
  const mn = (name) => chunk("tdmn", Buffer.concat([Buffer.from(name, "latin1"), Buffer.alloc(40 - name.length)]));
  const group = (name, ...kids) => [mn(name), list("tdgp", ...kids, mn("ADBE Group End"))];
  const colors = list("GCst", list("tdbs", chunk("tdsb", u32(1))), list("GCky", ...xmls.map((x) => chunk("Utf8", Buffer.from(x, "utf8")))));
  const shapeGroup = (withGrad) => group("ADBE Vector Group", ...group("ADBE Vectors Group", ...group("ADBE Vector Shape - Rect"), ...(withGrad ? group("ADBE Vector Graphic - G-Fill", mn("ADBE Vector Grad Colors"), colors) : [])));
  const layer = (id, withGrad) => list("Layr", chunk("ldta", Buffer.concat([u32(id), Buffer.alloc(160)])), chunk("Utf8", Buffer.from("L" + id)), list("tdgp", ...group("ADBE Root Vectors Group", ...shapeGroup(false), ...shapeGroup(withGrad))));
  const item = list("Item", chunk("idta", Buffer.concat([Buffer.from([0, 4]), Buffer.alloc(14), u32(5), Buffer.alloc(60)])), layer(6, true), layer(7, true));
  const body = Buffer.concat([Buffer.from("Egg!", "latin1"), list("Fold", item)]);
  const file = join(dir, "project.aep");
  writeFileSync(file, Buffer.concat([Buffer.from("RIFX", "latin1"), u32(body.length), body]));
  return file;
}
function gradXml(alpha, color) {
  const arr = (v) => `<array>\n<array.type><float/></array.type>\n${v.map((x) => `<float>${x}</float>\n`).join("")}</array>\n`;
  const stops = (key, list) => list.map((s, i) => `<prop.pair>\n<key>Stop-${i}</key>\n<prop.list>\n<prop.pair>\n<key>${key}</key>\n${arr(s)}</prop.pair>\n</prop.list>\n</prop.pair>\n`).join("");
  const sec = (name, key, list) => `<prop.pair>\n<key>${name}</key>\n<prop.list>\n<prop.pair>\n<key>Stops List</key>\n<prop.list>\n${stops(key, list)}</prop.list>\n</prop.pair>\n<prop.pair>\n<key>Stops Size</key>\n<int type='unsigned' size='32'>${list.length}</int>\n</prop.pair>\n</prop.list>\n</prop.pair>\n`;
  return `<?xml version='1.0'?>\n<prop.map version='4'>\n<prop.list>\n<prop.pair>\n<key>Gradient Color Data</key>\n<prop.list>\n${sec("Alpha Stops", "Stops Alpha", alpha)}${sec("Color Stops", "Stops Color", color)}</prop.list>\n</prop.pair>\n</prop.list>\n</prop.map>\n`;
}

test("exact stops from a saved After Effects project (stopsFrom.aep)", () => {
  const dir = mkdtempSync(join(tmpdir(), "creativelink-aep-"));
  const file = aepFixture(dir, [gradXml([[0, 0.3, 1], [0.4, 0.7, 0.5], [1, 0.5, 1]], [[0, 0.3, 1, 0, 0, 1], [0.4, 0.7, 0, 1, 0, 1], [1, 0.5, 0, 0, 1, 1]])]);
  const path = [["ADBE Root Vectors Group", 0], ["ADBE Vector Group", 1], ["ADBE Vectors Group", 0], ["ADBE Vector Graphic - G-Fill", 0], ["ADBE Vector Grad Colors", 0]];
  assert.deepEqual(aepGradientStops({ file, comp: 5, layer: 7, path }), [
    { at: 0, mid: 0.3, rgb: [255, 0, 0], opacity: 1 },
    { at: 0.4, mid: 0.7, rgb: [0, 255, 0], opacity: 0.5 },
    { at: 1, mid: 0.5, rgb: [0, 0, 255], opacity: 1 },
  ]);
  assert.equal(aepGradientStops({ file, comp: 5, layer: 8, path }), null, "unknown layer");
  assert.equal(aepGradientStops({ file, comp: 4, layer: 7, path }), null, "unknown comp");
  assert.equal(aepGradientStops({ file, comp: 5, layer: 7, path: [["ADBE Root Vectors Group", 0], ["ADBE Vector Group", 0], ["ADBE Vectors Group", 0], ["ADBE Vector Graphic - G-Fill", 0], ["ADBE Vector Grad Colors", 0]] }), null, "first group has no gradient");
  // separate alpha and colour stops with centred midpoints: their union
  const f2 = aepFixture(mkdtempSync(join(tmpdir(), "creativelink-aep-")), [gradXml([[0, 0.5, 1], [1, 0.5, 0]], [[0, 0.5, 0, 0, 0, 1], [0.5, 0.5, 1, 1, 1, 1], [1, 0.5, 0, 0, 0, 1]])]);
  assert.deepEqual(aepGradientStops({ file: f2, comp: 5, layer: 6, path }), [
    { at: 0, mid: 0.5, rgb: [0, 0, 0], opacity: 1 },
    { at: 0.5, mid: 0.5, rgb: [255, 255, 255], opacity: 0.5 },
    { at: 1, mid: 0.5, rgb: [0, 0, 0], opacity: 0 },
  ]);
  // keyframed colours (one XML per key) aren't read from the project: the strip decides
  const f3 = aepFixture(mkdtempSync(join(tmpdir(), "creativelink-aep-")), [gradXml([[0, 0.5, 1], [1, 0.5, 1]], [[0, 0.5, 1, 0, 0, 1], [1, 0.5, 0, 0, 1, 1]]), gradXml([[0, 0.5, 1], [1, 0.5, 1]], [[0, 0.5, 0, 1, 0, 1], [1, 0.5, 0, 0, 1, 1]])]);
  assert.equal(aepGradientStops({ file: f3, comp: 5, layer: 7, path }), null);
  // resolveGradientStrips prefers the project, else uses the strip
  const g1 = { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: [], stopsFrom: { file: join(dir, "missing.png"), y: 0, x0: 0, x1: 10, aep: { file, comp: 5, layer: 7, path } } };
  const g2 = { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: [], stopsFrom: { aep: { file: f3, comp: 5, layer: 7, path } } };
  const warnings = [];
  resolveGradientStrips({ nodes: [{ kind: "shape", name: "P", fills: [g1, g2], strokes: [] }] }, warnings);
  assert.equal(g1.stops.length, 3);
  assert.equal(g1.stops[1].mid, 0.7);
  assert.equal(g2.stops.length, 2);
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
