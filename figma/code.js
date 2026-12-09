/* CreativeLink for Figma: plugin main thread.
 *
 * Reads the Figma selection into a creativelink/2 document and builds creativelink/2 documents as native
 * Figma nodes. The UI iframe (ui.html) owns the WebSocket to the CreativeLink hub and relays each hub
 * `request` here as { type: "request", id, op, args, doc }; we answer with { type: "response" }.
 * Contract: SCHEMA.md. Protocol: docs/ARCHITECTURE.md ("Figma bridge protocol").
 *
 * Plain ES2017 for Figma's sandbox: no optional chaining, no `??`, no object spread.
 * MIT licence.
 */

var CREATIVELINK_VERSION = "1.0.2";
var CREATIVELINK_FORMAT = "creativelink/2";
var MAX_IMAGE_SIDE = 4096; // figma.createImage refuses larger images
var KAPPA = 0.5522847498307936; // cubic handle length for a quarter circle
var IDENTITY = [[1, 0, 0], [0, 1, 0]];

// What each target builds natively (SCHEMA.md, "Reader arguments that depend on the target").
// Mirrors CREATIVELINK_TARGETS in jsx/lib/common.jsx and TARGETS in src/transfer.mjs.
var CREATIVELINK_TARGETS = {
  textOnPath: { ai: 1, ae: 1 },
  styles: { ps: 1, ae: 1 },
  adjustments: { ps: 1, ae: 1 },
  imageFit: { ae: 1, figma: 1 },
  mattes: { ae: 1, figma: 1, ps: 1 },
  alphaMattes: { ae: 1, figma: 1, ps: 1, ai: 1 },
  liveBooleans: { ae: 1, figma: 1, ai: 1 },
  intersect: { ps: 1, ae: 1, ai: 1 },
};

// True when the transfer's target can use `cap` natively; with no target (creativelink dump) everything is sent.
function creativelinkTargetCan(args, cap) {
  if (!args || !args.target) return true;
  var t = CREATIVELINK_TARGETS[cap];
  return !!(t && t[args.target]);
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function num(v, d) {
  return typeof v === "number" && isFinite(v) ? v : d;
}

function r4(v) {
  var r = Math.round(v * 10000) / 10000;
  return r === 0 ? 0 : r; // no -0 in JSON
}

function r2(v) {
  var r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function isMixed(v) {
  return typeof figma !== "undefined" && v === figma.mixed;
}

function lerr(code, message) {
  var e = new Error(message);
  e.code = code;
  return e;
}

function errText(e) {
  return e && e.message ? e.message : String(e);
}

function warn(ctx, text) {
  if (!ctx.warned[text]) {
    ctx.warned[text] = true;
    ctx.warnings.push(text);
  }
}

function quoteName(name) {
  return "\u2018" + String(name || "") + "\u2019";
}

function visiblePaints(list) {
  if (!list || isMixed(list)) return [];
  var out = [];
  for (var i = 0; i < list.length; i++) if (list[i] && list[i].visible !== false) out.push(list[i]);
  return out;
}

// ---------------------------------------------------------------------------------------------
// 2x3 affine matrices in Figma's layout: [[a, c, e], [b, d, f]] maps (x, y) to
// (a x + c y + e, b x + d y + f).
// ---------------------------------------------------------------------------------------------

function mFrom(t) {
  return [[t[0][0], t[0][1], t[0][2]], [t[1][0], t[1][1], t[1][2]]];
}

// A·B: apply B first, then A.
function mMul(A, B) {
  return [
    [
      A[0][0] * B[0][0] + A[0][1] * B[1][0],
      A[0][0] * B[0][1] + A[0][1] * B[1][1],
      A[0][0] * B[0][2] + A[0][1] * B[1][2] + A[0][2],
    ],
    [
      A[1][0] * B[0][0] + A[1][1] * B[1][0],
      A[1][0] * B[0][1] + A[1][1] * B[1][1],
      A[1][0] * B[0][2] + A[1][1] * B[1][2] + A[1][2],
    ],
  ];
}

function mInv(M) {
  var a = M[0][0], c = M[0][1], e = M[0][2], b = M[1][0], d = M[1][1], f = M[1][2];
  var det = a * d - b * c;
  if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [
    [d / det, -c / det, (c * f - d * e) / det],
    [-b / det, a / det, (b * e - a * f) / det],
  ];
}

function mApply(M, x, y) {
  return [M[0][0] * x + M[0][1] * y + M[0][2], M[1][0] * x + M[1][1] * y + M[1][2]];
}

function mTranslate(x, y) {
  return [[1, 0, x], [0, 1, y]];
}

function mScale(sx, sy) {
  return [[sx, 0, 0], [0, sy, 0]];
}

function normDeg(d) {
  d = d % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Math.abs(d) < 1e-6 ? 0 : d;
}

// Box of a node-local (0..w, 0..h) rectangle under M: the unrotated box (top-left before rotation,
// rotation about its centre, clockwise degrees), plus whether M mirrors it.
// A mirrored M is read as rotation · vertical flip.
function decompose(M, w, h) {
  var a = M[0][0], b = M[1][0], c = M[0][1], d = M[1][1];
  var sx = Math.sqrt(a * a + b * b), sy = Math.sqrt(c * c + d * d);
  var W = w * sx, H = h * sy;
  var ctr = mApply(M, w / 2, h / 2);
  return {
    x: ctr[0] - W / 2,
    y: ctr[1] - H / 2,
    width: W,
    height: H,
    rotation: normDeg((Math.atan2(b, a) * 180) / Math.PI),
    flipped: a * d - b * c < 0,
  };
}

// Node-local → parent matrix for an unrotated box (x, y, w, h) rotated clockwise about its centre.
function boxMatrix(x, y, w, h, rotDeg) {
  var t = (num(rotDeg, 0) * Math.PI) / 180;
  var cos = Math.cos(t), sin = Math.sin(t);
  var cx = x + w / 2, cy = y + h / 2;
  return [
    [cos, -sin, cx - (cos * w) / 2 + (sin * h) / 2],
    [sin, cos, cy - (sin * w) / 2 - (cos * h) / 2],
  ];
}

// ---------------------------------------------------------------------------------------------
// Colour and blend modes
// ---------------------------------------------------------------------------------------------

function to255(v) {
  return clamp(Math.round(num(v, 0) * 255), 0, 255);
}

function rgbOf(c) {
  c = c || {};
  return [to255(c.r), to255(c.g), to255(c.b)];
}

function figmaRgb(rgb) {
  rgb = rgb || [0, 0, 0];
  return {
    r: clamp(num(rgb[0], 0) / 255, 0, 1),
    g: clamp(num(rgb[1], 0) / 255, 0, 1),
    b: clamp(num(rgb[2], 0) / 255, 0, 1),
  };
}

var BLEND_TO_CREATIVELINK = {
  NORMAL: "normal",
  DARKEN: "darken",
  MULTIPLY: "multiply",
  LINEAR_BURN: "linearBurn",
  COLOR_BURN: "colorBurn",
  LIGHTEN: "lighten",
  SCREEN: "screen",
  LINEAR_DODGE: "linearDodge",
  COLOR_DODGE: "colorDodge",
  OVERLAY: "overlay",
  SOFT_LIGHT: "softLight",
  HARD_LIGHT: "hardLight",
  DIFFERENCE: "difference",
  EXCLUSION: "exclusion",
  HUE: "hue",
  SATURATION: "saturation",
  COLOR: "color",
  LUMINOSITY: "luminosity",
};
var BLEND_TO_FIGMA = {};
(function () {
  for (var k in BLEND_TO_CREATIVELINK) BLEND_TO_FIGMA[BLEND_TO_CREATIVELINK[k]] = k;
})();

function readBlend(mode, isGroup) {
  if (!mode || mode === "PASS_THROUGH") return isGroup ? "passThrough" : "normal";
  return BLEND_TO_CREATIVELINK[mode] || "normal";
}

// CreativeLink blend name → Figma BlendMode. Groups treat "normal" as pass-through (Ai/Ps default).
function figmaBlend(name, isGroup, ctx) {
  if (!name || name === "passThrough" || (isGroup && name === "normal")) return isGroup ? "PASS_THROUGH" : "NORMAL";
  var m = BLEND_TO_FIGMA[name];
  if (m) return m;
  if (ctx) warn(ctx, "Blend mode " + quoteName(name) + " has no Figma equivalent; used Normal.");
  return "NORMAL";
}

// ---------------------------------------------------------------------------------------------
// SVG path data ⇄ CreativeLink subpaths
// Subpath: { closed, op, points: [[ax, ay, inX, inY, outX, outY], ...] }, handles absolute.
// ---------------------------------------------------------------------------------------------

var PATH_TOKEN = /[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
var EPS = 1e-6;

function near(a, b) {
  return Math.abs(a - b) <= EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

// Parses SVG path data (M L H V C S Q T Z, absolute and relative; A is approximated by a line).
// Quadratics become cubics. A closing vertex that repeats the start is merged into it.
function parseSvgPath(d) {
  var tok = String(d || "").match(PATH_TOKEN) || [];
  var subs = [];
  var cur = null;
  var i = 0;
  var cmd = null;
  var prev = ""; // previous command (upper case) for S/T reflection
  var x = 0, y = 0, sx = 0, sy = 0;
  var ctlX = 0, ctlY = 0; // last control point (cubic 2nd or quadratic)

  function isCmd(t) {
    return /^[A-Za-z]$/.test(t);
  }
  function have(n) {
    for (var k = 0; k < n; k++) if (tok[i + k] === undefined || isCmd(tok[i + k])) return false;
    return true;
  }
  function nx() {
    return parseFloat(tok[i++]);
  }
  function start(px, py) {
    cur = { closed: false, points: [[px, py, px, py, px, py]] };
    subs.push(cur);
  }
  function ensure() {
    if (!cur) start(x, y);
  }
  function last() {
    return cur.points[cur.points.length - 1];
  }
  function lineTo(px, py) {
    ensure();
    var l = last();
    if (!(near(l[0], px) && near(l[1], py))) cur.points.push([px, py, px, py, px, py]);
    x = px;
    y = py;
  }
  function cubicTo(x1, y1, x2, y2, px, py) {
    ensure();
    var l = last();
    l[4] = x1;
    l[5] = y1;
    cur.points.push([px, py, x2, y2, px, py]);
    x = px;
    y = py;
  }
  function close() {
    if (cur) {
      cur.closed = true;
      var p = cur.points;
      if (p.length > 1) {
        var f = p[0], l = p[p.length - 1];
        if (near(f[0], l[0]) && near(f[1], l[1])) {
          f[2] = l[2];
          f[3] = l[3];
          p.pop();
        }
      }
    }
    cur = null;
    x = sx;
    y = sy;
  }

  while (i < tok.length) {
    if (isCmd(tok[i])) {
      cmd = tok[i++];
      if (cmd === "Z" || cmd === "z") {
        close();
        prev = "Z";
        continue;
      }
    } else if (cmd === null || cmd === "Z" || cmd === "z") {
      i++; // stray number
      continue;
    }
    var rel = cmd !== cmd.toUpperCase();
    var C = cmd.toUpperCase();
    var ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === "M") {
      if (!have(2)) break;
      var mx = nx() + ox, my = nx() + oy;
      start(mx, my);
      x = sx = mx;
      y = sy = my;
      cmd = rel ? "l" : "L"; // further pairs are implicit line-tos
    } else if (C === "L") {
      if (!have(2)) break;
      lineTo(nx() + ox, nx() + oy);
    } else if (C === "H") {
      if (!have(1)) break;
      lineTo(nx() + ox, y);
    } else if (C === "V") {
      if (!have(1)) break;
      lineTo(x, nx() + oy);
    } else if (C === "C") {
      if (!have(6)) break;
      var c1x = nx() + ox, c1y = nx() + oy, c2x = nx() + ox, c2y = nx() + oy, ex = nx() + ox, ey = nx() + oy;
      cubicTo(c1x, c1y, c2x, c2y, ex, ey);
      ctlX = c2x;
      ctlY = c2y;
    } else if (C === "S") {
      if (!have(4)) break;
      var r1x = prev === "C" || prev === "S" ? 2 * x - ctlX : x;
      var r1y = prev === "C" || prev === "S" ? 2 * y - ctlY : y;
      var s2x = nx() + ox, s2y = nx() + oy, sex = nx() + ox, sey = nx() + oy;
      cubicTo(r1x, r1y, s2x, s2y, sex, sey);
      ctlX = s2x;
      ctlY = s2y;
    } else if (C === "Q" || C === "T") {
      var qx, qy;
      if (C === "Q") {
        if (!have(4)) break;
        qx = nx() + ox;
        qy = nx() + oy;
      } else {
        if (!have(2)) break;
        qx = prev === "Q" || prev === "T" ? 2 * x - ctlX : x;
        qy = prev === "Q" || prev === "T" ? 2 * y - ctlY : y;
      }
      var qex = nx() + ox, qey = nx() + oy;
      cubicTo(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), qex + (2 / 3) * (qx - qex), qey + (2 / 3) * (qy - qey), qex, qey);
      ctlX = qx;
      ctlY = qy;
    } else if (C === "A") {
      if (!have(7)) break;
      i += 5; // rx ry rotation large-arc sweep: Figma never emits arcs, approximate with a line
      lineTo(nx() + ox, nx() + oy);
    } else {
      i++;
    }
    prev = C;
  }
  return subs;
}

function fmt(v) {
  var r = Math.round(v * 10000) / 10000;
  if (r === 0) return "0";
  return String(r);
}

function isStraight(A, B) {
  return near(A[4], A[0]) && near(A[5], A[1]) && near(B[2], B[0]) && near(B[3], B[1]);
}

// Subpaths → Figma-style path data ("M x y L x y C … Z"), shifted by (-ox, -oy).
function subpathsToSvg(subs, ox, oy) {
  ox = ox || 0;
  oy = oy || 0;
  var out = [];
  function P(x, y) {
    out.push(fmt(x - ox), fmt(y - oy));
  }
  function seg(A, B) {
    if (isStraight(A, B)) {
      out.push("L");
      P(B[0], B[1]);
    } else {
      out.push("C");
      P(A[4], A[5]);
      P(B[2], B[3]);
      P(B[0], B[1]);
    }
  }
  for (var s = 0; s < subs.length; s++) {
    var pts = subs[s].points || [];
    if (pts.length < 2) continue;
    out.push("M");
    P(pts[0][0], pts[0][1]);
    for (var j = 1; j < pts.length; j++) seg(pts[j - 1], pts[j]);
    if (subs[s].closed) {
      var L = pts[pts.length - 1];
      if (!isStraight(L, pts[0])) seg(L, pts[0]);
      out.push("Z");
    }
  }
  return out.join(" ");
}

function mapSubpaths(subs, M) {
  var out = [];
  for (var s = 0; s < subs.length; s++) {
    var pts = subs[s].points, np = [];
    for (var j = 0; j < pts.length; j++) {
      var p = pts[j];
      var a = mApply(M, p[0], p[1]), i = mApply(M, p[2], p[3]), o = mApply(M, p[4], p[5]);
      np.push([r4(a[0]), r4(a[1]), r4(i[0]), r4(i[1]), r4(o[0]), r4(o[1])]);
    }
    out.push({ closed: !!subs[s].closed, op: subs[s].op || "add", points: np });
  }
  return out;
}

function bezierAt(p0, p1, p2, p3, t) {
  var u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function cubicExtrema(p0, p1, p2, p3, out) {
  var a = -p0 + 3 * p1 - 3 * p2 + p3, b = 2 * (p0 - 2 * p1 + p2), c = p1 - p0;
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) out.push(-c / b);
    return;
  }
  var disc = b * b - 4 * a * c;
  if (disc < 0) return;
  var q = Math.sqrt(disc);
  out.push((-b + q) / (2 * a), (-b - q) / (2 * a));
}

// Exact bounds of the curves: [left, top, right, bottom].
function subpathBounds(subs) {
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  function add(x, y) {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  for (var s = 0; s < subs.length; s++) {
    var pts = subs[s].points || [], n = pts.length;
    for (var i = 0; i < n; i++) add(pts[i][0], pts[i][1]);
    var segs = subs[s].closed ? n : n - 1;
    for (var j = 0; j < segs && n > 1; j++) {
      var A = pts[j], B = pts[(j + 1) % n], ts = [];
      cubicExtrema(A[0], A[4], B[2], B[0], ts);
      cubicExtrema(A[1], A[5], B[3], B[1], ts);
      for (var k = 0; k < ts.length; k++) {
        if (ts[k] > 0 && ts[k] < 1) add(bezierAt(A[0], A[4], B[2], B[0], ts[k]), bezierAt(A[1], A[5], B[3], B[1], ts[k]));
      }
    }
  }
  return b;
}

// Signed area of the (sampled) outline; the sign gives the winding direction.
function signedArea(sp) {
  var pts = sp.points || [], n = pts.length, poly = [];
  if (n < 2) return 0;
  for (var j = 0; j < n; j++) {
    var A = pts[j], B = pts[(j + 1) % n];
    for (var k = 0; k < 4; k++) {
      var t = k / 4;
      poly.push([bezierAt(A[0], A[4], B[2], B[0], t), bezierAt(A[1], A[5], B[3], B[1], t)]);
    }
  }
  var area = 0;
  for (var i = 0; i < poly.length; i++) {
    var p = poly[i], q = poly[(i + 1) % poly.length];
    area += p[0] * q[1] - q[0] * p[1];
  }
  return area / 2;
}

function reverseSubpath(sp) {
  var out = [];
  for (var i = sp.points.length - 1; i >= 0; i--) {
    var p = sp.points[i];
    out.push([p[0], p[1], p[4], p[5], p[2], p[3]]);
  }
  return { closed: sp.closed, op: sp.op, points: out };
}

// CreativeLink ops for one Figma geometry entry (same convention as the Illustrator reader):
// first subpath adds; EVENODD → xor; NONZERO → add when wound like the first, else subtract.
function assignOps(subs, windingRule) {
  if (!subs.length) return subs;
  var ref = signedArea(subs[0]) >= 0;
  subs[0].op = "add";
  for (var i = 1; i < subs.length; i++) {
    if (!subs[i].closed) subs[i].op = "add";
    else if (windingRule === "EVENODD") subs[i].op = "xor";
    else subs[i].op = (signedArea(subs[i]) >= 0) === ref ? "add" : "subtract";
  }
  return subs;
}

// CreativeLink ops → one Figma winding rule, re-orienting subpaths so NONZERO reproduces subtract.
function prepareSubpaths(subs, ctx) {
  var clean = [];
  for (var s = 0; s < subs.length; s++) {
    var sp = subs[s];
    if (!sp || !sp.points || sp.points.length < 2) continue;
    var pts = [];
    for (var q = 0; q < sp.points.length; q++) {
      var o = sp.points[q];
      if (!o || !isFinite(o[0]) || !isFinite(o[1])) continue;
      var ax = +o[0], ay = +o[1];
      pts.push([ax, ay, num(o[2], ax), num(o[3], ay), num(o[4], ax), num(o[5], ay)]);
    }
    if (pts.length >= 2) clean.push({ closed: !!sp.closed, op: sp.op || "add", points: pts });
  }
  var closed = clean.filter(function (sp) { return sp.closed; });
  if (!closed.length) return { subs: clean, windingRule: "NONE" };
  var hasXor = false, hasSub = false;
  for (var i = 1; i < clean.length; i++) {
    if (clean[i].op === "xor") hasXor = true;
    else if (clean[i].op === "subtract") hasSub = true;
    else if (clean[i].op === "intersect" && ctx) warn(ctx, "Intersecting subpaths have no Figma equivalent; they were added instead.");
  }
  if (hasXor && !hasSub) return { subs: clean, windingRule: "EVENODD" };
  if (!hasSub) return { subs: clean, windingRule: "NONZERO" };
  var ref = signedArea(closed[0]) >= 0;
  var out = [];
  for (var c = 0; c < clean.length; c++) {
    var sp2 = clean[c];
    if (sp2.closed) {
      var want = sp2.op === "subtract" || sp2.op === "xor" ? !ref : ref;
      if ((signedArea(sp2) >= 0) !== want) sp2 = reverseSubpath(sp2);
    }
    out.push(sp2);
  }
  return { subs: out, windingRule: "NONZERO" };
}

function geometryToSubpaths(list, M) {
  var out = [];
  if (!list || isMixed(list)) return out;
  for (var g = 0; g < list.length; g++) {
    if (!list[g] || !list[g].data) continue;
    var subs = assignOps(parseSvgPath(list[g].data), list[g].windingRule);
    out = out.concat(mapSubpaths(subs, M));
  }
  return out;
}

// Elliptical arc as cubic segments; angles in radians, clockwise from +x (y down).
function ellipseArcPoints(cx, cy, rx, ry, a0, a1) {
  var span = a1 - a0;
  var n = Math.max(1, Math.ceil(Math.abs(span) / (Math.PI / 2) - 1e-9));
  var step = span / n, k = (4 / 3) * Math.tan(step / 4);
  var pts = [];
  function pt(a) {
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
  }
  function dv(a) {
    return [-rx * Math.sin(a), ry * Math.cos(a)];
  }
  for (var i = 0; i <= n; i++) {
    var a = a0 + i * step, p = pt(a), d = dv(a);
    pts.push([p[0], p[1], p[0] - k * d[0], p[1] - k * d[1], p[0] + k * d[0], p[1] + k * d[1]]);
  }
  var f = pts[0], l = pts[pts.length - 1];
  f[2] = f[0];
  f[3] = f[1];
  l[4] = l[0];
  l[5] = l[1];
  return pts;
}

// Rounded rectangle (radii [tl, tr, br, bl]) in local coordinates, clockwise from the top-left.
function rectPoints(w, h, radii) {
  var rr = radii || [0, 0, 0, 0];
  var lim = Math.min(w, h) / 2;
  var tl = clamp(num(rr[0], 0), 0, lim), tr = clamp(num(rr[1], 0), 0, lim);
  var br = clamp(num(rr[2], 0), 0, lim), bl = clamp(num(rr[3], 0), 0, lim);
  var pts = [];
  function P(x, y, ix, iy, ox, oy) {
    pts.push([x, y, ix, iy, ox, oy]);
  }
  function corner(r, ax, ay, bx, by, cx, cy) {
    // ax,ay: end of the incoming edge; bx,by: start of the outgoing edge; cx,cy: sharp corner
    if (r <= 0) {
      P(cx, cy, cx, cy, cx, cy);
      return;
    }
    var k = KAPPA;
    P(ax, ay, ax, ay, ax + (cx - ax) * k, ay + (cy - ay) * k);
    P(bx, by, bx + (cx - bx) * k, by + (cy - by) * k, bx, by);
  }
  corner(tl, 0, tl, tl, 0, 0, 0);
  corner(tr, w - tr, 0, w, tr, w, 0);
  corner(br, w, h - br, w - br, h, w, h);
  corner(bl, bl, h, 0, h - bl, 0, h);
  return pts;
}

// ---------------------------------------------------------------------------------------------
// Gradients. Figma's gradientTransform maps the node's unit box to gradient space, where a linear
// gradient runs (0, .5) → (1, .5) and a radial one is the circle at (.5, .5) with radius .5.
// ---------------------------------------------------------------------------------------------

function unitToTarget(M, w, h) {
  return mMul(M, mScale(Math.max(Math.abs(w), 0.01), Math.max(Math.abs(h), 0.01)));
}

// Figma gradient paint → CreativeLink start/end in target space (M: node-local → target).
function gradientPoints(type, gradientTransform, M, w, h) {
  var N = unitToTarget(M, w, h);
  var gi = mInv(mFrom(gradientTransform || IDENTITY)) || IDENTITY;
  var G = mMul(N, gi); // gradient space → target
  if (type === "GRADIENT_LINEAR") {
    var S = mApply(G, 0, 0.5);
    var Gi = mInv(G);
    var E;
    if (Gi) {
      // Colour depends only on gradient x; the equivalent perpendicular gradient ends where x = 1
      // along the steepest direction. Exact even when Figma's handles are skewed.
      var ax = Gi[0][0], ay = Gi[0][1], L = ax * ax + ay * ay;
      E = L > 0 ? [S[0] + ax / L, S[1] + ay / L] : mApply(G, 1, 0.5);
    } else E = mApply(G, 1, 0.5);
    return { start: S, end: E, ratio: 1 };
  }
  var Cn = mApply(G, 0.5, 0.5), E1 = mApply(G, 1, 0.5), E2 = mApply(G, 0.5, 1);
  var r1 = Math.sqrt(Math.pow(E1[0] - Cn[0], 2) + Math.pow(E1[1] - Cn[1], 2));
  var r2v = Math.sqrt(Math.pow(E2[0] - Cn[0], 2) + Math.pow(E2[1] - Cn[1], 2));
  return { start: Cn, end: E1, ratio: r1 > 0 ? r2v / r1 : 1 };
}

// CreativeLink start/end (target space) → Figma gradientTransform for a node with local → target M.
function gradientTransformFor(kind, start, end, M, w, h) {
  var U = unitToTarget(M, w, h);
  var S = [num(start && start[0], 0), num(start && start[1], 0)];
  var E = [num(end && end[0], 0), num(end && end[1], 0)];
  var T;
  if (kind === "radial") {
    var rx = 2 * (E[0] - S[0]), ry = 2 * (E[1] - S[1]);
    T = [[rx, -ry, S[0] - 0.5 * rx + 0.5 * ry], [ry, rx, S[1] - 0.5 * ry - 0.5 * rx]];
  } else {
    var dx = E[0] - S[0], dy = E[1] - S[1];
    T = [[dx, -dy, S[0] + 0.5 * dy], [dy, dx, S[1] - 0.5 * dx]];
  }
  var Ti = mInv(T);
  if (!Ti) return mFrom(IDENTITY);
  var gt = mMul(Ti, U);
  return [[gt[0][0], gt[0][1], gt[0][2]], [gt[1][0], gt[1][1], gt[1][2]]];
}

// CreativeLink stops → Figma stops. Figma has no midpoints, so an off-centre midpoint becomes an extra
// stop at the 50 % mix.
function figmaStops(stops) {
  var list = (stops || []).filter(function (s) { return s && s.rgb; }).slice();
  list.sort(function (a, b) { return num(a.at, 0) - num(b.at, 0); });
  if (!list.length) list = [{ at: 0, rgb: [0, 0, 0], opacity: 1 }, { at: 1, rgb: [255, 255, 255], opacity: 1 }];
  if (list.length === 1) list = [list[0], { at: 1, rgb: list[0].rgb, opacity: list[0].opacity }];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    var c = figmaRgb(s.rgb);
    out.push({ position: clamp(num(s.at, 0), 0, 1), color: { r: c.r, g: c.g, b: c.b, a: clamp(num(s.opacity, 1), 0, 1) } });
    var nxt = list[i + 1], mid = num(s.mid, 0.5);
    if (nxt && Math.abs(mid - 0.5) > 0.01) {
      var c2 = figmaRgb(nxt.rgb), a0 = num(s.at, 0), a1 = num(nxt.at, 1);
      out.push({
        position: clamp(a0 + mid * (a1 - a0), 0, 1),
        color: {
          r: (c.r + c2.r) / 2,
          g: (c.g + c2.g) / 2,
          b: (c.b + c2.b) / 2,
          a: (clamp(num(s.opacity, 1), 0, 1) + clamp(num(nxt.opacity, 1), 0, 1)) / 2,
        },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Text units
// ---------------------------------------------------------------------------------------------

// Figma letterSpacing → CreativeLink tracking (1/1000 em).
function trackingFromFigma(ls, size) {
  if (!ls || isMixed(ls)) return 0;
  if (ls.unit === "PERCENT") return r2(num(ls.value, 0) * 10);
  return size > 0 ? r2((num(ls.value, 0) / size) * 1000) : 0;
}

// CreativeLink tracking → Figma letterSpacing.
function letterSpacingFromTracking(tracking) {
  return { unit: "PERCENT", value: num(tracking, 0) / 10 };
}

function lineHeightPx(lh, size) {
  if (!lh || isMixed(lh) || lh.unit === "AUTO") return null;
  if (lh.unit === "PERCENT") return (size * num(lh.value, 100)) / 100;
  return num(lh.value, null);
}

function postScriptName(family, style) {
  return String(family || "").replace(/\s+/g, "") + "-" + String(style || "Regular").replace(/\s+/g, "");
}

function fontKey(s) {
  return String(s || "").toLowerCase().replace(/[\s_-]+/g, "");
}

// Baseline of the first line below the box top, without measuring: typical ascent/descent.
function estimateBaseline(size, lhPx) {
  var asc = 0.97 * size, desc = 0.24 * size, natural = asc + desc;
  var L = lhPx === null || lhPx === undefined ? natural : lhPx;
  return (L - natural) / 2 + asc;
}

function titleCase(text, prevChar) {
  var out = "", prev = prevChar || " ";
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    out += /[\s\r\-\u2028(\["']/.test(prev) ? ch.toUpperCase() : ch.toLowerCase();
    prev = ch;
  }
  return out.length === text.length ? out : text;
}

// PNG width/height from the IHDR chunk, or null.
function pngSize(bytes) {
  if (!bytes || bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  function u32(o) {
    return ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
  }
  return { width: u32(16), height: u32(20) };
}

// Encoded image format from its magic number: png, jpg, gif, webp, heic, avif, or null.
function imageExt(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "gif";
  var ascii = function (o, n) {
    var s = "";
    for (var i = o; i < o + n; i++) s += String.fromCharCode(b[i]);
    return s;
  };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "webp";
  if (ascii(4, 4) === "ftyp") {
    var brand = ascii(8, 4);
    if (brand === "avif" || brand === "avis") return "avif";
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return "heic";
  }
  return null;
}

// Pixel size of a PNG, JPEG or GIF, or null.
function imageSize(b) {
  var ext = imageExt(b);
  if (ext === "png") return pngSize(b);
  if (ext === "gif") return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
  if (ext !== "jpg") return null;
  var o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) return null;
    var marker = b[o + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    var len = (b[o + 2] << 8) | b[o + 3];
    // SOF0–SOF15 carry the frame size (C4 DHT, C8 JPG and CC DAC are not frames)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: (b[o + 7] << 8) | b[o + 8], height: (b[o + 5] << 8) | b[o + 6] };
    }
    o += 2 + len;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Node classification
// ---------------------------------------------------------------------------------------------

var FRAMELIKE = { FRAME: 1, COMPONENT: 1, INSTANCE: 1, COMPONENT_SET: 1, SECTION: 1 };
var SHAPES = { VECTOR: 1, RECTANGLE: 1, ELLIPSE: 1, POLYGON: 1, STAR: 1, LINE: 1, BOOLEAN_OPERATION: 1 };
var ROLE = { FRAME: "frame", COMPONENT: "component", INSTANCE: "instance", COMPONENT_SET: "frame", SECTION: "frame" };
var EFFECT_TYPES = { DROP_SHADOW: "dropShadow", INNER_SHADOW: "innerShadow", LAYER_BLUR: "layerBlur", BACKGROUND_BLUR: "backgroundBlur" };
var CAP_TO_CREATIVELINK = { NONE: "butt", ROUND: "round", SQUARE: "square" };
// Figma's arrow caps ↔ SCHEMA stroke arrows. "Reversed triangle" is TRIANGLE_FILLED.
var ARROW_TO_CREATIVELINK = { ARROW_LINES: "line", ARROW_EQUILATERAL: "triangle", TRIANGLE_FILLED: "reverseTriangle", CIRCLE_FILLED: "circle", DIAMOND_FILLED: "diamond" };
var ARROW_TO_FIGMA = { line: "ARROW_LINES", triangle: "ARROW_EQUILATERAL", reverseTriangle: "TRIANGLE_FILLED", circle: "CIRCLE_FILLED", diamond: "DIAMOND_FILLED" };
var JOIN_TO_CREATIVELINK = { MITER: "miter", ROUND: "round", BEVEL: "bevel" };
var ALIGN_TO_CREATIVELINK = { CENTER: "center", INSIDE: "inside", OUTSIDE: "outside" };
var TEXT_ALIGN_TO_CREATIVELINK = { LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "justifyLeft" };

function isArtboardNode(n) {
  return !!(n && FRAMELIKE[n.type] && n.parent && (n.parent.type === "PAGE" || n.parent.type === "SECTION"));
}

// Outermost frame/component/instance above a node (sections and groups are looked through).
function containerFrame(n) {
  var best = null;
  for (var p = n ? n.parent : null; p && p.type !== "PAGE" && p.type !== "DOCUMENT"; p = p.parent) {
    if (p.type === "FRAME" || p.type === "COMPONENT" || p.type === "INSTANCE" || p.type === "COMPONENT_SET") best = p;
  }
  return best;
}

function zPath(n) {
  var path = [];
  while (n && n.parent) {
    path.unshift(n.parent.children.indexOf(n));
    n = n.parent;
  }
  return path;
}

function compareZ(a, b) {
  for (var i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Selected nodes, minus hidden ones and those inside another selected node, back to front.
function orderedSelection() {
  var sel = figma.currentPage.selection.filter(function (n) { return n.visible !== false; });
  var ids = {};
  for (var i = 0; i < sel.length; i++) ids[sel[i].id] = true;
  var top = sel.filter(function (n) {
    for (var p = n.parent; p; p = p.parent) if (ids[p.id]) return false;
    return true;
  });
  var keyed = top.map(function (n) { return { n: n, z: zPath(n) }; });
  keyed.sort(function (a, b) { return compareZ(a.z, b.z); });
  return keyed.map(function (k) { return k.n; });
}

function cornerRadii(n) {
  var cr = n.cornerRadius;
  if (typeof cr === "number") return [cr, cr, cr, cr];
  if (isMixed(cr) || typeof n.topLeftRadius === "number") {
    return [num(n.topLeftRadius, 0), num(n.topRightRadius, 0), num(n.bottomRightRadius, 0), num(n.bottomLeftRadius, 0)];
  }
  return [0, 0, 0, 0];
}

function unionBounds(nodes) {
  var b = null;
  for (var i = 0; i < nodes.length; i++) {
    var bb = nodes[i].absoluteBoundingBox;
    if (!bb) continue;
    if (!b) b = { x: bb.x, y: bb.y, r: bb.x + bb.width, btm: bb.y + bb.height };
    else {
      b.x = Math.min(b.x, bb.x);
      b.y = Math.min(b.y, bb.y);
      b.r = Math.max(b.r, bb.x + bb.width);
      b.btm = Math.max(b.btm, bb.y + bb.height);
    }
  }
  return b ? { x: b.x, y: b.y, width: b.r - b.x, height: b.btm - b.y } : null;
}

// ---------------------------------------------------------------------------------------------
// READ: Figma → creativelink/2
// ---------------------------------------------------------------------------------------------

function newReadContext(args) {
  args = args || {};
  return {
    inv: mFrom(IDENTITY),
    rasterAll: !!args.raster,
    rasterScale: Math.max(0.01, num(args.rasterScale, 1)),
    comps: !!args.comps,
    flatten: !!args.flatten,
    imageFit: creativelinkTargetCan(args, "imageFit"),
    mattes: creativelinkTargetCan(args, "mattes"),
    liveBooleans: creativelinkTargetCan(args, "liveBooleans"),
    instance: null, // id of the instance comp being read (text ids map to its main component)
    images: {}, // image hash → original bytes as { data, ext, width, height }, or null
    warnings: [],
    warned: {},
  };
}

function nodeMatrix(node, ctx) {
  return mMul(ctx.inv, mFrom(node.absoluteTransform));
}

function envelope(kind, artboard, ctx, extra) {
  var doc = {
    format: CREATIVELINK_FORMAT,
    kind: kind,
    source: "figma",
    unit: "pt",
    mode: "pixel",
    document: figma.root.name,
    artboard: artboard,
  };
  for (var k in extra) doc[k] = extra[k];
  doc.warnings = ctx.warnings;
  return doc;
}

async function readDocument(args) {
  args = args || {};
  var what = args.what || "layers";
  if (what === "layers") return readLayers(args);
  if (what === "artboard") return readArtboard(args);
  if (what === "guides") return readGuides(args);
  if (what === "swatches") return readSwatches(args);
  throw lerr("UNSUPPORTED", "Figma can't send " + what + ".");
}

function readPaint(p, M, w, h, ctx, owner) {
  var opacity = r4(num(p.opacity, 1));
  var blend = readBlend(p.blendMode, false);
  if (p.type === "SOLID") return { type: "solid", rgb: rgbOf(p.color), opacity: opacity, blendMode: blend };
  if (p.type === "GRADIENT_LINEAR" || p.type === "GRADIENT_RADIAL") {
    var g = gradientPoints(p.type, p.gradientTransform, M, w, h);
    if (p.type === "GRADIENT_RADIAL" && Math.abs(g.ratio - 1) > 0.02) {
      warn(ctx, "The elliptical radial gradient on " + quoteName(owner) + " was sent as a circular one.");
    }
    var stops = (p.gradientStops || []).map(function (s) {
      return { at: r4(num(s.position, 0)), mid: 0.5, rgb: rgbOf(s.color), opacity: r4(num(s.color && s.color.a, 1)) };
    });
    return {
      type: "gradient",
      gradient: p.type === "GRADIENT_RADIAL" ? "radial" : "linear",
      start: [r4(g.start[0]), r4(g.start[1])],
      end: [r4(g.end[0]), r4(g.end[1])],
      stops: stops,
      opacity: opacity,
      blendMode: blend,
    };
  }
  return null; // image, video, pattern, angular, diamond: rendered or rasterized by the caller
}

function readFills(node, M, w, h, ctx) {
  var res = { paints: [], render: false };
  var fills = visiblePaints(node.fills);
  for (var i = 0; i < fills.length; i++) {
    var lp = readPaint(fills[i], M, w, h, ctx, node.name);
    if (lp) res.paints.push(lp);
    else res.render = true;
  }
  return res;
}

// The two ends of an open vector network: [{x, y, cap}] in artboard coordinates (via M), or null.
function networkEnds(net, M, fallbackCap) {
  if (!net || !net.vertices || !net.segments) return null;
  var deg = net.vertices.map(function () { return 0; });
  for (var i = 0; i < net.segments.length; i++) {
    deg[net.segments[i].start]++;
    deg[net.segments[i].end]++;
  }
  var ends = [];
  for (var k = 0; k < net.vertices.length; k++) {
    if (deg[k] !== 1) continue;
    var v = net.vertices[k];
    var p = mApply(M, v.x, v.y);
    ends.push({ x: p[0], y: p[1], cap: v.strokeCap && !isMixed(v.strokeCap) ? v.strokeCap : fallbackCap });
  }
  if (ends.length < 2) return null;
  return [ends[0], ends[ends.length - 1]];
}

// Per-end caps of a line or open vector. A LINE has no vector network: a uniform cap applies to both
// ends, and mixed caps are read from a flattened copy.
async function endCaps(node, M, ctx) {
  if (node.type === "LINE") {
    if (!isMixed(node.strokeCap)) {
      var a = mApply(M, 0, 0), b = mApply(M, node.width, 0);
      return [{ x: a[0], y: a[1], cap: node.strokeCap }, { x: b[0], y: b[1], cap: node.strokeCap }];
    }
    return withPageClone(node, function (clone) {
      var v = figma.flatten([clone], figma.currentPage);
      try {
        return networkEnds(v.vectorNetwork, mMul(ctx.inv, mFrom(v.absoluteTransform)), "NONE");
      } finally {
        if (!v.removed) v.remove();
      }
    });
  }
  if (node.type !== "VECTOR") return null;
  var net = null;
  try {
    net = node.vectorNetwork;
  } catch (e) {}
  return networkEnds(net, M, isMixed(node.strokeCap) ? "NONE" : node.strokeCap);
}

async function readStrokes(node, M, w, h, ctx) {
  var res = { strokes: [], outline: null, raster: false, arrows: null, ends: null };
  var paints = visiblePaints(node.strokes);
  if (!paints.length) return res;
  var weight = node.strokeWeight;
  if (isMixed(weight)) {
    res.outline = "single-sided";
    weight = Math.max(num(node.strokeTopWeight, 0), num(node.strokeRightWeight, 0), num(node.strokeBottomWeight, 0), num(node.strokeLeftWeight, 0));
  }
  if (!(weight > 0)) return res;
  var csp = null;
  try {
    csp = node.complexStrokeProperties;
  } catch (e) {}
  if (csp && csp.type && csp.type !== "BASIC") res.outline = String(csp.type).toLowerCase();
  var capRaw = node.strokeCap;
  var cap = CAP_TO_CREATIVELINK[capRaw];
  if (capRaw !== undefined && !cap) {
    // mixed or arrow caps: per-end arrowheads on lines and open vectors, else outline the stroke
    var ends = res.outline ? null : await endCaps(node, M, ctx);
    if (ends && (ARROW_TO_CREATIVELINK[ends[0].cap] || ARROW_TO_CREATIVELINK[ends[1].cap])) {
      res.arrows = [ARROW_TO_CREATIVELINK[ends[0].cap] || "none", ARROW_TO_CREATIVELINK[ends[1].cap] || "none"];
      res.ends = ends;
      cap = CAP_TO_CREATIVELINK[ends[0].cap] || CAP_TO_CREATIVELINK[ends[1].cap] || "butt";
    } else if (ends) {
      cap = CAP_TO_CREATIVELINK[ends[0].cap] || CAP_TO_CREATIVELINK[ends[1].cap] || "butt";
    } else {
      res.outline = res.outline || "arrowheads";
      cap = "butt";
    }
  }
  var join = JOIN_TO_CREATIVELINK[node.strokeJoin] || "miter";
  var dashes = [];
  if (node.dashPattern && !isMixed(node.dashPattern)) {
    for (var d = 0; d < node.dashPattern.length; d++) dashes.push(r4(num(node.dashPattern[d], 0)));
  }
  for (var i = 0; i < paints.length; i++) {
    var lp = readPaint(paints[i], M, w, h, ctx, node.name);
    if (!lp) {
      res.raster = true;
      return res;
    }
    res.strokes.push({
      paint: lp,
      width: r4(weight),
      cap: cap || "butt",
      join: join,
      miterLimit: r4(num(node.strokeMiterLimit, 4)),
      dashes: dashes,
      dashOffset: 0,
      align: ALIGN_TO_CREATIVELINK[node.strokeAlign] || "center",
    });
  }
  if (res.arrows) res.strokes[res.strokes.length - 1].arrows = res.arrows.slice();
  return res;
}

// Arrows follow the subpath direction: the start arrow belongs on the first point of the first open
// subpath. Swap them when the network's first end is at the other end of the geometry.
function orientArrows(st, subs) {
  if (!st.arrows || !st.ends) return;
  var first = null, last = null;
  for (var i = 0; i < subs.length; i++) {
    if (subs[i].closed || subs[i].points.length < 2) continue;
    if (!first) first = subs[i].points[0];
    last = subs[i].points[subs[i].points.length - 1];
  }
  if (!first) {
    st.strokes.forEach(function (s) { delete s.arrows; });
    return;
  }
  var d = function (p, e) { return Math.abs(p[0] - e.x) + Math.abs(p[1] - e.y); };
  if (d(first, st.ends[1]) + d(last, st.ends[0]) < d(first, st.ends[0]) + d(last, st.ends[1]) - 1e-6) {
    st.strokes.forEach(function (s) { if (s.arrows) s.arrows = [s.arrows[1], s.arrows[0]]; });
  }
}

function readEffects(node, ctx) {
  var res = { effects: [], raster: null };
  var list = node.effects;
  if (!list || isMixed(list)) return res;
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    if (!e || e.visible === false) continue;
    var t = EFFECT_TYPES[e.type];
    if (!t) {
      res.raster = "its " + String(e.type).toLowerCase().replace(/_/g, " ") + " effect has no equivalent";
      continue;
    }
    if (t === "dropShadow" || t === "innerShadow") {
      var c = e.color || { r: 0, g: 0, b: 0, a: 1 };
      res.effects.push({
        type: t,
        rgb: rgbOf(c),
        opacity: r4(num(c.a, 1)),
        blendMode: readBlend(e.blendMode, false),
        x: r4(num(e.offset && e.offset.x, 0)),
        y: r4(num(e.offset && e.offset.y, 0)),
        blur: r4(num(e.radius, 0)),
        spread: r4(num(e.spread, 0)),
      });
    } else {
      if (e.blurType && e.blurType !== "NORMAL") {
        res.raster = "it has a progressive blur";
        continue;
      }
      res.effects.push({ type: t, radius: r4(num(e.radius, 0)) });
    }
  }
  return res;
}

function has3d(node) {
  try {
    var t3 = node.transform3d;
    return !!(t3 && t3.type && t3.type !== "NONE");
  } catch (e) {
    return false;
  }
}

async function exportPng(node, ctx) {
  try {
    return await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: ctx.rasterScale } });
  } catch (e) {
    if (ctx.rasterScale <= 4) throw e;
    warn(ctx, "Figma refused a " + r2(ctx.rasterScale) + "\u00d7 export; images were exported at 4\u00d7.");
    return await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 4 } });
  }
}

// The node as one PNG (strokes, effects and opacity baked in).
async function rasterNode(node, ctx, reason) {
  if (reason) warn(ctx, quoteName(node.name) + " was rasterized: " + reason + ".");
  var rb = node.absoluteRenderBounds || node.absoluteBoundingBox;
  if (!rb || !(rb.width > 0) || !(rb.height > 0)) return null;
  var bytes;
  try {
    bytes = await exportPng(node, ctx);
  } catch (e) {
    warn(ctx, "Could not export " + quoteName(node.name) + ": " + errText(e));
    return null;
  }
  var box = decompose(mMul(ctx.inv, mTranslate(rb.x, rb.y)), rb.width, rb.height);
  return {
    kind: "image",
    name: node.name,
    id: node.id,
    opacity: 1,
    blendMode: readBlend(node.blendMode, false),
    data: figma.base64Encode(bytes),
    ext: "png",
    x: r4(box.x),
    y: r4(box.y),
    width: r4(box.width),
    height: r4(box.height),
    rotation: r4(box.rotation),
  };
}

// `args.flatten`: the whole selection as one image. Copies of the selected nodes are grouped on the
// page at their absolute places and the group is exported, so the user's nodes are never regrouped
//. Null when Figma won't copy them (instance sublayers).
async function rasterSelection(list, ctx) {
  var clones = [], g = null;
  try {
    for (var i = 0; i < list.length; i++) {
      var c = list[i].clone();
      clones.push(c);
      figma.currentPage.appendChild(c);
      c.relativeTransform = mFrom(list[i].absoluteTransform);
    }
    g = figma.group(clones, figma.currentPage);
    g.name = "CreativeLink temp";
    var img = await rasterNode(g, ctx, null);
    if (img) {
      img.name = list.slice(0, 3).map(function (n) { return n.name; }).join("_");
      img.id = list[0].id;
    }
    return img;
  } catch (e) {
    warn(ctx, "Could not flatten the selection into one image (" + errText(e) + "); each item was rasterized.");
    return null;
  } finally {
    if (g && !g.removed) g.remove();
    for (var k = 0; k < clones.length; k++) if (!clones[k].removed) clones[k].remove();
  }
}

// All visible fills of a node (or just `paints`) rendered into one PNG covering its unrotated box (a
// temporary rectangle carries the paints, so the image is never pre-clipped by the node's own shape).
async function renderFills(node, M, w, h, ctx, baseName, paints) {
  if (!(w >= 0.5) || !(h >= 0.5)) return null;
  var box = decompose(M, w, h);
  var rect = figma.createRectangle();
  var bytes;
  try {
    rect.name = "CreativeLink temp";
    rect.resize(w, h);
    rect.fills = paints || visiblePaints(node.fills);
    rect.strokes = [];
    if (box.flipped) rect.relativeTransform = [[1, 0, 0], [0, -1, h]];
    bytes = await exportPng(rect, ctx);
  } catch (e) {
    warn(ctx, "Could not render the fills of " + quoteName(node.name) + ": " + errText(e));
    return null;
  } finally {
    rect.remove();
  }
  return {
    kind: "image",
    name: baseName + " image",
    opacity: 1,
    blendMode: "normal",
    data: figma.base64Encode(bytes),
    ext: "png",
    x: r4(box.x),
    y: r4(box.y),
    width: r4(box.width),
    height: r4(box.height),
    rotation: r4(box.rotation),
  };
}

// The original encoded bytes behind an image hash, as { data, ext, width, height }, or null. Formats
// other apps can't import (WebP, HEIC, AVIF…) are re-encoded as PNG at their pixel size.
async function originalImage(hash, ctx) {
  if (hash in ctx.images) return ctx.images[hash];
  var out = null;
  try {
    var image = figma.getImageByHash(hash);
    if (image) {
      var bytes = await image.getBytesAsync();
      var size = await image.getSizeAsync();
      var ext = imageExt(bytes);
      if (ext !== "png" && ext !== "jpg" && ext !== "gif") {
        bytes = await reencodeImage(hash, size);
        ext = "png";
      }
      if (bytes && size && size.width > 0 && size.height > 0) {
        out = { data: figma.base64Encode(bytes), ext: ext, width: size.width, height: size.height };
      }
    }
  } catch (e) {
    warn(ctx, "Could not read an image fill's original pixels: " + errText(e));
    out = null;
  }
  ctx.images[hash] = out;
  return out;
}

async function reencodeImage(hash, size) {
  var rect = figma.createRectangle();
  try {
    rect.name = "CreativeLink temp";
    rect.resize(size.width, size.height);
    rect.fills = [{ type: "IMAGE", imageHash: hash, scaleMode: "FILL" }];
    rect.strokes = [];
    return await rect.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 1 } });
  } finally {
    rect.remove();
  }
}

var SCALE_MODE_TO_CREATIVELINK = { FILL: "fill", FIT: "fit", CROP: "crop", TILE: "tile" };
var IMAGE_FILTER_KEYS = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"];

// One IMAGE paint as an image node holding the original bytes plus how Figma fits it into the node's
// box (SCHEMA image `fit`). Null when only a rendered copy would be faithful (mirrored node, a turned
// paint) or the bytes aren't available.
async function readImagePaint(node, paint, index, M, w, h, ctx, name) {
  var mode = SCALE_MODE_TO_CREATIVELINK[paint.scaleMode];
  if (!mode || !paint.imageHash || !(w >= 0.5) || !(h >= 0.5)) return null;
  var box = decompose(M, w, h);
  if (box.flipped) return null;
  if (mode !== "crop" && Math.abs(normDeg(num(paint.rotation, 0))) > 0.01) return null;
  var img = await originalImage(paint.imageHash, ctx);
  if (!img) return null;
  var fit = { mode: mode, imageWidth: img.width, imageHeight: img.height };
  if (mode === "crop") {
    var t = paint.imageTransform && !isMixed(paint.imageTransform) ? mFrom(paint.imageTransform) : mFrom(IDENTITY);
    fit.transform = [[r4(t[0][0]), r4(t[0][1]), r4(t[0][2])], [r4(t[1][0]), r4(t[1][1]), r4(t[1][2])]];
  }
  if (mode === "tile") fit.scale = r4(num(paint.scalingFactor, 1));
  var rec = {
    kind: "image",
    name: name,
    opacity: r4(num(paint.opacity, 1)),
    blendMode: readBlend(paint.blendMode, false),
    data: img.data,
    ext: img.ext,
    x: r4(box.x),
    y: r4(box.y),
    width: r4(box.width),
    height: r4(box.height),
    rotation: r4(box.rotation),
    key: "figma:" + node.id + ":" + index,
    fit: fit,
  };
  var f = paint.filters, filters = {}, any = false;
  for (var i = 0; i < IMAGE_FILTER_KEYS.length; i++) {
    var v = f ? r4(clamp(num(f[IMAGE_FILTER_KEYS[i]], 0), -1, 1)) : 0;
    filters[IMAGE_FILTER_KEYS[i]] = v;
    if (v !== 0) any = true;
  }
  if (any) rec.filters = filters;
  return rec;
}

function hasImagePaint(list) {
  return visiblePaints(list).some(function (p) { return p.type === "IMAGE"; });
}

// The fills of a node as layers, back to front, for targets that can fit images themselves: runs of
// plain paints become a shape, each image paint an image with its original bytes, and other paints
// (angular/diamond gradients, video, patterns) a rendered PNG of that paint alone.
async function fillLayers(node, subs, hint, M, w, h, ctx, baseName) {
  var all = node.fills, out = [], plain = [], images = 0;
  function flush() {
    if (!plain.length) return;
    out.push(shapeRecord(baseName + " fill", subs, plain, [], hint));
    plain = [];
  }
  for (var i = 0; i < all.length; i++) {
    var p = all[i];
    if (!p || p.visible === false) continue;
    var lp = readPaint(p, M, w, h, ctx, node.name);
    if (lp) {
      plain.push(lp);
      continue;
    }
    flush();
    images++;
    var name = baseName + " image" + (images > 1 ? " " + images : "");
    var img = p.type === "IMAGE" ? await readImagePaint(node, p, i, M, w, h, ctx, name) : null;
    if (!img) {
      img = await renderFills(node, M, w, h, ctx, baseName, [p]);
      if (img) img.name = name;
    }
    if (img) out.push(img);
  }
  flush();
  return out;
}

// Runs fn on a copy of the node parked on the page at the same absolute place, then cleans up.
async function withPageClone(node, fn) {
  var clone = null;
  try {
    clone = node.clone();
    figma.currentPage.appendChild(clone);
    clone.relativeTransform = mFrom(node.absoluteTransform);
    return await fn(clone);
  } catch (e) {
    return null;
  } finally {
    if (clone && !clone.removed) clone.remove();
  }
}

// Outline geometry of anything (text, groups, rounded vectors) via figma.flatten on a copy.
async function flattenGeometry(node, ctx) {
  return withPageClone(node, function (clone) {
    var v = figma.flatten([clone], figma.currentPage);
    try {
      var paths = v.vectorPaths && v.vectorPaths.length ? v.vectorPaths : v.fillGeometry;
      return geometryToSubpaths(paths, mMul(ctx.inv, mFrom(v.absoluteTransform)));
    } finally {
      if (!v.removed) v.remove();
    }
  });
}

// Geometry of a node that has no fills (Figma's fillGeometry is empty then).
async function filledCloneGeometry(node, M) {
  return withPageClone(node, function (clone) {
    clone.fills = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
    return geometryToSubpaths(clone.fillGeometry, M);
  });
}

// The stroke as filled outline geometry (single-sided, brush, dynamic and arrow-capped strokes).
async function outlineStrokeGeometry(node, ctx) {
  return withPageClone(node, function (clone) {
    var o = clone.outlineStroke();
    if (!o) return null;
    try {
      var geo = o.fillGeometry && o.fillGeometry.length ? o.fillGeometry : o.vectorPaths;
      return geometryToSubpaths(geo, mMul(ctx.inv, mFrom(o.absoluteTransform)));
    } finally {
      if (!o.removed) o.remove();
    }
  });
}

function fullEllipse(arc) {
  if (!arc) return true;
  var span = Math.abs(num(arc.endingAngle, 2 * Math.PI) - num(arc.startingAngle, 0));
  return span >= 2 * Math.PI - 0.01 && num(arc.innerRadius, 0) < 0.01;
}

async function shapeGeometry(node, M, ctx) {
  var w = node.width, h = node.height, g;
  if (node.type === "LINE") {
    return mapSubpaths([{ closed: false, op: "add", points: [[0, 0, 0, 0, 0, 0], [w, 0, w, 0, w, 0]] }], M);
  }
  if (node.type === "VECTOR") {
    if (typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
      g = await flattenGeometry(node, ctx); // vectorPaths don't include vertex rounding
      if (g && g.length) return g;
    }
    var vp = null;
    try {
      vp = node.vectorPaths;
    } catch (e) {}
    g = geometryToSubpaths(vp, M);
    if (g.length) return g;
  }
  if (node.type === "ELLIPSE" && node.arcData && !fullEllipse(node.arcData) && num(node.arcData.innerRadius, 0) >= 0.999) {
    // A ring with zero thickness is an open arc: its fill geometry has no area to read.
    var a0 = num(node.arcData.startingAngle, 0), a1 = num(node.arcData.endingAngle, 0);
    if (a1 < a0) a1 += 2 * Math.PI;
    return mapSubpaths([{ closed: false, op: "add", points: ellipseArcPoints(w / 2, h / 2, w / 2, h / 2, a0, a1) }], M);
  }
  g = geometryToSubpaths(node.fillGeometry, M);
  if (g.length) return g;
  if (node.type !== "GROUP" && !FRAMELIKE[node.type]) {
    g = await filledCloneGeometry(node, M);
    if (g && g.length) return g;
  }
  if (node.type === "RECTANGLE" || FRAMELIKE[node.type]) {
    return mapSubpaths([{ closed: true, op: "add", points: rectPoints(w, h, cornerRadii(node)) }], M);
  }
  if (node.type === "ELLIPSE") {
    return mapSubpaths([{ closed: true, op: "add", points: ellipseArcPoints(w / 2, h / 2, w / 2, h / 2, 0, 2 * Math.PI).slice(0, -1) }], M);
  }
  g = await flattenGeometry(node, ctx);
  return g || [];
}

// Live-shape hint for rectangles (and frame backgrounds) and full ellipses.
function shapeHint(node, M) {
  var t = node.type;
  if (t === "RECTANGLE" || FRAMELIKE[t]) {
    if (num(node.cornerSmoothing, 0) > 0) return null;
    var box = decompose(M, node.width, node.height);
    var r = cornerRadii(node);
    if (box.flipped) r = [r[3], r[2], r[1], r[0]];
    return {
      type: "rect",
      x: r4(box.x),
      y: r4(box.y),
      width: r4(box.width),
      height: r4(box.height),
      radius: [r4(r[0]), r4(r[1]), r4(r[2]), r4(r[3])],
      rotation: r4(box.rotation),
    };
  }
  if (t === "ELLIPSE" && fullEllipse(node.arcData)) {
    var b = decompose(M, node.width, node.height);
    return { type: "ellipse", x: r4(b.x), y: r4(b.y), width: r4(b.width), height: r4(b.height), rotation: r4(b.rotation) };
  }
  if ((t === "POLYGON" || t === "STAR") && num(node.pointCount, 0) >= 3) {
    if (num(node.cornerSmoothing, 0) > 0) return null;
    // Figma puts the corners on the ellipse inscribed in the box, the first one at the top (the spare
    // room below a triangle), which is the SCHEMA model. Polygons and stars are symmetric about the
    // vertical axis, so a mirror (rotation · vertical flip) is the same shape turned by 180°.
    var pb = decompose(M, node.width, node.height);
    var cr = typeof node.cornerRadius === "number" ? node.cornerRadius : 0;
    var ph = {
      type: t === "STAR" ? "star" : "polygon",
      x: r4(pb.x),
      y: r4(pb.y),
      width: r4(pb.width),
      height: r4(pb.height),
      points: Math.round(node.pointCount),
    };
    if (t === "STAR") ph.innerRatio = r4(clamp(num(node.innerRadius, 0.382), 0, 1));
    ph.radius = r4(Math.max(0, cr));
    ph.rotation = r4(normDeg(pb.rotation + (pb.flipped ? 180 : 0)));
    return ph;
  }
  return null;
}

// Corners of a polygon/star hint in artboard coordinates (SCHEMA: vertex i at −90° + i·360°/n on the
// ellipse inscribed in the box; a star alternates outer and inner vertices).
function polyHintPoints(hint) {
  var n = Math.max(3, Math.round(num(hint.points, 3)));
  var star = hint.type === "star";
  var ir = clamp(num(hint.innerRatio, 0.382), 0, 1);
  var w = num(hint.width, 0), h = num(hint.height, 0);
  var M = boxMatrix(num(hint.x, 0), num(hint.y, 0), w, h, hint.rotation);
  var count = star ? 2 * n : n, pts = [];
  for (var i = 0; i < count; i++) {
    var a = -Math.PI / 2 + (i * 2 * Math.PI) / count, r = star && i % 2 ? ir : 1;
    pts.push(mApply(M, w / 2 + (r * Math.cos(a) * w) / 2, h / 2 + (r * Math.sin(a) * h) / 2));
  }
  return pts;
}

function shapeRecord(name, subs, fills, strokes, hint) {
  var s = { kind: "shape", name: name, opacity: 1, blendMode: "normal", subpaths: subs, fills: fills, strokes: strokes };
  if (hint) s.hint = hint;
  return s;
}

// Fills + strokes of one geometry, as a shape, a clipped image group, or a group of both parts.
async function readShapeLike(node, ctx, subs, hint, M, w, h, baseName) {
  var st = await readStrokes(node, M, w, h, ctx);
  orientArrows(st, subs);
  if (st.raster) return { raster: true, reason: "its stroke paint has no equivalent" };
  var fi = readFills(node, M, w, h, ctx);
  var parts = [];
  if (fi.render) {
    var layers = null;
    if (ctx.imageFit && hasImagePaint(node.fills) && !decompose(M, w, h).flipped) layers = await fillLayers(node, subs, hint, M, w, h, ctx, baseName);
    else {
      var img = await renderFills(node, M, w, h, ctx, baseName);
      layers = img ? [img] : [];
    }
    if (layers.length) parts.push({ kind: "group", name: baseName + " fill", opacity: 1, blendMode: "passThrough", mask: subs, children: layers });
    if (!st.outline && st.strokes.length) parts.push(shapeRecord(baseName + " stroke", subs, [], st.strokes, hint));
  } else {
    var mainStrokes = st.outline ? [] : st.strokes;
    if (fi.paints.length || mainStrokes.length || !st.strokes.length) parts.push(shapeRecord(baseName, subs, fi.paints, mainStrokes, hint));
  }
  if (st.outline) {
    var o = await outlineStrokeGeometry(node, ctx);
    if (o && o.length) {
      parts.push(shapeRecord(baseName + " stroke", o, st.strokes.map(function (s) { return s.paint; }), [], null));
    } else {
      warn(ctx, "Could not outline the " + st.outline + " stroke of " + quoteName(node.name) + "; it was sent as a plain stroke.");
      parts.push(shapeRecord(baseName + " stroke", subs, [], st.strokes, hint));
    }
  }
  if (!parts.length) return null;
  if (parts.length === 1) {
    parts[0].name = baseName;
    return parts[0];
  }
  return { kind: "group", name: baseName, children: parts };
}

async function readShape(node, ctx) {
  var M = nodeMatrix(node, ctx);
  var subs = await shapeGeometry(node, M, ctx);
  if (!subs.length) {
    warn(ctx, quoteName(node.name) + " has no geometry and was skipped.");
    return null;
  }
  var rec = await readShapeLike(node, ctx, subs, shapeHint(node, M), M, node.width, node.height, node.name);
  if (rec && !rec.raster && node.type === "BOOLEAN_OPERATION" && ctx.liveBooleans) {
    var b = await readBoolean(node, ctx);
    // every part drawn with the boolean's own geometry keeps it live (the fill and stroke parts)
    if (b) {
      (function attach(r) {
        if (r.kind === "shape" && r.subpaths === subs) r.boolean = b;
        (r.children || []).forEach(attach);
      })(rec);
    }
  }
  return rec;
}

var BOOLEAN_TO_CREATIVELINK = { UNION: "add", SUBTRACT: "subtract", INTERSECT: "intersect", EXCLUDE: "xor" };

// A Figma boolean as SCHEMA `boolean`: its children are the operands, bottom first. `op` combines each
// operand with everything below it, so Figma's subtract (the bottom child minus the others),
// intersect and exclude all read in child order. Nested booleans keep their own `boolean`.
async function readBoolean(node, ctx) {
  var op = BOOLEAN_TO_CREATIVELINK[node.booleanOperation];
  if (!op) return null;
  var operands = [];
  var kids = node.children || [];
  for (var i = 0; i < kids.length; i++) {
    var k = kids[i];
    if (!k || k.visible === false) continue;
    var M = nodeMatrix(k, ctx), geo = null, hint = null;
    if (SHAPES[k.type]) {
      geo = await shapeGeometry(k, M, ctx);
      hint = shapeHint(k, M);
    } else if (k.type === "TEXT") {
      geo = geometryToSubpaths(k.fillGeometry, M);
      if (!geo.length) geo = await flattenGeometry(k, ctx);
    } else geo = await flattenGeometry(k, ctx);
    if (!geo || !geo.length) continue;
    var rec = shapeRecord(k.name, geo, [], [], hint);
    rec.id = k.id;
    if (k.type === "BOOLEAN_OPERATION") {
      var inner = await readBoolean(k, ctx);
      if (inner) rec.boolean = inner;
    }
    operands.push(rec);
  }
  return operands.length >= 2 ? { op: op, operands: operands } : null;
}

// Background record for a frame's own fills and strokes, or null.
async function frameBackground(node, M, ctx, skipSimpleFill) {
  var hasFill = visiblePaints(node.fills).length > 0;
  var hasStroke = visiblePaints(node.strokes).length > 0 && (isMixed(node.strokeWeight) || node.strokeWeight > 0);
  if (!hasFill && !hasStroke) return null;
  var w = node.width, h = node.height;
  var subs = geometryToSubpaths(node.fillGeometry, M);
  if (!subs.length) subs = mapSubpaths([{ closed: true, op: "add", points: rectPoints(w, h, cornerRadii(node)) }], M);
  var bg = await readShapeLike(node, ctx, subs, shapeHint(node, M), M, w, h, node.name + " background");
  if (bg && skipSimpleFill && bg.kind === "shape") {
    bg.fills = [];
    if (!bg.strokes.length) return null;
  }
  return bg;
}

// A frame's single plain fill as a Paint (for artboard/comp backgrounds), or null.
function simpleBackground(node, M, ctx) {
  var fills = visiblePaints(node.fills);
  if (fills.length !== 1) return null;
  return readPaint(fills[0], M, node.width, node.height, ctx, node.name);
}

// Rules: a frame, group, component or instance named "_…" is a comp; with `comps` ("Figma
// frames to Ae precomps") every nested frame, component and instance is one too.
function isComp(node, ctx) {
  if (!(FRAMELIKE[node.type] || node.type === "GROUP") || node.type === "SECTION") return false;
  if (String(node.name || "").charAt(0) === "_") return true;
  return ctx.comps && (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "INSTANCE");
}

// Id of the node inside an instance's main component that an instance sublayer reflects. Sublayers
// are "I<instance id>;<main node id>"; deeper nesting keeps the "I…;…" form the main component uses.
function mainNodeId(id, instanceId) {
  if (!instanceId || !id) return id;
  var base = instanceId.charAt(0) === "I" ? instanceId.slice(1) : instanceId;
  var prefix = "I" + base + ";";
  if (id.indexOf(prefix) !== 0) return id;
  var rest = id.slice(prefix.length);
  return rest.indexOf(";") >= 0 ? "I" + rest : rest;
}

function textForWire(chars) {
  return String(chars || "").replace(/[\n\u2028\u2029]/g, "\r");
}

// SCHEMA comp `component` and, for instances, `overrides`: every characters override, keyed by the main component's text node id.
async function componentInfo(node, ctx) {
  var main = node;
  if (node.type === "INSTANCE") {
    main = null;
    try {
      main = await node.getMainComponentAsync();
    } catch (e) {}
    if (!main) {
      warn(ctx, "The main component of " + quoteName(node.name) + " is missing; it was sent as a plain comp.");
      return null;
    }
  }
  var name = main.name;
  if (main.parent && main.parent.type === "COMPONENT_SET") name = main.parent.name + "/" + main.name;
  var out = { component: { main: main.id, name: name } };
  if (node.type !== "INSTANCE") return out;
  out.overrides = [];
  var list = [];
  try {
    list = node.overrides || [];
  } catch (e) {}
  var texts = {};
  (function walk(p) {
    var kids = p.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].type === "TEXT") texts[kids[i].id] = kids[i];
      walk(kids[i]);
    }
  })(node);
  for (var j = 0; j < list.length; j++) {
    var o = list[j];
    if (!o || !o.overriddenFields || o.overriddenFields.indexOf("characters") < 0 || !texts[o.id]) continue;
    out.overrides.push({ id: mainNodeId(o.id, node.id), text: textForWire(texts[o.id].characters) });
  }
  return out;
}

async function readComp(node, ctx) {
  var M = nodeMatrix(node, ctx);
  var box = decompose(M, node.width, node.height);
  if (Math.abs(box.rotation) > 0.01 || box.flipped) {
    warn(ctx, quoteName(node.name) + " is rotated or flipped, so it was sent as a group instead of a comp.");
    return null;
  }
  var inv = mInv(mFrom(node.absoluteTransform));
  if (!inv) return null;
  var sub = {};
  for (var k in ctx) sub[k] = ctx[k];
  sub.inv = inv;
  var info = node.type === "COMPONENT" || node.type === "INSTANCE" ? await componentInfo(node, ctx) : null;
  if (node.type === "INSTANCE") sub.instance = info ? node.id : null;
  else if (node.type === "COMPONENT") sub.instance = null;
  var local = mFrom(IDENTITY);
  var kids = await readChildren(node.children || [], sub);
  var background = null;
  if (FRAMELIKE[node.type]) {
    background = simpleBackground(node, local, sub);
    var bg = await frameBackground(node, mMul(inv, mFrom(node.absoluteTransform)), sub, !!background);
    if (bg && !bg.raster) kids.unshift(bg);
  }
  var rec = {
    kind: "comp",
    x: r4(box.x),
    y: r4(box.y),
    width: r4(box.width),
    height: r4(box.height),
    children: kids,
    background: background,
  };
  if (info) {
    rec.component = info.component;
    if (info.overrides) rec.overrides = info.overrides;
  }
  return rec;
}

async function readGroup(node, ctx) {
  if (isComp(node, ctx)) {
    var comp = await readComp(node, ctx);
    if (comp) return comp;
  }
  var kids = await readChildren(node.children || [], ctx);
  return kids.length ? { kind: "group", children: kids } : null;
}

async function readFrame(node, ctx) {
  if (isComp(node, ctx)) {
    var comp = await readComp(node, ctx);
    if (comp) return comp;
  }
  var M = nodeMatrix(node, ctx);
  var kids = await readChildren(node.children || [], ctx);
  var bg = await frameBackground(node, M, ctx, false);
  if (bg && bg.raster) bg = null;
  var children = bg ? [bg].concat(kids) : kids;
  if (!children.length) return null;
  var g = { kind: "group", children: children, role: ROLE[node.type] || "frame" };
  if (node.clipsContent) g.mask = mapSubpaths([{ closed: true, op: "add", points: rectPoints(node.width, node.height, cornerRadii(node)) }], M);
  return g;
}

async function maskGeometry(k, ctx) {
  if (k.maskType === "LUMINANCE") warn(ctx, "Luminance mask " + quoteName(k.name) + " was sent as a vector mask.");
  else if (k.maskType === "ALPHA") {
    var f = visiblePaints(k.fills);
    if (f.length !== 1 || f[0].type !== "SOLID" || num(f[0].opacity, 1) < 1 || num(k.opacity, 1) < 1) {
      warn(ctx, "Alpha mask " + quoteName(k.name) + " was sent as a vector mask; its transparency was dropped.");
    }
  }
  if (SHAPES[k.type] || FRAMELIKE[k.type]) return shapeGeometry(k, nodeMatrix(k, ctx), ctx);
  if (k.type === "TEXT") {
    var tg = geometryToSubpaths(k.fillGeometry, nodeMatrix(k, ctx));
    if (tg.length) return tg;
  }
  return (await flattenGeometry(k, ctx)) || [];
}

function hasVisibleEffects(n) {
  var list = n.effects;
  if (!list || isMixed(list)) return false;
  return list.some(function (e) { return e && e.visible !== false; });
}

// A mask that a vector clip reproduces exactly: a shape whose outline is all that counts (a VECTOR
// mask, or an ALPHA mask painted with one opaque solid fill, no stroke and no effects).
function isPlainMask(k) {
  if (!SHAPES[k.type] || k.maskType === "LUMINANCE") return false;
  if (k.maskType === "VECTOR") return true;
  var f = visiblePaints(k.fills);
  if (f.length !== 1 || f[0].type !== "SOLID" || num(f[0].opacity, 1) < 1 || num(k.opacity, 1) < 1) return false;
  if (visiblePaints(k.strokes).length && (isMixed(k.strokeWeight) || num(k.strokeWeight, 0) > 0)) return false;
  return !hasVisibleEffects(k);
}

// Siblings back to front. A mask node clips the siblings above it (up to the next mask).
async function readChildren(kids, ctx) {
  var out = [];
  for (var i = 0; i < kids.length; i++) {
    var k = kids[i];
    if (k.isMask && k.visible !== false) {
      var j = i + 1;
      while (j < kids.length && !kids[j].isMask) j++;
      var inner = await readChildren(kids.slice(i + 1, j), ctx);
      // Luminance masks, masks that aren't plain shapes and masks named "VISIBLE" travel as a
      // matte (the mask node itself) to targets that can use one.
      var visibleMatte = /VISIBLE/.test(String(k.name || ""));
      if (inner.length && ctx.mattes && (visibleMatte || !isPlainMask(k))) {
        var matteNode = await readNode(k, ctx);
        if (matteNode) {
          out.push({
            kind: "group",
            name: k.name,
            id: k.id,
            opacity: 1,
            blendMode: "passThrough",
            matte: { node: matteNode, type: k.maskType === "LUMINANCE" ? "luma" : "alpha", inverted: false, visible: visibleMatte },
            children: inner,
          });
          i = j - 1;
          continue;
        }
      }
      var mask = await maskGeometry(k, ctx);
      if (inner.length) {
        if (mask.length) out.push({ kind: "group", name: k.name, id: k.id, opacity: 1, blendMode: "passThrough", mask: mask, children: inner });
        else {
          warn(ctx, "Mask " + quoteName(k.name) + " has no geometry; its contents were sent unmasked.");
          out = out.concat(inner);
        }
      }
      i = j - 1;
      continue;
    }
    var n = await readNode(k, ctx);
    if (n) out.push(n);
  }
  return out;
}

function withCommon(rec, node, effects, ctx) {
  var isGroup = rec.kind === "group" || rec.kind === "comp";
  var out = {
    kind: rec.kind,
    name: node.name,
    // text inside an instance comp names the main component's text node (SCHEMA comp `overrides`)
    id: node.type === "TEXT" && ctx && ctx.instance ? mainNodeId(node.id, ctx.instance) : node.id,
    opacity: r4(num(node.opacity, 1)),
    blendMode: readBlend(node.blendMode, isGroup),
  };
  if (effects && effects.length) out.effects = effects;
  for (var k in rec) if (!(k in out)) out[k] = rec[k];
  return out;
}

var READABLE = {
  GROUP: 1, FRAME: 1, COMPONENT: 1, COMPONENT_SET: 1, INSTANCE: 1, SECTION: 1, BOOLEAN_OPERATION: 1,
  VECTOR: 1, RECTANGLE: 1, ELLIPSE: 1, POLYGON: 1, STAR: 1, LINE: 1, TEXT: 1,
};

async function readNode(node, ctx) {
  if (!node || node.visible === false || node.type === "SLICE") return null;
  if (!READABLE[node.type]) return rasterNode(node, ctx, "CreativeLink has no equivalent for a " + String(node.type).toLowerCase().replace(/_/g, " "));
  var fx = readEffects(node, ctx);
  if (fx.raster) return rasterNode(node, ctx, fx.raster);
  if (has3d(node)) return rasterNode(node, ctx, "it has a 3D transform");
  var rec;
  if (node.type === "GROUP") rec = await readGroup(node, ctx);
  else if (FRAMELIKE[node.type]) rec = await readFrame(node, ctx);
  else if (node.type === "TEXT") rec = await readText(node, ctx);
  else rec = await readShape(node, ctx);
  if (rec && rec.raster) return rasterNode(node, ctx, rec.reason);
  return rec ? withCommon(rec, node, fx.effects, ctx) : null;
}

// --- text ------------------------------------------------------------------------------------

var SEGMENT_FIELDS = ["fontName", "fontSize", "fills", "letterSpacing", "lineHeight", "textCase", "textDecoration"];
var BASELINE_CACHE = {};

function styledSegments(node) {
  try {
    return node.getStyledTextSegments(SEGMENT_FIELDS.concat(["openTypeFeatures"]));
  } catch (e) {
    return node.getStyledTextSegments(SEGMENT_FIELDS);
  }
}

// Distance from the box top to the first baseline, measured on a probe text "H" (no descender),
// so it is exact for the font, size, line height and leading trim of the first character.
async function probeBaseline(fontName, fontSize, lineHeight, leadingTrim) {
  var key = JSON.stringify([fontName, fontSize, lineHeight, leadingTrim || null]);
  if (key in BASELINE_CACHE) return BASELINE_CACHE[key];
  var t = null, out = null;
  try {
    await figma.loadFontAsync({ family: "Inter", style: "Regular" });
    await figma.loadFontAsync(fontName);
    t = figma.createText();
    t.name = "CreativeLink temp";
    t.fontName = fontName;
    t.fontSize = fontSize;
    if (lineHeight && !isMixed(lineHeight)) t.lineHeight = lineHeight;
    if (leadingTrim && !isMixed(leadingTrim) && leadingTrim !== "NONE") {
      try {
        t.leadingTrim = leadingTrim;
      } catch (e) {}
    }
    t.textAutoResize = "WIDTH_AND_HEIGHT";
    t.characters = "H";
    var rb = t.absoluteRenderBounds, at = t.absoluteTransform;
    if (rb && rb.height > 0) out = rb.y + rb.height - at[1][2];
  } catch (e) {
    out = null;
  } finally {
    if (t && !t.removed) t.remove();
  }
  if (out === null || !isFinite(out)) out = estimateBaseline(fontSize, lineHeightPx(lineHeight, fontSize));
  BASELINE_CACHE[key] = out;
  return out;
}

// The colour of a run: its top solid paint, or the first stop of a gradient (SCHEMA: runs keep the
// first stop's colour when text `fills` carries the gradient). `quiet` when the gradient is sent too.
function runColour(fills, ctx, owner, quiet) {
  var vis = visiblePaints(fills);
  for (var i = vis.length - 1; i >= 0; i--) {
    var p = vis[i];
    if (p.type === "SOLID") return { rgb: rgbOf(p.color), opacity: r4(num(p.opacity, 1)) };
    if ((p.type === "GRADIENT_LINEAR" || p.type === "GRADIENT_RADIAL" || p.type === "GRADIENT_ANGULAR" || p.type === "GRADIENT_DIAMOND") && p.gradientStops && p.gradientStops.length) {
      if (!quiet) warn(ctx, "Text " + quoteName(owner) + " has a gradient fill; its first colour was used.");
      var s = p.gradientStops[0];
      return { rgb: rgbOf(s.color), opacity: r4(num(s.color && s.color.a, 1) * num(p.opacity, 1)) };
    }
    warn(ctx, "Text " + quoteName(owner) + " has an image fill; it was sent as black.");
    return { rgb: [0, 0, 0], opacity: 1 };
  }
  return { rgb: [0, 0, 0], opacity: 0 };
}

// Text strokes as a run `stroke` (SCHEMA: a stroke centred on the glyph outline, drawn over or under
// the fill). Figma's OUTSIDE stroke of width w is a centred 2w stroke under the fill; CENTER is a
// centred stroke over it; INSIDE has no exact equivalent and is sent as CENTER.
function textStroke(node, ctx) {
  var paints = visiblePaints(node.strokes);
  var weight = node.strokeWeight;
  if (!paints.length || isMixed(weight) || !(num(weight, 0) > 0)) return null;
  var label = quoteName(node.name);
  if (paints.length > 1) warn(ctx, "Text " + label + " has several stroke paints; only the top one was sent.");
  var p = paints[paints.length - 1], rgb, opacity;
  if (p.type === "SOLID") {
    rgb = rgbOf(p.color);
    opacity = num(p.opacity, 1);
  } else if (p.gradientStops && p.gradientStops.length) {
    warn(ctx, "The gradient stroke on text " + label + " was sent as its first colour.");
    rgb = rgbOf(p.gradientStops[0].color);
    opacity = num(p.gradientStops[0].color && p.gradientStops[0].color.a, 1) * num(p.opacity, 1);
  } else {
    warn(ctx, "The " + String(p.type).toLowerCase() + " stroke on text " + label + " was dropped.");
    return null;
  }
  var out = { rgb: rgb, opacity: r4(opacity), width: r4(weight), overFill: true };
  if (node.strokeAlign === "OUTSIDE") {
    out.width = r4(2 * weight);
    out.overFill = false;
  } else if (node.strokeAlign === "INSIDE") {
    warn(ctx, "The inside stroke on text " + label + " was sent as a centred stroke.");
  }
  return out;
}

// The text's own paints as SCHEMA text `fills`, when they hold a linear or radial gradient that runs
// can't express and the whole text shares them.
function textGradientFills(node, M, w, h, ctx) {
  if (isMixed(node.fills)) return null;
  var vis = visiblePaints(node.fills);
  if (!vis.some(function (p) { return p.type === "GRADIENT_LINEAR" || p.type === "GRADIENT_RADIAL"; })) return null;
  var out = [];
  for (var i = 0; i < vis.length; i++) {
    var lp = readPaint(vis[i], M, w, h, ctx, node.name);
    if (!lp) return null;
    out.push(lp);
  }
  return out;
}

async function readText(node, ctx) {
  var chars = node.characters;
  if (!chars) return null;
  var M = nodeMatrix(node, ctx), w = node.width, h = node.height;
  var box = decompose(M, w, h);
  if (box.flipped) warn(ctx, "Text " + quoteName(node.name) + " is mirrored; the mirroring was dropped.");
  var stroke = textStroke(node, ctx);
  var gradientFills = textGradientFills(node, M, w, h, ctx);
  var segs = styledSegments(node);
  var base = chars.replace(/[\n\u2028\u2029]/g, "\r");
  var pieces = [], runs = [];
  for (var i = 0; i < segs.length; i++) {
    var s = segs[i];
    var piece = base.slice(s.start, s.end);
    var size = num(s.fontSize, 12);
    var caps = "normal";
    if (s.textCase === "UPPER") caps = "allCaps";
    else if (s.textCase === "SMALL_CAPS" || s.textCase === "SMALL_CAPS_FORCED") caps = "smallCaps";
    else if (s.textCase === "LOWER") {
      var low = piece.toLowerCase();
      if (low.length === piece.length) piece = low;
    } else if (s.textCase === "TITLE") piece = titleCase(piece, s.start > 0 ? base.charAt(s.start - 1) : " ");
    pieces.push(piece);
    var colour = runColour(s.fills, ctx, node.name, !!gradientFills);
    var otf = s.openTypeFeatures || {};
    var family = s.fontName ? s.fontName.family : "Inter";
    var style = s.fontName ? s.fontName.style : "Regular";
    var run = {
      from: s.start,
      to: s.end,
      font: postScriptName(family, style),
      family: family,
      style: style,
      size: r4(size),
      rgb: colour.rgb,
      opacity: colour.opacity,
      tracking: trackingFromFigma(s.letterSpacing, size),
      leading: (function (v) { return v === null ? null : r4(v); })(lineHeightPx(s.lineHeight, size)),
      baselineShift: 0,
      hScale: 100,
      vScale: 100,
      caps: caps,
      baseline: otf.SUPS ? "superscript" : otf.SUBS ? "subscript" : "normal",
      underline: s.textDecoration === "UNDERLINE",
      strike: s.textDecoration === "STRIKETHROUGH",
    };
    if (stroke) run.stroke = { rgb: stroke.rgb.slice(), opacity: stroke.opacity, width: stroke.width, overFill: stroke.overFill };
    runs.push(run);
  }
  var text = pieces.join("");
  var align = TEXT_ALIGN_TO_CREATIVELINK[node.textAlignHorizontal] || "left";
  var rec = { kind: "text", text: text, runs: runs, align: align, rotation: r4(box.rotation) };
  if (gradientFills) rec.fills = gradientFills;
  if (node.textAutoResize === "WIDTH_AND_HEIGHT") {
    var first = segs[0] || {};
    var baseline = await probeBaseline(first.fontName || { family: "Inter", style: "Regular" }, num(first.fontSize, 12), first.lineHeight, node.leadingTrim);
    var ax = align === "center" ? w / 2 : align === "right" ? w : 0;
    var anchor = mApply(M, ax, baseline);
    rec.frame = { type: "point", x: r4(anchor[0]), y: r4(anchor[1]) };
  } else {
    if (node.textAlignVertical && node.textAlignVertical !== "TOP") {
      warn(ctx, "The vertical alignment of text " + quoteName(node.name) + " was dropped.");
    }
    rec.frame = { type: "area", x: r4(box.x), y: r4(box.y), width: r4(box.width), height: r4(box.height) };
  }
  return rec;
}

// --- scope, artboard and entry points ---------------------------------------------------------

function artboardOf(frame, ctx) {
  return {
    name: frame.name,
    width: r4(frame.width),
    height: r4(frame.height),
    background: simpleBackground(frame, mFrom(IDENTITY), ctx),
  };
}

// What the coordinates are measured from: a single selected top-level frame (its children are
// sent), the top-level frame holding the selection, or the selection bounds for loose nodes.
function resolveScope(items, ctx) {
  if (items.length === 1 && isArtboardNode(items[0])) {
    var f = items[0];
    return { unpack: f, items: items, inv: mInv(mFrom(f.absoluteTransform)) || mFrom(IDENTITY), artboard: artboardOf(f, ctx) };
  }
  var top = containerFrame(items[0]);
  if (top) {
    for (var i = 1; i < items.length; i++) {
      if (containerFrame(items[i]) !== top) {
        warn(ctx, "The selection spans several frames; positions are measured from " + quoteName(top.name) + ".");
        break;
      }
    }
    return { unpack: null, items: items, inv: mInv(mFrom(top.absoluteTransform)) || mFrom(IDENTITY), artboard: artboardOf(top, ctx) };
  }
  var b = unionBounds(items) || { x: 0, y: 0, width: 1, height: 1 };
  return {
    unpack: null,
    items: items,
    inv: mTranslate(-b.x, -b.y),
    artboard: { name: figma.currentPage.name, width: r4(b.width), height: r4(b.height), background: null },
  };
}

async function readLayers(args) {
  var items = orderedSelection();
  if (!items.length) throw lerr("NO_SELECTION", "Select something in Figma first.");
  var ctx = newReadContext(args);
  var scope = resolveScope(items, ctx);
  ctx.inv = scope.inv;
  var nodes = [];
  if (ctx.rasterAll) {
    var list = scope.unpack ? [scope.unpack] : scope.items;
    var flat = ctx.flatten && list.length > 1 ? await rasterSelection(list, ctx) : null;
    if (flat) nodes.push(flat);
    else {
      for (var i = 0; i < list.length; i++) {
        var img = await rasterNode(list[i], ctx, null);
        if (img) nodes.push(img);
      }
    }
  } else if (scope.unpack) {
    var bg = await frameBackground(scope.unpack, nodeMatrix(scope.unpack, ctx), ctx, !!scope.artboard.background);
    if (bg && !bg.raster) nodes.push(bg);
    nodes = nodes.concat(await readChildren(scope.unpack.children || [], ctx));
  } else {
    nodes = await readChildren(scope.items, ctx);
  }
  if (!nodes.length) warn(ctx, "Nothing in the selection could be sent.");
  return envelope("layers", scope.artboard, ctx, { nodes: nodes });
}

function selectedFrame(required) {
  var sel = figma.currentPage.selection;
  if (!sel.length) {
    if (required) throw lerr("NO_SELECTION", "Select a frame in Figma first.");
    return null;
  }
  if (FRAMELIKE[sel[0].type] && sel[0].type !== "SECTION") return sel[0];
  var top = containerFrame(sel[0]);
  if (!top && required) throw lerr("NO_SELECTION", "Select a frame, or something inside one, in Figma first.");
  return top;
}

async function readArtboard(args) {
  var ctx = newReadContext(args);
  var f = selectedFrame(true);
  return envelope("artboard", artboardOf(f, ctx), ctx, {});
}

async function readGuides(args) {
  var ctx = newReadContext(args);
  var f = selectedFrame(true);
  var guides = (f.guides || []).map(function (g) {
    return { orientation: g.axis === "X" ? "vertical" : "horizontal", position: r4(num(g.offset, 0)) };
  });
  if (!guides.length) warn(ctx, quoteName(f.name) + " has no guides.");
  return envelope("guides", artboardOf(f, ctx), ctx, { guides: guides });
}

function fallbackArtboard(ctx) {
  var f = selectedFrame(false);
  if (f) return artboardOf(f, ctx);
  return { name: figma.currentPage.name, width: 1920, height: 1080, background: null };
}

async function readSwatches(args) {
  var ctx = newReadContext(args);
  var styles = await figma.getLocalPaintStylesAsync();
  var swatches = [], skipped = 0;
  for (var i = 0; i < styles.length; i++) {
    var paints = visiblePaints(styles[i].paints);
    if (paints.length === 1 && paints[0].type === "SOLID") swatches.push({ name: styles[i].name, rgb: rgbOf(paints[0].color) });
    else skipped++;
  }
  if (skipped) warn(ctx, skipped + " paint style" + (skipped === 1 ? " is" : "s are") + " not a single solid colour and " + (skipped === 1 ? "was" : "were") + " skipped.");
  if (!swatches.length && !skipped) warn(ctx, "This file has no local paint styles.");
  return envelope("swatches", fallbackArtboard(ctx), ctx, { swatches: swatches });
}

// ---------------------------------------------------------------------------------------------
// BUILD: creativelink/2 → Figma
// ---------------------------------------------------------------------------------------------

function newBuildContext(args) {
  return {
    parent: null,
    autoLayout: false,
    warnings: [],
    warned: {},
    stats: { created: 0 },
    fonts: {},
    fontMap: null,
    quiet: !!(args && args.quiet),
  };
}

function subContext(ctx, parent) {
  var sub = {};
  for (var k in ctx) sub[k] = ctx[k];
  sub.parent = parent;
  sub.autoLayout = isAutoLayout(parent);
  return sub;
}

function isAutoLayout(node) {
  return !!(node && node.layoutMode && node.layoutMode !== "NONE");
}

function insideInstance(node) {
  for (var p = node.parent; p; p = p.parent) if (p.type === "INSTANCE") return true;
  return false;
}

// A single selected frame, component or section receives the build.
function selectedTarget() {
  var sel = figma.currentPage.selection;
  if (sel.length !== 1) return null;
  var n = sel[0];
  if ((n.type === "FRAME" || n.type === "COMPONENT" || n.type === "SECTION") && !insideInstance(n)) return n;
  return null;
}

function place(node, ctx) {
  ctx.parent.appendChild(node);
  if (ctx.autoLayout) {
    try {
      node.layoutPositioning = "ABSOLUTE";
    } catch (e) {}
  }
  return node;
}

function uniqueTopName(base) {
  base = String(base || "CreativeLink");
  var taken = {};
  var kids = figma.currentPage.children;
  for (var i = 0; i < kids.length; i++) taken[kids[i].name] = true;
  if (!taken[base]) return base;
  for (var n = 2; ; n++) if (!taken[base + " " + n]) return base + " " + n;
}

// New top-level frame for an artboard, 100 px right of everything on the page.
function createArtboardFrame(ab, ctx) {
  ab = ab || {};
  var others = figma.currentPage.children.slice();
  var f = figma.createFrame();
  f.name = uniqueTopName(ab.name || "CreativeLink");
  var w = Math.max(1, num(ab.width, 1920)), h = Math.max(1, num(ab.height, 1080));
  f.resize(w, h);
  if (ab.background) {
    var p = figmaPaint(ab.background, mFrom(IDENTITY), w, h, ctx);
    if (p) f.fills = [p];
  }
  var right = null, top = 0;
  for (var i = 0; i < others.length; i++) {
    var bb = others[i].absoluteBoundingBox;
    if (!bb) continue;
    if (right === null || bb.x + bb.width > right) {
      right = bb.x + bb.width;
      top = bb.y;
    }
  }
  f.x = right === null ? 0 : Math.round(right + 100);
  f.y = right === null ? 0 : Math.round(top);
  return f;
}

function figmaPaint(p, M, w, h, ctx) {
  if (!p || typeof p !== "object") return null;
  var opacity = clamp(num(p.opacity, 1), 0, 1);
  var blend = figmaBlend(p.blendMode || "normal", false, ctx);
  if (p.type === "solid") return { type: "SOLID", color: figmaRgb(p.rgb), opacity: opacity, blendMode: blend, visible: true };
  if (p.type === "gradient") {
    var radial = p.gradient === "radial";
    return {
      type: radial ? "GRADIENT_RADIAL" : "GRADIENT_LINEAR",
      gradientTransform: gradientTransformFor(radial ? "radial" : "linear", p.start, p.end, M, w, h),
      gradientStops: figmaStops(p.stops),
      opacity: opacity,
      blendMode: blend,
      visible: true,
    };
  }
  warn(ctx, "A " + quoteName(p.type) + " paint has no Figma equivalent and was skipped.");
  return null;
}

function figmaPaints(list, M, w, h, ctx) {
  var out = [];
  for (var i = 0; i < (list || []).length; i++) {
    var fp = figmaPaint(list[i], M, w, h, ctx);
    if (fp) out.push(fp);
  }
  return out;
}

var CAP_TO_FIGMA = { butt: "NONE", round: "ROUND", square: "SQUARE" };
var JOIN_TO_FIGMA = { miter: "MITER", round: "ROUND", bevel: "BEVEL" };
var ALIGN_TO_FIGMA = { center: "CENTER", inside: "INSIDE", outside: "OUTSIDE" };

function strokeKey(s) {
  return JSON.stringify([num(s.width, 1), s.cap || "butt", s.join || "miter", num(s.miterLimit, 4), s.dashes || [], s.align || "center"]);
}

// Applies one stroke style (from strokes[0]) with all their paints.
function applyStrokes(node, strokes, M, w, h, ctx) {
  var s0 = strokes[0];
  node.strokes = figmaPaints(strokes.map(function (s) { return s.paint; }), M, w, h, ctx);
  node.strokeWeight = Math.max(0, num(s0.width, 1));
  try {
    node.strokeAlign = ALIGN_TO_FIGMA[s0.align] || "CENTER";
  } catch (e) {}
  try {
    node.strokeJoin = JOIN_TO_FIGMA[s0.join] || "MITER";
  } catch (e) {}
  try {
    node.strokeCap = CAP_TO_FIGMA[s0.cap] || "NONE";
  } catch (e) {}
  try {
    node.strokeMiterLimit = Math.max(1, num(s0.miterLimit, 4));
  } catch (e) {}
  var dashes = (s0.dashes || []).map(function (d) { return Math.max(0, num(d, 0)); });
  try {
    node.dashPattern = dashes;
  } catch (e) {}
  if (num(s0.dashOffset, 0) !== 0 && dashes.length) warn(ctx, "Figma has no dash offset; dashes may start at a different place.");
}

function figmaEffect(e, ctx) {
  if (!e) return null;
  if (e.type === "dropShadow" || e.type === "innerShadow") {
    var c = figmaRgb(e.rgb);
    var out = {
      type: e.type === "dropShadow" ? "DROP_SHADOW" : "INNER_SHADOW",
      color: { r: c.r, g: c.g, b: c.b, a: clamp(num(e.opacity, 1), 0, 1) },
      offset: { x: num(e.x, 0), y: num(e.y, 0) },
      radius: Math.max(0, num(e.blur, 0)),
      spread: num(e.spread, 0),
      visible: true,
      blendMode: figmaBlend(e.blendMode || "normal", false, ctx),
    };
    if (out.type === "DROP_SHADOW") out.showShadowBehindNode = false;
    return out;
  }
  if (e.type === "layerBlur" || e.type === "backgroundBlur") {
    return { type: e.type === "layerBlur" ? "LAYER_BLUR" : "BACKGROUND_BLUR", radius: Math.max(0, num(e.radius, 0)), visible: true, blurType: "NORMAL" };
  }
  if (e.type === "outerGlow" || e.type === "innerGlow") {
    // Nearest Figma effect: a shadow with no offset. Photoshop's spread/choke is the solid share of
    // the glow's size; the rest is blur.
    var size = Math.max(0, num(e.size, 0));
    var solidPart = clamp(num(e.type === "outerGlow" ? e.spread : e.choke, 0), 0, 100) / 100;
    var rgb = e.rgb;
    if (!rgb && e.gradient && e.gradient.stops && e.gradient.stops.length) rgb = e.gradient.stops[0].rgb;
    if (e.gradient) warn(ctx, "A gradient glow became a single-colour shadow in Figma.");
    if (e.type === "innerGlow" && e.source === "center") warn(ctx, "An inner glow from the centre became an inner shadow from the edges in Figma.");
    var gc = figmaRgb(rgb || [255, 255, 190]);
    var glow = {
      type: e.type === "outerGlow" ? "DROP_SHADOW" : "INNER_SHADOW",
      color: { r: gc.r, g: gc.g, b: gc.b, a: clamp(num(e.opacity, 0.75), 0, 1) },
      offset: { x: 0, y: 0 },
      radius: size * (1 - solidPart),
      spread: size * solidPart,
      visible: true,
      blendMode: figmaBlend(e.blendMode || "screen", false, ctx),
    };
    if (glow.type === "DROP_SHADOW") glow.showShadowBehindNode = false;
    return glow;
  }
  warn(ctx, "Effect " + quoteName(e.type) + " has no Figma equivalent and was skipped.");
  return null;
}

// Figma's effect setters vary by version and node type (blurType, spread), so try simpler forms.
function assignEffects(node, effects, ctx) {
  var list = [];
  for (var i = 0; i < effects.length; i++) {
    var fe = figmaEffect(effects[i], ctx);
    if (fe) list.push(fe);
  }
  if (!list.length) return;
  var variants = [
    list,
    list.map(function (e) { var c = {}; for (var k in e) if (k !== "blurType") c[k] = e[k]; return c; }),
    list.map(function (e) { var c = {}; for (var k in e) if (k !== "blurType" && k !== "spread" && k !== "showShadowBehindNode") c[k] = e[k]; return c; }),
  ];
  for (var v = 0; v < variants.length; v++) {
    try {
      node.effects = variants[v];
      if (v === 2 && list.some(function (e) { return e.spread; })) warn(ctx, "Shadow spread isn't supported on " + quoteName(node.name) + " in Figma.");
      return;
    } catch (e) {}
  }
  warn(ctx, "Could not apply the effects of " + quoteName(node.name) + ".");
}

function applyCommon(node, n, ctx, isGroup) {
  if (n.name) node.name = String(n.name);
  node.opacity = clamp(num(n.opacity, 1), 0, 1);
  try {
    node.blendMode = figmaBlend(n.blendMode, isGroup, ctx);
  } catch (e) {}
  if (n.effects && n.effects.length) assignEffects(node, n.effects, ctx);
}

function makeVector(subs, ctx) {
  var prep = prepareSubpaths(subs || [], ctx);
  if (!prep.subs.length) return null;
  var b = subpathBounds(prep.subs);
  if (!isFinite(b[0])) return null;
  var v = figma.createVector();
  place(v, ctx);
  v.relativeTransform = mTranslate(b[0], b[1]);
  // Set after positioning: if Figma re-normalises the network it keeps the geometry in place.
  v.vectorPaths = [{ windingRule: prep.windingRule, data: subpathsToSvg(prep.subs, b[0], b[1]) }];
  return v;
}

function makeRect(hint, ctx) {
  var w = Math.max(0.01, num(hint.width, 0)), h = Math.max(0.01, num(hint.height, 0));
  var r = figma.createRectangle();
  place(r, ctx);
  r.resize(w, h);
  var rad = hint.radius;
  if (typeof rad === "number") rad = [rad, rad, rad, rad];
  if (rad && rad.length === 4) {
    r.topLeftRadius = Math.max(0, num(rad[0], 0));
    r.topRightRadius = Math.max(0, num(rad[1], 0));
    r.bottomRightRadius = Math.max(0, num(rad[2], 0));
    r.bottomLeftRadius = Math.max(0, num(rad[3], 0));
  }
  r.relativeTransform = boxMatrix(num(hint.x, 0), num(hint.y, 0), w, h, hint.rotation);
  return r;
}

function makeEllipse(hint, ctx) {
  var w = Math.max(0.01, num(hint.width, 0)), h = Math.max(0.01, num(hint.height, 0));
  var e = figma.createEllipse();
  place(e, ctx);
  e.resize(w, h);
  e.relativeTransform = boxMatrix(num(hint.x, 0), num(hint.y, 0), w, h, hint.rotation);
  return e;
}

// Live polygon/star (SCHEMA polygon/star hint; Figma uses the same inscribed-ellipse geometry).
function makePolyStar(hint, ctx) {
  var w = Math.max(0.01, num(hint.width, 0)), h = Math.max(0.01, num(hint.height, 0));
  var star = hint.type === "star";
  var node = star ? figma.createStar() : figma.createPolygon();
  place(node, ctx);
  try {
    node.resize(w, h);
    node.pointCount = Math.max(3, Math.round(num(hint.points, star ? 5 : 3)));
    if (star) node.innerRadius = clamp(num(hint.innerRatio, 0.382), 0, 1);
    if (num(hint.radius, 0) > 0) node.cornerRadius = num(hint.radius, 0);
    node.relativeTransform = boxMatrix(num(hint.x, 0), num(hint.y, 0), w, h, hint.rotation);
  } catch (e) {
    if (!node.removed) node.remove();
    throw e;
  }
  return node;
}

// A polygon/star hint is used only when its corners agree with the subpaths (SCHEMA: bounds within
// about 1 unit; corner rounding pulls the outline in by up to the radius).
function polyHintMatches(hint, subs) {
  if (!subs || !subs.length) return true;
  var b = subpathBounds(prepareSubpaths(subs, null).subs);
  if (!isFinite(b[0])) return true;
  var pts = polyHintPoints(hint), hb = [Infinity, Infinity, -Infinity, -Infinity];
  for (var i = 0; i < pts.length; i++) {
    hb[0] = Math.min(hb[0], pts[i][0]);
    hb[1] = Math.min(hb[1], pts[i][1]);
    hb[2] = Math.max(hb[2], pts[i][0]);
    hb[3] = Math.max(hb[3], pts[i][1]);
  }
  var tol = 1 + Math.max(0, num(hint.radius, 0));
  return Math.abs(b[0] - hb[0]) <= tol && Math.abs(b[1] - hb[1]) <= tol && Math.abs(b[2] - hb[2]) <= tol && Math.abs(b[3] - hb[3]) <= tol;
}

function usableHint(h, subs) {
  if (!h || !(num(h.width, 0) >= 0.01) || !(num(h.height, 0) >= 0.01)) return false;
  if (h.type === "rect" || h.type === "ellipse") return true;
  if (h.type === "polygon" || h.type === "star") return num(h.points, 0) >= 3 && polyHintMatches(h, subs);
  return false;
}

function makeHintShape(hint, ctx) {
  if (hint.type === "rect") return makeRect(hint, ctx);
  if (hint.type === "ellipse") return makeEllipse(hint, ctx);
  return makePolyStar(hint, ctx);
}

var BOOLEAN_TO_FIGMA = { add: "union", subtract: "subtract", intersect: "intersect", xor: "exclude" };

// SCHEMA shape `boolean` → a live Figma boolean of its operands (figma.union / subtract / intersect /
// exclude; each combines the children bottom first, as `op` does). Null when it can't be built.
async function makeBoolean(b, ctx, label) {
  var fn = b && figma[BOOLEAN_TO_FIGMA[b.op]];
  var operands = (b && b.operands) || [];
  if (typeof fn !== "function" || operands.length < 2) return null;
  var built = [];
  try {
    for (var i = 0; i < operands.length; i++) {
      var o = operands[i];
      if (!o || typeof o !== "object") continue;
      var node = null;
      if (o.boolean) node = await makeBoolean(o.boolean, ctx, o.name || label);
      if (!node && usableHint(o.hint, o.subpaths)) node = makeHintShape(o.hint, ctx);
      if (!node) node = makeVector(o.subpaths, ctx);
      if (!node) continue;
      if (o.name) node.name = String(o.name);
      // operand paints don't show (the boolean paints the result), but a fill keeps every operand solid
      node.fills = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
      node.strokes = [];
      built.push(node);
    }
    if (built.length < 2) throw new Error("fewer than two operands");
    var before = ctx.autoLayout ? unionBounds(built) : null;
    var res = fn.call(figma, built, ctx.parent);
    if (ctx.autoLayout) {
      try {
        res.layoutPositioning = "ABSOLUTE";
      } catch (e) {}
      var after = res.absoluteBoundingBox;
      if (before && after) {
        res.x += before.x - after.x;
        res.y += before.y - after.y;
      }
    }
    return res;
  } catch (e) {
    warn(ctx, "The live boolean " + quoteName(label || "shape") + " couldn't be rebuilt (" + errText(e) + "); its flattened outline was used.");
    for (var k = 0; k < built.length; k++) if (!built[k].removed) built[k].remove();
    return null;
  }
}

// Node-local → build-parent matrix and size, read back from Figma (after any normalisation).
function localFrame(node) {
  return { M: mFrom(node.relativeTransform), w: node.width, h: node.height };
}

function wrapGroup(nodes, ctx) {
  var before = ctx.autoLayout ? unionBounds(nodes) : null;
  var g = figma.group(nodes, ctx.parent);
  if (ctx.autoLayout) {
    try {
      g.layoutPositioning = "ABSOLUTE";
    } catch (e) {}
    var after = g.absoluteBoundingBox;
    if (before && after) {
      g.x += before.x - after.x;
      g.y += before.y - after.y;
    }
  }
  return g;
}

async function buildShape(n, ctx) {
  var node = null;
  if (n.boolean && n.boolean.operands) node = await makeBoolean(n.boolean, ctx, n.name);
  if (!node && usableHint(n.hint, n.subpaths)) node = makeHintShape(n.hint, ctx);
  if (!node) node = makeVector(n.subpaths, ctx);
  if (!node) return null;
  ctx.stats.created++;
  try {
    var lf = localFrame(node);
    node.fills = figmaPaints(n.fills, lf.M, lf.w, lf.h, ctx);
    var strokes = (n.strokes || []).filter(function (s) { return s && s.paint; });
    if (!strokes.length) {
      node.strokes = [];
      applyCommon(node, n, ctx, false);
      return node;
    }
    // Figma has one stroke style per node: strokes with different settings go on stacked copies.
    var groups = [], byKey = {};
    for (var i = 0; i < strokes.length; i++) {
      var key = strokeKey(strokes[i]);
      if (!byKey[key] || byKey[key] !== groups[groups.length - 1]) {
        byKey[key] = [];
        groups.push(byKey[key]);
      }
      byKey[key].push(strokes[i]);
    }
    applyStrokes(node, groups[0], lf.M, lf.w, lf.h, ctx);
    await applyArrows(node, groups[0], ctx);
    if (groups.length === 1) {
      applyCommon(node, n, ctx, false);
      return node;
    }
    var stack = [node];
    for (var gi = 1; gi < groups.length; gi++) {
      var copy = node.clone();
      place(copy, ctx);
      copy.relativeTransform = mFrom(node.relativeTransform);
      copy.fills = [];
      applyStrokes(copy, groups[gi], lf.M, lf.w, lf.h, ctx);
      copy.name = (n.name || "Shape") + " stroke " + (gi + 1);
      stack.push(copy);
      ctx.stats.created++;
    }
    node.name = (n.name || "Shape") + " fill";
    var g = wrapGroup(stack, ctx);
    ctx.stats.created++;
    applyCommon(g, n, ctx, true);
    return g;
  } catch (e) {
    if (!node.removed) node.remove();
    throw e;
  }
}

// Stroke arrows → per-vertex caps on the ends of the vector network (the first and last open end).
async function applyArrows(node, strokes, ctx) {
  var arrows = null;
  for (var i = 0; i < strokes.length && !arrows; i++) if (strokes[i].arrows) arrows = strokes[i].arrows;
  if (!arrows || node.type !== "VECTOR") return;
  var start = ARROW_TO_FIGMA[arrows[0]], end = ARROW_TO_FIGMA[arrows[1]];
  if (!start && !end) return;
  var net;
  try {
    net = JSON.parse(JSON.stringify(node.vectorNetwork));
  } catch (e) {
    return;
  }
  var deg = net.vertices.map(function () { return 0; });
  net.segments.forEach(function (sg) { deg[sg.start]++; deg[sg.end]++; });
  var ends = [];
  for (var k = 0; k < deg.length; k++) if (deg[k] === 1) ends.push(k);
  if (ends.length < 2) {
    warn(ctx, "Arrowheads on " + quoteName(node.name) + " need an open path; skipped.");
    return;
  }
  if (start) net.vertices[ends[0]].strokeCap = start;
  if (end) net.vertices[ends[ends.length - 1]].strokeCap = end;
  if (typeof node.setVectorNetworkAsync === "function") await node.setVectorNetworkAsync(net);
  else node.vectorNetwork = net;
}

function askUi(type, payload, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var id = "u" + ++UI_SEQ;
    var timer = setTimeout(function () {
      delete UI_PENDING[id];
      reject(new Error("The plugin window did not answer."));
    }, timeoutMs || 30000);
    UI_PENDING[id] = { resolve: resolve, reject: reject, timer: timer };
    var msg = { type: type, id: id };
    for (var k in payload) msg[k] = payload[k];
    figma.ui.postMessage(msg);
  });
}
var UI_SEQ = 0;
var UI_PENDING = {};

// Bytes → Figma image hash. `scale` is how much the stored image was shrunk to fit Figma's limit.
async function imageHashFor(data, name, ctx) {
  var bytes = figma.base64Decode(data);
  var size = imageSize(bytes);
  var scale = 1;
  if (size && (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE)) {
    var reply = await askUi("downscale", { bytes: bytes, max: MAX_IMAGE_SIDE });
    bytes = reply.bytes;
    scale = MAX_IMAGE_SIDE / Math.max(size.width, size.height);
    warn(ctx, "Image " + quoteName(name) + " was larger than Figma's " + MAX_IMAGE_SIDE + " px limit and was scaled down.");
  }
  return { hash: figma.createImage(bytes).hash, size: size, scale: scale };
}

var SCALE_MODE_TO_FIGMA = { fill: "FILL", fit: "FIT", crop: "CROP", tile: "TILE", stretch: "CROP" };

function isMatrix(t) {
  return !!(t && t.length === 2 && t[0] && t[1] && t[0].length === 3 && t[1].length === 3 && t[0].concat(t[1]).every(function (v) { return typeof v === "number" && isFinite(v); }));
}

// SCHEMA image `fit` and `filters` → a Figma image paint. Without `fit` the pixels are the visible
// image, stretched to the box (CROP with the identity transform).
function imagePaintFor(n, img, ctx) {
  var paint = { type: "IMAGE", imageHash: img.hash, scaleMode: "CROP", imageTransform: mFrom(IDENTITY) };
  var fit = n.fit && typeof n.fit === "object" ? n.fit : null;
  if (fit) {
    var mode = SCALE_MODE_TO_FIGMA[fit.mode];
    if (!mode) warn(ctx, "Image " + quoteName(n.name) + " has an unknown fit " + quoteName(fit.mode) + "; it was stretched to its box.");
    else if (mode === "CROP") {
      if (fit.mode === "crop" && isMatrix(fit.transform)) paint.imageTransform = mFrom(fit.transform);
    } else {
      paint = { type: "IMAGE", imageHash: img.hash, scaleMode: mode };
      if (mode === "TILE") paint.scalingFactor = Math.max(0.01, num(fit.scale, 1) / img.scale);
    }
  }
  if (n.filters && typeof n.filters === "object") {
    var filters = {}, any = false;
    for (var i = 0; i < IMAGE_FILTER_KEYS.length; i++) {
      var k = IMAGE_FILTER_KEYS[i], v = num(n.filters[k], 0);
      if (v !== 0) {
        filters[k] = clamp(v, -1, 1);
        any = true;
      }
    }
    if (any) paint.filters = filters;
  }
  return paint;
}

async function buildImageBox(n, data, ctx) {
  if (!data) {
    warn(ctx, "Image " + quoteName(n.name) + " arrived without pixels and was skipped.");
    return null;
  }
  var img = await imageHashFor(data, n.name, ctx);
  var w = num(n.width, img.size ? img.size.width : 100), h = num(n.height, img.size ? img.size.height : 100);
  var r = figma.createRectangle();
  place(r, ctx);
  ctx.stats.created++;
  try {
    r.resize(Math.max(0.01, w), Math.max(0.01, h));
    r.fills = [imagePaintFor(n, img, ctx)];
    r.relativeTransform = boxMatrix(num(n.x, 0), num(n.y, 0), Math.max(0.01, w), Math.max(0.01, h), n.rotation);
    applyCommon(r, n, ctx, false);
  } catch (e) {
    if (!r.removed) r.remove();
    throw e;
  }
  return r;
}

async function buildImage(n, ctx) {
  if (n.ext && !/^(png|jpe?g|gif)$/i.test(n.ext)) warn(ctx, "Image " + quoteName(n.name) + " is " + n.ext + "; Figma reads PNG, JPEG and GIF.");
  return buildImageBox(n, n.data, ctx);
}

async function buildSequence(n, ctx) {
  var data = n.data || (n.frames && n.frames[0] && n.frames[0].data) || null;
  warn(ctx, "Figma has no image sequences; the first frame of " + quoteName(n.name || "sequence") + " was placed.");
  return buildImageBox(n, data, ctx);
}

// SCHEMA group `matte` → a Figma mask layer (ALPHA or LUMINANCE) under the children, plus an unmasked
// copy below it when the matte is `visible`. A vector `mask` as well wraps the result in a second,
// vector-masked group so the two clips nest.
async function buildMatteGroup(n, ctx) {
  var m = n.matte, label = quoteName(n.name || "group");
  var parts = [];
  if (m.visible) {
    var shown = await buildNode(m.node, ctx);
    if (shown) {
      shown.name = (m.node.name || "Matte") + " (visible)";
      parts.push(shown);
    }
  }
  var maskNode = await buildNode(m.node, ctx);
  if (maskNode) {
    maskNode.isMask = true;
    try {
      maskNode.maskType = m.type === "luma" ? "LUMINANCE" : "ALPHA";
    } catch (e) {
      warn(ctx, "Figma refused the " + (m.type === "luma" ? "luminance" : "alpha") + " mask of " + label + ".");
    }
    if (m.inverted) warn(ctx, "Figma has no inverted masks; the matte of " + label + " was applied as is.");
    parts.push(maskNode);
  } else warn(ctx, "The matte of " + label + " couldn't be built; its contents are unmasked.");
  var kids = n.children || [], count = 0;
  for (var i = 0; i < kids.length; i++) {
    var built = await buildNode(kids[i], ctx);
    if (built) {
      parts.push(built);
      count++;
    }
  }
  if (!count) {
    parts.forEach(function (p) { if (!p.removed) p.remove(); });
    return null;
  }
  var g = wrapGroup(parts, ctx);
  ctx.stats.created++;
  if (n.mask && n.mask.length) {
    var vec = makeVector(n.mask, ctx);
    if (vec) {
      g.name = (n.name || "Group") + " matte";
      g.opacity = 1;
      vec.name = (n.name || "Group") + " mask";
      vec.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
      vec.strokes = [];
      vec.isMask = true;
      try {
        vec.maskType = "VECTOR";
      } catch (e) {}
      var outer = wrapGroup([vec, g], ctx);
      if (outer.children[0] !== vec) outer.insertChild(0, vec);
      ctx.stats.created += 2;
      applyCommon(outer, n, ctx, true);
      return outer;
    }
  }
  applyCommon(g, n, ctx, true);
  return g;
}

async function buildGroup(n, ctx) {
  if (n.matte && typeof n.matte === "object" && n.matte.node) return buildMatteGroup(n, ctx);
  var parts = [], maskNode = null;
  if (n.mask && n.mask.length) {
    maskNode = makeVector(n.mask, ctx);
    if (maskNode) {
      maskNode.name = (n.name || "Group") + " mask";
      maskNode.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
      maskNode.strokes = [];
      maskNode.isMask = true;
      try {
        maskNode.maskType = "VECTOR";
      } catch (e) {}
      parts.push(maskNode);
    }
  }
  var kids = n.children || [];
  for (var i = 0; i < kids.length; i++) {
    var built = await buildNode(kids[i], ctx);
    if (built) parts.push(built);
  }
  if (parts.length === (maskNode ? 1 : 0)) {
    if (maskNode) maskNode.remove();
    return null;
  }
  if (maskNode) ctx.stats.created++;
  var g = wrapGroup(parts, ctx);
  if (maskNode && g.children[0] !== maskNode) g.insertChild(0, maskNode);
  ctx.stats.created++;
  applyCommon(g, n, ctx, true);
  return g;
}

async function buildComp(n, ctx) {
  var w = Math.max(1, num(n.width, 100)), h = Math.max(1, num(n.height, 100));
  var f = figma.createFrame();
  place(f, ctx);
  ctx.stats.created++;
  f.resize(w, h);
  f.relativeTransform = mTranslate(num(n.x, 0), num(n.y, 0));
  f.clipsContent = true;
  var bg = n.background ? figmaPaint(n.background, mFrom(IDENTITY), w, h, ctx) : null;
  f.fills = bg ? [bg] : [];
  var sub = subContext(ctx, f);
  var kids = n.children || [];
  for (var i = 0; i < kids.length; i++) await buildNode(kids[i], sub);
  applyCommon(f, n, ctx, true);
  return f;
}

// --- fonts and text ---------------------------------------------------------------------------

async function fontMap() {
  if (FONT_MAP) return FONT_MAP;
  FONT_MAP = {};
  try {
    var list = await figma.listAvailableFontsAsync();
    for (var i = 0; i < list.length; i++) {
      var fn = list[i].fontName;
      FONT_MAP[fontKey(fn.family + "-" + fn.style)] = fn;
      if (/^regular$/i.test(fn.style)) FONT_MAP[fontKey(fn.family)] = FONT_MAP[fontKey(fn.family)] || fn;
    }
  } catch (e) {}
  return FONT_MAP;
}
var FONT_MAP = null;
var FALLBACK_FONT = { family: "Inter", style: "Regular" };

async function tryLoad(font) {
  try {
    await figma.loadFontAsync(font);
    return true;
  } catch (e) {
    return false;
  }
}

// Run → a loaded FontName: family/style, then the PostScript name, then Inter Regular.
// Variable-font instance names from Adobe apps: "Inter_650.000wght_0ital" → {wght: 650, ital: 0}.
function fontAxes(psName) {
  if (!psName || String(psName).indexOf("_") < 0) return null;
  var parts = String(psName).split("_"), axes = null;
  for (var i = 1; i < parts.length; i++) {
    var m = /^(-?\d+(?:\.\d+)?)([A-Za-z]{4})$/.exec(parts[i]);
    if (m) (axes = axes || {})[m[2]] = parseFloat(m[1]);
  }
  return axes;
}

var WEIGHT_STYLES = [
  [100, ["Thin", "Hairline"]], [200, ["ExtraLight", "Extra Light", "UltraLight"]], [300, ["Light"]],
  [400, ["Regular", "Normal", "Book"]], [500, ["Medium"]], [600, ["SemiBold", "Semi Bold", "Semibold", "DemiBold"]],
  [700, ["Bold"]], [800, ["ExtraBold", "Extra Bold", "UltraBold", "Heavy"]], [900, ["Black", "Heavy"]],
];

// The plugin API can't set variable font axes: pick the family's named style nearest the weight axis.
async function nearestWeightFont(run, axes) {
  if (!run.family) return null;
  var wght = typeof axes.wght === "number" ? axes.wght : 400;
  var italic = axes.ital === 1 || axes.slnt < 0 || /italic/i.test(String(run.font).split("_")[0]);
  var order = WEIGHT_STYLES.slice().sort(function (a, b) { return Math.abs(a[0] - wght) - Math.abs(b[0] - wght); });
  for (var i = 0; i < order.length; i++) {
    for (var j = 0; j < order[i][1].length; j++) {
      var style = order[i][1][j];
      if (italic) style = style === "Regular" ? "Italic" : style + " Italic";
      if (await tryLoad({ family: run.family, style: style })) return { family: run.family, style: style };
    }
  }
  return null;
}

async function resolveFont(run, ctx) {
  var key = [run.font || "", run.family || "", run.style || ""].join("|");
  if (ctx.fonts[key]) return ctx.fonts[key];
  var found = null;
  var axes = fontAxes(run.font);
  if (axes) {
    found = await nearestWeightFont(run, axes);
    if (found) warn(ctx, "Figma plugins can't set variable font axes; " + run.font + " became " + found.family + " " + found.style + ".");
  }
  if (!found && run.family && (await tryLoad({ family: run.family, style: run.style || "Regular" }))) {
    found = { family: run.family, style: run.style || "Regular" };
  }
  if (!found && (run.font || run.family)) {
    var map = await fontMap();
    var cands = [];
    if (run.font) cands.push(fontKey(run.font), fontKey(String(run.font).replace(/(PS)?MT$/, "")));
    if (run.family) cands.push(fontKey(run.family + "-" + (run.style || "Regular")), fontKey(run.family));
    for (var i = 0; i < cands.length && !found; i++) {
      var fn = map[cands[i]];
      if (fn && (await tryLoad(fn))) found = { family: fn.family, style: fn.style };
    }
  }
  if (!found) {
    await figma.loadFontAsync(FALLBACK_FONT);
    found = FALLBACK_FONT;
    var label = run.family ? run.family + " " + (run.style || "Regular") : run.font || "an unnamed font";
    var text = "Font " + quoteName(String(label).trim()) + " isn't available in Figma; used Inter Regular.";
    if (!ctx.warned[text]) figma.notify("CreativeLink: " + text, { timeout: 6000 });
    warn(ctx, text);
  }
  ctx.fonts[key] = found;
  return found;
}

var CASE_TO_FIGMA = { allCaps: "UPPER", smallCaps: "SMALL_CAPS", normal: "ORIGINAL" };

// Figma has no type on a path: point text where the text starts (by alignment), turned to the path's
// direction there. The path is sampled as a polyline, which is plenty for an anchor and an angle.
function pathTextAsPoint(n, ctx) {
  var sp = n.frame.path, pts = [];
  var segs = sp.closed ? sp.points.length : sp.points.length - 1;
  for (var i = 0; i < segs; i++) {
    var A = sp.points[i], B = sp.points[(i + 1) % sp.points.length];
    for (var k = i === 0 ? 0 : 1; k <= 24; k++) {
      var t = k / 24, u = 1 - t;
      pts.push([
        u * u * u * A[0] + 3 * u * u * t * A[4] + 3 * u * t * t * B[2] + t * t * t * B[0],
        u * u * u * A[1] + 3 * u * u * t * A[5] + 3 * u * t * t * B[3] + t * t * t * B[1],
      ]);
    }
  }
  var cum = [0];
  for (var j = 1; j < pts.length; j++) cum.push(cum[j - 1] + Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]));
  var L = cum[cum.length - 1];
  var s0 = num(n.frame.start, 0), e0 = typeof n.frame.end === "number" ? n.frame.end : L;
  var d = n.align === "center" || n.align === "justifyCenter" ? (s0 + e0) / 2 : n.align === "right" || n.align === "justifyRight" ? e0 : s0;
  d = clamp(d, 0, L);
  var q = 1;
  while (q < cum.length - 1 && cum[q] < d) q++;
  var f = cum[q] > cum[q - 1] ? (d - cum[q - 1]) / (cum[q] - cum[q - 1]) : 0;
  var x = pts[q - 1][0] + (pts[q][0] - pts[q - 1][0]) * f, y = pts[q - 1][1] + (pts[q][1] - pts[q - 1][1]) * f;
  var out = Object.assign({}, n, { frame: { type: "point", x: x, y: y }, rotation: (Math.atan2(pts[q][1] - pts[q - 1][1], pts[q][0] - pts[q - 1][0]) * 180) / Math.PI });
  warn(ctx, "Figma has no text on a path; " + quoteName(n.name || "text") + " became straight text at the path's start.");
  return out;
}

// Text `fills` (a gradient the runs can't carry) over the whole text, laid out in the final box, and
// the run `stroke` as the node's stroke (Figma has one per text node; the first run's wins). A stroke
// under the fill is an OUTSIDE stroke of half the width.
function applyTextPaint(t, n, runs, ctx) {
  if (n.fills && n.fills.length) {
    var lf = localFrame(t);
    var paints = figmaPaints(n.fills, lf.M, lf.w, lf.h, ctx);
    if (paints.length) t.fills = paints;
  }
  var stroke = null, differs = false;
  for (var i = 0; i < runs.length; i++) {
    var s = runs[i].run.stroke;
    if (!s || !(num(s.width, 0) > 0)) continue;
    if (!stroke) stroke = s;
    else if (JSON.stringify(s) !== JSON.stringify(stroke)) differs = true;
  }
  if (!stroke) return;
  if (differs) warn(ctx, "Figma has one stroke per text; " + quoteName(n.name || "text") + " uses the first run's.");
  var over = stroke.overFill !== false;
  t.strokes = [{ type: "SOLID", color: figmaRgb(stroke.rgb), opacity: clamp(num(stroke.opacity, 1), 0, 1) }];
  t.strokeWeight = over ? num(stroke.width, 1) : num(stroke.width, 1) / 2;
  try {
    t.strokeAlign = over ? "CENTER" : "OUTSIDE";
  } catch (e) {}
}

async function buildText(n, ctx) {
  if (n.frame && n.frame.type === "path" && n.frame.path && n.frame.path.points && n.frame.path.points.length > 1) n = pathTextAsPoint(n, ctx);
  var raw = String(n.text || "");
  if (!raw.length) return null;
  // 1:1 character swaps keep run indices valid.
  var text = raw.replace(/\r/g, "\n").replace(/\u0003/g, "\u2028");
  var runs = (n.runs || []).filter(function (r) { return r && num(r.to, 0) > num(r.from, 0); });
  if (!runs.length) runs = [{ from: 0, to: text.length, family: "Inter", style: "Regular", size: 12, rgb: [0, 0, 0], opacity: 1 }];
  await figma.loadFontAsync(FALLBACK_FONT);
  for (var i = 0; i < runs.length; i++) runs[i] = { run: runs[i], font: await resolveFont(runs[i], ctx) };

  var t = figma.createText();
  place(t, ctx);
  ctx.stats.created++;
  try {
    t.fontName = runs[0].font;
    t.characters = text;
    var len = text.length, odd = {};
    for (var j = 0; j < runs.length; j++) {
      var r = runs[j].run, a = clamp(Math.floor(num(r.from, 0)), 0, len), b = clamp(Math.floor(num(r.to, len)), 0, len);
      if (b <= a) continue;
      try {
        t.setRangeFontName(a, b, runs[j].font);
        if (num(r.size, 0) > 0) t.setRangeFontSize(a, b, Math.max(1, r.size));
        t.setRangeFills(a, b, [{ type: "SOLID", color: figmaRgb(r.rgb), opacity: clamp(num(r.opacity, 1), 0, 1) }]);
        t.setRangeLetterSpacing(a, b, letterSpacingFromTracking(r.tracking));
        t.setRangeLineHeight(a, b, num(r.leading, 0) > 0 ? { unit: "PIXELS", value: r.leading } : { unit: "AUTO" });
        t.setRangeTextCase(a, b, CASE_TO_FIGMA[r.caps] || "ORIGINAL");
        if (r.underline && r.strike) odd.decoration = true;
        t.setRangeTextDecoration(a, b, r.underline ? "UNDERLINE" : r.strike ? "STRIKETHROUGH" : "NONE");
      } catch (e) {
        warn(ctx, "Some styling of text " + quoteName(n.name) + " could not be applied: " + errText(e));
      }
      if (r.baseline && r.baseline !== "normal") odd.baseline = true;
      if (num(r.baselineShift, 0) !== 0) odd.shift = true;
      if (num(r.hScale, 100) !== 100 || num(r.vScale, 100) !== 100) odd.scale = true;
    }
    var label = quoteName(n.name || "text");
    if (odd.baseline) warn(ctx, "Superscript and subscript in " + label + " aren't settable from a Figma plugin and were dropped.");
    if (odd.shift) warn(ctx, "Figma has no baseline shift; it was dropped from " + label + ".");
    if (odd.scale) warn(ctx, "Figma has no horizontal/vertical text scale; it was dropped from " + label + ".");
    if (odd.decoration) warn(ctx, "Figma can't underline and strike through at once; " + label + " keeps the underline.");
    var al = n.align || "left";
    t.textAlignHorizontal = al === "center" ? "CENTER" : al === "right" ? "RIGHT" : al.indexOf("justify") === 0 ? "JUSTIFIED" : "LEFT";

    var fr = n.frame || { type: "point", x: 0, y: 0 };
    var rot = num(n.rotation, 0);
    if (fr.type === "area") {
      var w = Math.max(1, num(fr.width, 100)), h = Math.max(1, num(fr.height, 20));
      t.textAutoResize = "NONE";
      t.resize(w, h);
      t.relativeTransform = boxMatrix(num(fr.x, 0), num(fr.y, 0), w, h, rot);
    } else {
      t.textAutoResize = "WIDTH_AND_HEIGHT";
      var r0 = runs[0].run;
      var lh = num(r0.leading, 0) > 0 ? { unit: "PIXELS", value: r0.leading } : { unit: "AUTO" };
      var baseline = await probeBaseline(runs[0].font, Math.max(1, num(r0.size, 12)), lh, null);
      var tw = t.width;
      var ax = al === "center" || al === "justifyCenter" ? tw / 2 : al === "right" || al === "justifyRight" ? tw : 0;
      // Baseline anchor → top-left: rotate the local offset (ax, baseline) about the anchor.
      var th = (rot * Math.PI) / 180, cos = Math.cos(th), sin = Math.sin(th);
      var X = num(fr.x, 0), Y = num(fr.y, 0);
      t.relativeTransform = [
        [cos, -sin, X - cos * ax + sin * baseline],
        [sin, cos, Y - sin * ax - cos * baseline],
      ];
    }
    applyTextPaint(t, n, runs, ctx);
    applyCommon(t, n, ctx, false);
  } catch (e) {
    if (!t.removed) t.remove();
    throw e;
  }
  return t;
}

// --- dispatch ---------------------------------------------------------------------------------

async function buildNode(n, ctx) {
  if (!n || typeof n !== "object") return null;
  try {
    if (n.kind === "shape") return await buildShape(n, ctx);
    if (n.kind === "text") return await buildText(n, ctx);
    if (n.kind === "image") return await buildImage(n, ctx);
    if (n.kind === "group") return await buildGroup(n, ctx);
    if (n.kind === "comp") return await buildComp(n, ctx);
    if (n.kind === "sequence") return await buildSequence(n, ctx);
    if (n.kind === "adjustment") {
      var type = n.adjustment && n.adjustment.type ? " (" + n.adjustment.type + ")" : "";
      warn(ctx, "Figma has no adjustment layers; " + quoteName(n.name || "adjustment") + type + " was skipped.");
      return null;
    }
    warn(ctx, "Unknown layer kind " + quoteName(n.kind) + " was skipped.");
  } catch (e) {
    warn(ctx, "Could not build " + quoteName(n.name || n.kind) + ": " + errText(e));
  }
  return null;
}

// creativelink/1 used singular fill/stroke.
function upgradeNodes(nodes) {
  for (var i = 0; i < (nodes || []).length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (!n.fills && "fill" in n) n.fills = n.fill ? [n.fill] : [];
    if (!n.strokes && "stroke" in n) n.strokes = n.stroke ? [n.stroke] : [];
    upgradeNodes(n.children);
  }
}

function finish(nodes, focus) {
  figma.currentPage.selection = nodes;
  if (focus && focus.length) figma.viewport.scrollAndZoomIntoView(focus);
  figma.commitUndo();
}

async function buildDocument(doc, args) {
  if (!doc || typeof doc !== "object") throw lerr("BAD_REQUEST", "There was no document to build.");
  if (doc.format && doc.format !== CREATIVELINK_FORMAT && doc.format !== "creativelink/1") {
    throw lerr("BAD_REQUEST", "Unsupported format " + quoteName(doc.format) + ".");
  }
  upgradeNodes(doc.nodes);
  var ctx = newBuildContext(args);
  var kind = doc.kind || "layers";
  if (kind === "layers" || kind === "sequence") return buildLayers(doc, ctx);
  if (kind === "artboard") return buildArtboard(doc, ctx);
  if (kind === "guides") return buildGuides(doc, ctx);
  if (kind === "swatches") return buildSwatches(doc, ctx);
  throw lerr("UNSUPPORTED", "Figma can't receive " + kind + ".");
}

function buildResult(ctx, extra) {
  var out = { created: ctx.stats.created, document: figma.root.name };
  for (var k in extra) out[k] = extra[k];
  out.warnings = ctx.warnings;
  return out;
}

async function buildLayers(doc, ctx) {
  var target = selectedTarget(), fresh = false;
  if (!target) {
    target = createArtboardFrame(doc.artboard, ctx);
    fresh = true;
  }
  ctx.parent = target;
  ctx.autoLayout = isAutoLayout(target);
  var made = [], nodes = doc.nodes || [];
  for (var i = 0; i < nodes.length; i++) {
    var n = await buildNode(nodes[i], ctx);
    if (n) made.push(n);
  }
  finish(made.length ? made : [target], fresh ? [target] : made);
  return buildResult(ctx, { frame: target.name });
}

async function buildArtboard(doc, ctx) {
  var f = createArtboardFrame(doc.artboard, ctx);
  ctx.stats.created = 1;
  finish([f], [f]);
  return buildResult(ctx, { frame: f.name });
}

async function buildGuides(doc, ctx) {
  var target = selectedTarget();
  if (target && target.type === "SECTION") target = null;
  if (!target) {
    var sel = figma.currentPage.selection;
    target = sel.length ? containerFrame(sel[0]) : null;
  }
  if (!target) target = createArtboardFrame(doc.artboard, ctx);
  var add = (doc.guides || [])
    .filter(function (g) { return g && isFinite(g.position); })
    .map(function (g) { return { axis: g.orientation === "vertical" ? "X" : "Y", offset: num(g.position, 0) }; });
  target.guides = (target.guides || []).concat(add);
  ctx.stats.created = add.length;
  finish([target], [target]);
  return buildResult(ctx, { frame: target.name });
}

async function buildSwatches(doc, ctx) {
  var styles = await figma.getLocalPaintStylesAsync();
  var byName = {};
  for (var i = 0; i < styles.length; i++) byName[styles[i].name] = styles[i];
  var updated = 0;
  var list = doc.swatches || [];
  for (var j = 0; j < list.length; j++) {
    var sw = list[j];
    if (!sw || !sw.rgb) continue;
    var name = String(sw.name || "Swatch " + (j + 1));
    var st = byName[name];
    if (st) updated++;
    else {
      st = figma.createPaintStyle();
      st.name = name;
      byName[name] = st;
      ctx.stats.created++;
    }
    st.paints = [{ type: "SOLID", color: figmaRgb(sw.rgb), opacity: 1 }];
  }
  if (updated) warn(ctx, updated + " existing paint style" + (updated === 1 ? " was" : "s were") + " updated.");
  ctx.stats.created += updated;
  figma.commitUndo();
  return buildResult(ctx, {});
}

// ---------------------------------------------------------------------------------------------
// Messages from the UI iframe
// ---------------------------------------------------------------------------------------------

function toUi(msg) {
  figma.ui.postMessage(msg);
}

function plural(n, word) {
  return n + " " + word + (n === 1 ? "" : "s");
}

async function handleRequest(msg) {
  try {
    var result;
    if (msg.op === "read") {
      result = await readDocument(msg.args || {});
      var count = result.nodes ? plural(result.nodes.length, "layer") : result.guides ? plural(result.guides.length, "guide") : result.swatches ? plural(result.swatches.length, "swatch").replace("swatchs", "swatches") : "the frame";
      toUi({ type: "log", level: "info", text: "Read " + count + (result.warnings.length ? " (" + plural(result.warnings.length, "warning") + ")" : "") + "." });
    } else if (msg.op === "build") {
      result = await buildDocument(msg.doc, msg.args || {});
      var what = msg.doc && msg.doc.kind === "guides" ? "guide" : msg.doc && msg.doc.kind === "swatches" ? "paint style" : "layer";
      var summary = "Created " + plural(result.created, what) + (result.warnings.length ? " (" + plural(result.warnings.length, "warning") + ")" : "") + ".";
      toUi({ type: "log", level: "info", text: summary });
      if (!msg.quiet) figma.notify("CreativeLink: " + summary);
    } else {
      throw lerr("BAD_REQUEST", "Unknown request " + quoteName(msg.op) + ".");
    }
    toUi({ type: "response", id: msg.id, ok: true, result: result });
  } catch (e) {
    var error = { code: (e && e.code) || "SCRIPT_ERROR", message: errText(e) };
    toUi({ type: "response", id: msg.id, ok: false, error: error });
    toUi({ type: "log", level: "error", text: error.message });
    figma.notify("CreativeLink: " + error.message, { error: true, timeout: 6000 });
  }
}

var REQUEST_QUEUE = Promise.resolve();

// The plugin window's settings (Ae group mode, precomps, export scale, app switch, flatten) live in
// figma.clientStorage: per user and machine, shared by every file. The UI owns their meaning.
var SETTINGS_KEY = "creativelink.settings";

async function loadSettings() {
  try {
    var s = await figma.clientStorage.getAsync(SETTINGS_KEY);
    return s && typeof s === "object" ? s : {};
  } catch (e) {
    return {};
  }
}

async function saveSettings(settings) {
  if (!settings || typeof settings !== "object") return;
  try {
    await figma.clientStorage.setAsync(SETTINGS_KEY, JSON.parse(JSON.stringify(settings)));
  } catch (e) {
    toUi({ type: "log", level: "warn", text: "Could not save the settings: " + errText(e) });
  }
}

async function postInit() {
  var settings = await loadSettings();
  toUi({ type: "init", name: figma.root.name, version: CREATIVELINK_VERSION, settings: settings });
  postSelection();
}

function postSelection() {
  toUi({ type: "selection", count: figma.currentPage.selection.length });
}

function onUiMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ready") return postInit();
  if (msg.type === "settings") return saveSettings(msg.settings);
  if (msg.type === "request") {
    // One request at a time: reads and builds both touch the document.
    REQUEST_QUEUE = REQUEST_QUEUE.then(function () { return handleRequest(msg); });
    return REQUEST_QUEUE;
  } else if (msg.type === "notify") {
    if (msg.text) figma.notify(String(msg.text).slice(0, 240), { error: !!msg.error, timeout: msg.error ? 6000 : 3000 });
  } else if (msg.type === "resize") {
    figma.ui.resize(Math.max(200, num(msg.width, 300)), Math.max(120, num(msg.height, 360)));
  } else if (msg.type === "ui-reply") {
    var p = UI_PENDING[msg.id];
    if (!p) return;
    delete UI_PENDING[msg.id];
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg);
  }
}

figma.showUI(__html__, { width: 300, height: 460, themeColors: true, title: "CreativeLink" });
figma.ui.onmessage = onUiMessage;
figma.on("selectionchange", postSelection);
figma.on("currentpagechange", postSelection);
postInit();
