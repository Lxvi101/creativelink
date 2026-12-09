// After Effects can't hand gradient colours to scripts, so jsx/ae-read.jsx renders each gradient as a
// horizontal ramp (a "strip") and marks the paint with `stopsFrom`. This turns those pixels back into stops.
import { existsSync, readFileSync } from "node:fs";
import { decodePng } from "./png.mjs";

/** Walk every paint in a document (fills and stroke paints, recursively). */
function eachPaint(nodes, fn) {
  for (const n of nodes || []) {
    if (!n || typeof n !== "object") continue;
    for (const p of n.fills || []) if (p) fn(p, n);
    for (const s of n.strokes || []) if (s && s.paint) fn(s.paint, n);
    if (Array.isArray(n.children)) eachPaint(n.children, fn);
  }
}

/**
 * Fit gradient stops to a sampled ramp. samples: [[r, g, b, a], ...] straight colour, 0–255, evenly spaced
 * from t = 0 to t = 1. Piecewise-linear fit in straight colour and alpha (colour error weighted by alpha, so
 * transparent stretches don't add stops), tol in 0–255 units:
 *   1. Ramer–Douglas–Peucker for the breakpoints,
 *   2. each breakpoint slides to where its two segments fit best (8-bit rounding makes flat spots at the
 *      real stop, and ties go to the middle of the flat spot),
 *   3. breakpoints whose two segments are one straight line are dropped, and so are end stops that only
 *      repeat their neighbour's colour (every app keeps the colour flat beyond the end stops).
 */
export function fitStops(samples, tol = 2.5) {
  const n = samples.length;
  if (!n) return [];
  // a fully transparent pixel has no colour of its own: give it the nearest visible one
  samples = samples.map((c) => c.slice());
  let last = null;
  for (const c of samples) if (c[3] >= 1) { last = c; break; }
  for (const c of samples) {
    if (c[3] >= 1) last = c;
    else if (last) for (let k = 0; k < 3; k++) c[k] = last[k];
  }
  if (n === 1) return [stopAt(samples, 0, 0)];
  const pointErr = (i0, i1, i) => {
    const f = (i - i0) / (i1 - i0), A = samples[i0], B = samples[i1], S = samples[i];
    const a = A[3] + (B[3] - A[3]) * f;
    let e = Math.abs(a - S[3]);
    const w = Math.min(a, S[3]) / 255;
    for (let k = 0; k < 3; k++) e = Math.max(e, w * Math.abs(A[k] + (B[k] - A[k]) * f - S[k]));
    return e;
  };
  const segErr = (i0, i1) => {
    let worst = 0;
    for (let i = i0 + 1; i < i1; i++) worst = Math.max(worst, pointErr(i0, i1, i));
    return worst;
  };
  // 1. RDP
  const keep = new Set([0, n - 1]);
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop();
    let worst = 0, wi = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const e = pointErr(i0, i1, i);
      if (e > worst) {
        worst = e;
        wi = i;
      }
    }
    if (wi > 0 && worst > tol) {
      keep.add(wi);
      stack.push([i0, wi], [wi, i1]);
    }
  }
  let idx = [...keep].sort((a, b) => a - b);
  // 2. slide breakpoints
  const reach = Math.max(4, Math.round(n / 64));
  for (let pass = 0; pass < 3; pass++) {
    for (let k = 1; k < idx.length - 1; k++) {
      const lo = Math.max(idx[k - 1] + 1, idx[k] - reach), hi = Math.min(idx[k + 1] - 1, idx[k] + reach);
      let best = Infinity, ties = [];
      for (let i = lo; i <= hi; i++) {
        const e = Math.max(segErr(idx[k - 1], i), segErr(i, idx[k + 1]));
        if (e < best - 1e-9) {
          best = e;
          ties = [i];
        } else if (Math.abs(e - best) <= 1e-9) ties.push(i);
      }
      if (ties.length) idx[k] = ties[Math.floor((ties.length - 1) / 2)];
    }
  }
  // 3. drop straight-through breakpoints, then flat end stops
  for (let k = 1; k < idx.length - 1; ) {
    if (segErr(idx[k - 1], idx[k + 1]) <= tol) idx.splice(k, 1);
    else k++;
  }
  const same = (i, j) => [0, 1, 2, 3].every((c) => Math.abs(samples[i][c] - samples[j][c]) <= 1);
  if (idx.length > 2 && same(idx[0], idx[1]) && segErr(idx[0], idx[1]) <= 1) idx.shift();
  if (idx.length > 2 && same(idx[idx.length - 1], idx[idx.length - 2]) && segErr(idx[idx.length - 2], idx[idx.length - 1]) <= 1) idx.pop();
  return idx.map((i) => stopAt(samples, i, i / (n - 1), 1 / (n - 1)));
}

// Values that come from 8-bit pixels: prefer the round number the designer most likely typed.
function snap(v, grid, slack) {
  const r = Math.round(v / grid) * grid;
  return Math.abs(r - v) <= slack ? r : v;
}

// A stop from sample i; a fully transparent sample borrows the colour of the nearest visible one.
function stopAt(samples, i, at, step = 0) {
  let c = samples[i];
  if (c[3] < 1) {
    for (let d = 1; d < samples.length; d++) {
      const l = samples[i - d], r = samples[i + d];
      if (l && l[3] >= 1) { c = [l[0], l[1], l[2], c[3]]; break; }
      if (r && r[3] >= 1) { c = [r[0], r[1], r[2], c[3]]; break; }
    }
  }
  const op = samples[i][3] / 255;
  return {
    at: Math.round(snap(snap(at, 0.01, 2 * step), 0.001, step) * 10000) / 10000,
    mid: 0.5,
    rgb: [0, 1, 2].map((k) => Math.max(0, Math.min(255, Math.round(c[k])))),
    opacity: Math.round(snap(op, 0.01, 1 / 255) * 1000) / 1000,
  };
}

/** Samples along one strip row: x0..x1 inclusive (pixel indices), straight colour. */
export function stripSamples(png, sf) {
  const out = [];
  for (let x = sf.x0; x <= sf.x1; x++) {
    let [r, g, b, a] = png.rgba(x, sf.y);
    if (sf.premultiplied && a > 0) {
      r = Math.min(255, (r * 255) / a);
      g = Math.min(255, (g * 255) / a);
      b = Math.min(255, (b * 255) / a);
    }
    out.push([r, g, b, a]);
  }
  return out;
}

// ---- exact stops from a saved project ----------------------------------------------------------------
// When the After Effects project is saved and unchanged, jsx/ae-read.jsx adds `stopsFrom.aep`
// { file, comp: item id, layer: layer id, path: [[matchName, n], ...] } (n = how many earlier siblings share the
// match name). The .aep is RIFX: the comp is the LIST "Item" whose "idta" holds the item id at byte 16, the layer
// its LIST "Layr" whose "ldta" starts with the layer id, and property groups are LIST "tdgp" with each child
// named by the "tdmn" chunk in front of it (properties at their defaults are left out). A gradient colour
// property is a LIST "GCst" whose LIST "GCky" holds one "Utf8" "Gradient Color Data" XML when it isn't
// keyframed (verified on Ae 27).

function riffChildren(buf, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    const id = buf.toString("latin1", off, off + 4);
    const len = buf.readUInt32BE(off + 4);
    const body = off + 8;
    if (body + len > end) break;
    if (id === "LIST") out.push({ id: "LIST", type: buf.toString("latin1", body, body + 4), start: body + 4, end: body + len });
    else out.push({ id, start: body, end: body + len });
    off = body + len + (len % 2);
  }
  return out;
}

function riffFind(buf, list, pred) {
  for (const c of list) {
    if (pred(c)) return c;
    if (c.id === "LIST") {
      const hit = riffFind(buf, riffChildren(buf, c.start, c.end), pred);
      if (hit) return hit;
    }
  }
  return null;
}

/** Stops from Ae's "Gradient Color Data" XML: alpha and colour stops merged into schema stops, or null. */
export function gradientXmlStops(xml) {
  const section = (name) => {
    const i = xml.indexOf(`<key>${name}</key>`);
    if (i < 0) return null;
    const j = xml.indexOf("<key>Stops Size</key>", i);
    const part = xml.slice(i, j < 0 ? undefined : j);
    const stops = [];
    const re = /<key>Stop-(\d+)<\/key>[\s\S]*?<array>([\s\S]*?)<\/array>/g;
    let m;
    while ((m = re.exec(part))) stops[Number(m[1])] = [...m[2].matchAll(/<float>([^<]*)<\/float>/g)].map((f) => Number(f[1]));
    return stops.filter(Boolean).sort((a, b) => a[0] - b[0]);
  };
  const alpha = section("Alpha Stops"),
    color = section("Color Stops");
  if (!alpha || !color || !alpha.length || !color.length) return null;
  const c255 = (v) => Math.round(Math.max(0, Math.min(1, v)) * 2550) / 10;
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  const lerp = (list, at, from) => {
    // value of a stop list at `at` (linear between stops, flat beyond the ends)
    if (at <= list[0][0]) return from(list[0]);
    for (let i = 1; i < list.length; i++) {
      if (at <= list[i][0]) {
        const a = list[i - 1], b = list[i], f = b[0] > a[0] ? (at - a[0]) / (b[0] - a[0]) : 0;
        return from(a).map((v, k) => v + (from(b)[k] - v) * f);
      }
    }
    return from(list[list.length - 1]);
  };
  const same = alpha.length === color.length && alpha.every((a, i) => Math.abs(a[0] - color[i][0]) < 1e-6);
  if (same) return color.map((c, i) => ({ at: r6(c[0]), mid: r6(c[1]), rgb: [c255(c[2]), c255(c[3]), c255(c[4])], opacity: r6(alpha[i][2]) }));
  // different alpha and colour stops: their union, exact only while every midpoint is centred
  if ([...alpha, ...color].some((s) => Math.abs(s[1] - 0.5) > 1e-6)) return null;
  const ats = [...new Set([...alpha, ...color].map((s) => r6(s[0])))].sort((a, b) => a - b);
  return ats.map((at) => {
    const rgb = lerp(color, at, (s) => [s[2], s[3], s[4]]);
    return { at, mid: 0.5, rgb: rgb.map(c255), opacity: r6(lerp(alpha, at, (s) => [s[2]])[0]) };
  });
}

/** Exact stops for `stopsFrom.aep`, or null when the project doesn't hold them (keyframed, moved, edited). */
export function aepGradientStops(aep, cache = new Map()) {
  if (!aep || !aep.file || !Array.isArray(aep.path) || !aep.path.length) return null;
  if (!cache.has(aep.file)) cache.set(aep.file, existsSync(aep.file) ? readFileSync(aep.file) : null);
  const buf = cache.get(aep.file);
  if (!buf || buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFX") return null;
  const top = riffChildren(buf, 12, buf.length);
  const item = riffFind(buf, top, (c) => {
    if (c.id !== "LIST" || c.type !== "Item") return false;
    const idta = riffChildren(buf, c.start, c.end).find((k) => k.id === "idta");
    return !!idta && idta.end - idta.start >= 20 && buf.readUInt32BE(idta.start + 16) === aep.comp;
  });
  if (!item) return null;
  const layer = riffChildren(buf, item.start, item.end).find((c) => {
    if (c.id !== "LIST" || c.type !== "Layr") return false;
    const ldta = riffChildren(buf, c.start, c.end).find((k) => k.id === "ldta");
    return !!ldta && buf.readUInt32BE(ldta.start) === aep.layer;
  });
  if (!layer) return null;
  // follow the property path from the layer's own property groups
  let candidates = riffChildren(buf, layer.start, layer.end).filter((c) => c.id === "LIST" && c.type === "tdgp");
  let found = null;
  for (const root of candidates) {
    let cur = root;
    for (const [name, n] of aep.path) {
      const kids = riffChildren(buf, cur.start, cur.end);
      let seen = 0,
        next = null;
      for (let i = 0; i < kids.length - 1; i++) {
        if (kids[i].id !== "tdmn") continue;
        if (buf.toString("latin1", kids[i].start, kids[i].end).replace(/\0[\s\S]*$/, "") !== name) continue;
        if (seen++ === n) {
          next = kids[i + 1];
          break;
        }
      }
      cur = next && next.id === "LIST" ? next : null;
      if (!cur) break;
    }
    if (cur && cur.type === "GCst") {
      found = cur;
      break;
    }
  }
  if (!found) return null;
  const gcky = riffChildren(buf, found.start, found.end).find((c) => c.id === "LIST" && c.type === "GCky");
  if (!gcky) return null;
  const xmls = riffChildren(buf, gcky.start, gcky.end).filter((c) => c.id === "Utf8");
  if (xmls.length !== 1) return null; // keyframed: the strip measures the value at the read time
  const stops = gradientXmlStops(buf.toString("utf8", xmls[0].start, xmls[0].end));
  return stops && stops.length ? stops : null;
}

/**
 * Replace every `stopsFrom` strip reference with `stops`: exact ones from the saved project when the reader
 * pointed at it (`aep`), else fitted to the strip. Each PNG and project is read once. A paint whose strip can't
 * be read keeps a black-to-white ramp and a warning is added.
 */
export function resolveGradientStrips(doc, warnings = []) {
  const cache = new Map();
  const projects = new Map();
  eachPaint(doc.nodes, (p, node) => {
    const sf = p.stopsFrom;
    if (!sf) return;
    delete p.stopsFrom;
    if (sf.aep) {
      let exact = null;
      try {
        exact = aepGradientStops(sf.aep, projects);
      } catch (e) {
        exact = null;
      }
      if (exact) {
        p.stops = exact.length < 2 ? [...exact, { ...exact[0], at: 1 }] : exact;
        return;
      }
      if (!sf.file) {
        p.stops = [{ at: 0, mid: 0.5, rgb: [255, 255, 255], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 0], opacity: 1 }];
        warnings.push(`Couldn't read the gradient colours of "${node.name || "a layer"}"; used black and white.`);
        return;
      }
    }
    try {
      if (!cache.has(sf.file)) cache.set(sf.file, existsSync(sf.file) ? decodePng(sf.file) : null);
      const png = cache.get(sf.file);
      if (!png) throw new Error("render missing");
      p.stops = fitStops(stripSamples(png, sf));
      if (p.stops.length < 2) p.stops.push({ ...p.stops[0], at: 1 });
    } catch (e) {
      p.stops = [{ at: 0, mid: 0.5, rgb: [255, 255, 255], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 0], opacity: 1 }];
      warnings.push(`Couldn't measure the gradient colours of "${node.name || "a layer"}" (${e.message}); used black and white.`);
    }
  });
  return doc;
}
