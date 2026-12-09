// Shared helpers for every CreativeLink ExtendScript.

function creativelinkWrite(path, text) {
  var f = new File(path);
  f.encoding = "UTF-8";
  f.lineFeed = "Unix";
  if (!f.open("w")) throw new Error("Cannot write " + path);
  f.write(text);
  f.close();
}

function creativelinkRead(path) {
  var f = new File(path);
  f.encoding = "UTF-8";
  if (!f.open("r")) throw new Error("Cannot read " + path);
  var s = f.read();
  f.close();
  return s;
}

function creativelinkError(code, message) {
  return { error: code, message: message };
}

// What each target can build natively (SCHEMA.md "Reader arguments that depend on the target").
// Mirrored in src/transfer.mjs (TARGETS) and figma/code.js (CREATIVELINK_TARGETS).
var CREATIVELINK_TARGETS = {
  textOnPath: { ai: 1, ae: 1 },
  styles: { ps: 1, ae: 1 },
  adjustments: { ps: 1, ae: 1 },
  imageFit: { ae: 1, figma: 1 },
  mattes: { ae: 1, figma: 1, ps: 1 },
  alphaMattes: { ae: 1, figma: 1, ps: 1, ai: 1 }, // plain alpha mattes of shapes, text or groups (Ai clip groups)
  liveBooleans: { ae: 1, figma: 1, ai: 1 },
  intersect: { ps: 1, ae: 1, ai: 1 } // subpath op "intersect" (Ae Merge Paths, Ps shape operations, Ai Pathfinder)
};

/** True when the transfer's target can use `cap` natively; with no target (creativelink dump) everything is sent. */
function creativelinkTargetCan(args, cap) {
  if (!args || !args.target) return true;
  var t = CREATIVELINK_TARGETS[cap];
  return !!(t && t[args.target]);
}

var CREATIVELINK_WARNINGS = [];
function creativelinkWarn(msg) {
  CREATIVELINK_WARNINGS.push(msg);
}

function creativelinkRun(main) {
  var result;
  try {
    result = main(CREATIVELINK_ARGS);
  } catch (e) {
    result = creativelinkError("SCRIPT_ERROR", String(e) + (e && e.line ? " (line " + e.line + ")" : ""));
  }
  if (result && !result.error) result.warnings = CREATIVELINK_WARNINGS;
  creativelinkWrite(CREATIVELINK_ARGS.out, LJSON.stringify(result));
  return "ok";
}

// ---- geometry -------------------------------------------------------------

// Exact bounds of a cubic bezier path. points: [ax, ay, inx, iny, outx, outy]
function creativelinkPathBounds(subpaths) {
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  function add(x, y) {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  function cubicExtrema(p0, p1, p2, p3, out) {
    // derivative coefficients
    var a = -p0 + 3 * p1 - 3 * p2 + p3,
      bb = 2 * (p0 - 2 * p1 + p2),
      c = p1 - p0;
    var ts = [];
    if (Math.abs(a) < 1e-12) {
      if (Math.abs(bb) > 1e-12) ts.push(-c / bb);
    } else {
      var d = bb * bb - 4 * a * c;
      if (d >= 0) {
        var sq = Math.sqrt(d);
        ts.push((-bb + sq) / (2 * a));
        ts.push((-bb - sq) / (2 * a));
      }
    }
    for (var i = 0; i < ts.length; i++) if (ts[i] > 0 && ts[i] < 1) out.push(ts[i]);
  }
  function at(p0, p1, p2, p3, t) {
    var u = 1 - t;
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
  }
  for (var s = 0; s < subpaths.length; s++) {
    var pts = subpaths[s].points,
      n = pts.length;
    for (var i = 0; i < n; i++) add(pts[i][0], pts[i][1]);
    var segs = subpaths[s].closed ? n : n - 1;
    for (var j = 0; j < segs; j++) {
      var A = pts[j],
        B = pts[(j + 1) % n];
      var tx = [],
        ty = [];
      cubicExtrema(A[0], A[4], B[2], B[0], tx);
      cubicExtrema(A[1], A[5], B[3], B[1], ty);
      var all = tx.concat(ty);
      for (var k = 0; k < all.length; k++) {
        add(at(A[0], A[4], B[2], B[0], all[k]), at(A[1], A[5], B[3], B[1], all[k]));
      }
    }
  }
  return b; // [left, top, right, bottom]
}

// Signed area of the anchor polygon (sign gives winding direction).
function creativelinkSignedArea(points) {
  var a = 0;
  for (var i = 0; i < points.length; i++) {
    var p = points[i],
      q = points[(i + 1) % points.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

function creativelinkReverseSubpath(sp) {
  var out = [];
  for (var i = sp.points.length - 1; i >= 0; i--) {
    var p = sp.points[i];
    out.push([p[0], p[1], p[4], p[5], p[2], p[3]]);
  }
  return { closed: sp.closed, op: sp.op, points: out };
}

// Blend mode names are Photoshop Action Manager stringIDs.
var CREATIVELINK_BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "softLight", "hardLight", "colorDodge", "colorBurn",
  "darken", "lighten", "difference", "exclusion", "hue", "saturation", "color", "luminosity",
];

// ---- creativelink/2 helpers (shared by the readers and builders) ---------------------

// Upgrade a creativelink/1 document to creativelink/2 in place: fill/stroke become fills/strokes and kind defaults to "layers".
function creativelinkUpgradeDoc(doc) {
  if (!doc.kind) doc.kind = "layers";
  function walk(nodes) {
    if (!nodes) return;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (n.kind === "shape") {
        if (!n.fills) n.fills = n.fill ? [n.fill] : [];
        if (!n.strokes) n.strokes = n.stroke ? [n.stroke] : [];
        delete n.fill;
        delete n.stroke;
      }
      if (n.children) walk(n.children);
    }
  }
  walk(doc.nodes);
  doc.format = "creativelink/2";
  return doc;
}

function creativelinkPaintOpacity(p) {
  return p && typeof p.opacity === "number" ? p.opacity : 1;
}

function creativelinkPaintBlend(p) {
  return (p && p.blendMode) || "normal";
}

// Move a node and everything under it by (dx, dy) model units. A comp's children are in the comp's own
// coordinates, so only the comp box moves.
function creativelinkTranslateNode(n, dx, dy) {
  if (!n || (!dx && !dy)) return n;
  function pts(subs) {
    if (!subs) return;
    for (var s = 0; s < subs.length; s++) {
      var p = subs[s].points || [];
      for (var i = 0; i < p.length; i++) {
        p[i][0] += dx;
        p[i][1] += dy;
        p[i][2] += dx;
        p[i][3] += dy;
        p[i][4] += dx;
        p[i][5] += dy;
      }
    }
  }
  function paint(p) {
    if (!p || p.type !== "gradient") return;
    p.start = [p.start[0] + dx, p.start[1] + dy];
    p.end = [p.end[0] + dx, p.end[1] + dy];
  }
  var i;
  pts(n.subpaths);
  pts(n.mask);
  if (n.hint) {
    n.hint.x += dx;
    n.hint.y += dy;
  }
  if (n.fills) for (i = 0; i < n.fills.length; i++) paint(n.fills[i]);
  if (n.strokes) for (i = 0; i < n.strokes.length; i++) paint(n.strokes[i].paint);
  if (n.fill) paint(n.fill);
  if (n.stroke) paint(n.stroke.paint);
  if (n.frame) {
    if (n.frame.type === "path") pts([n.frame.path]);
    else {
      n.frame.x += dx;
      n.frame.y += dy;
    }
  }
  if (n.kind === "image" || n.kind === "sequence" || n.kind === "comp") {
    n.x += dx;
    n.y += dy;
  }
  if (n.kind === "comp") return n;
  if (n.children) for (i = 0; i < n.children.length; i++) creativelinkTranslateNode(n.children[i], dx, dy);
  return n;
}

function creativelinkRectSubpath(x, y, w, h) {
  return {
    closed: true,
    op: "add",
    points: [[x, y, x, y, x, y], [x + w, y, x + w, y, x + w, y], [x + w, y + h, x + w, y + h, x + w, y + h], [x, y + h, x, y + h, x, y + h]],
  };
}

// For builders without a precomp concept: a comp becomes a group clipped to its box, children moved by x/y.
function creativelinkCompAsGroup(n) {
  var kids = [];
  if (n.background)
    kids.push(
      creativelinkTranslateNode(
        { kind: "shape", name: (n.name || "Comp") + " background", opacity: 1, blendMode: "normal", subpaths: [creativelinkRectSubpath(0, 0, n.width, n.height)], fills: [n.background], strokes: [] },
        n.x,
        n.y
      )
    );
  var c = n.children || [];
  for (var i = 0; i < c.length; i++) kids.push(creativelinkTranslateNode(c[i], n.x, n.y));
  return {
    kind: "group",
    name: n.name,
    id: n.id,
    opacity: n.opacity,
    blendMode: n.blendMode,
    effects: n.effects,
    mask: [creativelinkRectSubpath(n.x, n.y, n.width, n.height)],
    children: kids,
  };
}

// Axis-aligned rectangle {x, y, width, height} when subpaths are one closed 4-point path without handles.
function creativelinkAxisRect(subpaths) {
  if (!subpaths || subpaths.length !== 1) return null;
  var h = creativelinkDetectHint(subpaths[0]);
  if (!h || h.type !== "rect" || Math.abs(h.rotation) > 0.01 || (h.radius && h.radius[0] > 0.01)) return null;
  return { x: h.x, y: h.y, width: h.width, height: h.height };
}

// Parametric detection: a closed subpath that is a rectangle, rounded rectangle or ellipse gives a SCHEMA `hint`.
// Tolerances scale with the shape size.
function creativelinkDetectHint(sp) {
  if (!sp || !sp.closed || !sp.points) return null;
  var p = sp.points,
    n = p.length;
  if (n !== 4 && n !== 8) return null;
  var b = creativelinkPathBounds([sp]);
  var tol = 0.05 + 0.002 * Math.max(b[2] - b[0], b[3] - b[1]);
  var K = 0.5522847498;
  function d(ax, ay, bx, by) {
    return Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay));
  }
  function noIn(q) {
    return d(q[0], q[1], q[2], q[3]) < tol;
  }
  function noOut(q) {
    return d(q[0], q[1], q[4], q[5]) < tol;
  }
  function box(type, cx, cy, w, h, rot, r) {
    while (rot > 45) {
      rot -= 90;
      var t = w;
      w = h;
      h = t;
    }
    while (rot <= -45) {
      rot += 90;
      var u = w;
      w = h;
      h = u;
    }
    if (Math.abs(rot) < 0.001) rot = 0;
    var out = { type: type, x: cx - w / 2, y: cy - h / 2, width: w, height: h, rotation: rot };
    if (type === "rect") out.radius = [r, r, r, r];
    return out;
  }
  var cx = 0,
    cy = 0,
    i;
  for (i = 0; i < n; i++) {
    cx += p[i][0] / n;
    cy += p[i][1] / n;
  }
  var deg = 180 / Math.PI;
  if (n === 4) {
    var flat = true;
    for (i = 0; i < 4; i++) if (!noIn(p[i]) || !noOut(p[i])) flat = false;
    if (flat) {
      var e0x = p[1][0] - p[0][0],
        e0y = p[1][1] - p[0][1],
        e1x = p[2][0] - p[1][0],
        e1y = p[2][1] - p[1][1];
      var w = Math.sqrt(e0x * e0x + e0y * e0y),
        h = Math.sqrt(e1x * e1x + e1y * e1y);
      if (w < tol || h < tol) return null;
      if (d(p[0][0], p[0][1], p[1][0] + p[3][0] - p[2][0], p[1][1] + p[3][1] - p[2][1]) > tol) return null; // parallelogram
      if (Math.abs(e0x * e1x + e0y * e1y) / (w * h) > 0.002) return null; // right angles
      return box("rect", cx, cy, w, h, Math.atan2(e0y, e0x) * deg, 0);
    }
    // ellipse: anchors on the axes, quarter arcs with handles kappa * semi-axis
    var ax = p[0][0] - cx,
      ay = p[0][1] - cy,
      bx = p[1][0] - cx,
      by = p[1][1] - cy;
    var ra = Math.sqrt(ax * ax + ay * ay),
      rb = Math.sqrt(bx * bx + by * by);
    if (ra < tol || rb < tol) return null;
    if (d(p[2][0], p[2][1], cx - ax, cy - ay) > tol || d(p[3][0], p[3][1], cx - bx, cy - by) > tol) return null;
    if (Math.abs(ax * bx + ay * by) / (ra * rb) > 0.002) return null;
    var htol = Math.max(tol, 0.01 * Math.max(ra, rb));
    for (i = 0; i < 4; i++) {
      var nx = p[(i + 1) % 4],
        pv = p[(i + 3) % 4];
      if (d(p[i][4], p[i][5], p[i][0] + K * (nx[0] - cx), p[i][1] + K * (nx[1] - cy)) > htol) return null;
      if (d(p[i][2], p[i][3], p[i][0] + K * (pv[0] - cx), p[i][1] + K * (pv[1] - cy)) > htol) return null;
    }
    return box("ellipse", cx, cy, 2 * ra, 2 * rb, Math.atan2(ay, ax) * deg);
  }
  // 8 points: rounded rectangle. Straight sides alternate with quarter arcs.
  var k = -1;
  for (var par = 0; par < 2 && k < 0; par++) {
    var ok = true;
    for (var s = 0; s < 8 && ok; s++) {
      var straight = noOut(p[s]) && noIn(p[(s + 1) % 8]);
      if ((s % 2 === par) !== straight) ok = false;
    }
    if (ok) k = par;
  }
  if (k < 0) return null;
  function P(j) {
    return p[(k + j) % 8];
  }
  var sides = [];
  for (i = 0; i < 4; i++) {
    var a = P(2 * i),
      c = P(2 * i + 1);
    var lx = c[0] - a[0],
      ly = c[1] - a[1],
      len = Math.sqrt(lx * lx + ly * ly);
    if (len < tol) return null;
    sides.push([lx, ly, len]);
  }
  if (Math.abs(sides[0][0] + sides[2][0]) > tol || Math.abs(sides[0][1] + sides[2][1]) > tol) return null;
  if (Math.abs(sides[1][0] + sides[3][0]) > tol || Math.abs(sides[1][1] + sides[3][1]) > tol) return null;
  if (Math.abs(sides[0][0] * sides[1][0] + sides[0][1] * sides[1][1]) / (sides[0][2] * sides[1][2]) > 0.002) return null;
  var chord = d(P(1)[0], P(1)[1], P(2)[0], P(2)[1]);
  for (i = 0; i < 4; i++) {
    var e = P(2 * i + 1),
      f = P(2 * i + 2);
    if (Math.abs(d(e[0], e[1], f[0], f[1]) - chord) > tol) return null;
    var sd = sides[i],
      sn = sides[(i + 1) % 4],
      r0 = chord / Math.SQRT2,
      ht = Math.max(tol, 0.03 * r0);
    // out handle continues the side, in handle of the next corner point runs back along the next side
    if (d(e[4], e[5], e[0] + (K * r0 * sd[0]) / sd[2], e[1] + (K * r0 * sd[1]) / sd[2]) > ht) return null;
    if (d(f[2], f[3], f[0] - (K * r0 * sn[0]) / sn[2], f[1] - (K * r0 * sn[1]) / sn[2]) > ht) return null;
  }
  var r = chord / Math.SQRT2;
  return box("rect", cx, cy, sides[0][2] + 2 * r, sides[1][2] + 2 * r, Math.atan2(sides[0][1], sides[0][0]) * deg, r);
}

// Builders split a multi-paint shape into a group of single-paint pieces named "<name>_fill N" / "<name>_stroke N"
//. Readers fold such a group back into one shape. Returns the shape node or null.
function creativelinkMergeStack(g) {
  var kids = g.children || [];
  if (kids.length < 2 || !g.name) return null;
  var fills = [],
    strokes = [],
    geom = null,
    first = null;
  for (var i = 0; i < kids.length; i++) {
    var c = kids[i];
    if (c.kind !== "shape" || c.effects) return null;
    var m = /_(fill|stroke) (\d+)$/.exec(c.name || "");
    if (!m || c.name.substr(0, c.name.length - m[0].length) !== g.name) return null;
    var key = LJSON.stringify(c.subpaths);
    if (geom === null) {
      geom = key;
      first = c;
    } else if (key !== geom) return null;
    var op = typeof c.opacity === "number" ? c.opacity : 1;
    var bl = c.blendMode && c.blendMode !== "passThrough" ? c.blendMode : "normal";
    if (m[1] === "fill") {
      if (c.fills.length !== 1 || c.strokes.length) return null;
      var f = c.fills[0];
      f.opacity = creativelinkPaintOpacity(f) * op;
      f.blendMode = bl !== "normal" ? bl : creativelinkPaintBlend(f);
      fills.push(f);
    } else {
      if (c.strokes.length !== 1 || c.fills.length) return null;
      var s = c.strokes[0];
      s.paint.opacity = creativelinkPaintOpacity(s.paint) * op;
      s.paint.blendMode = bl !== "normal" ? bl : creativelinkPaintBlend(s.paint);
      strokes.push(s);
    }
  }
  var out = {
    kind: "shape",
    name: g.name,
    opacity: g.opacity,
    blendMode: g.blendMode === "passThrough" ? "normal" : g.blendMode,
    subpaths: first.subpaths,
    fills: fills,
    strokes: strokes,
  };
  if (g.id) out.id = g.id;
  if (first.hint) out.hint = first.hint;
  if (g.effects) out.effects = g.effects;
  return out;
}

// Every blend mode name in SCHEMA.md (Photoshop Action Manager names).
var CREATIVELINK_BLEND_MODES_V2 = [
  "normal", "dissolve", "darken", "multiply", "colorBurn", "linearBurn", "darkerColor", "lighten", "screen",
  "colorDodge", "linearDodge", "lighterColor", "overlay", "softLight", "hardLight", "vividLight", "linearLight",
  "pinLight", "hardMix", "difference", "exclusion", "subtract", "divide", "hue", "saturation", "color", "luminosity",
  "passThrough",
];

function creativelinkIndexOf(arr, v) {
  for (var i = 0; i < arr.length; i++) if (arr[i] === v) return i;
  return -1;
}

function creativelinkAppName(source) {
  var names = { illustrator: "Illustrator", photoshop: "Photoshop", aftereffects: "After Effects", figma: "Figma" };
  return names[source] || source || "CreativeLink";
}

// Inverse of creativelinkCompAsGroup's background: a first child "<comp> background" covering the comp box becomes
// comp.background again. Children are in comp coordinates.
function creativelinkCompBackground(comp) {
  var c = comp.children && comp.children[0];
  if (!c || c.kind !== "shape" || c.name !== comp.name + " background" || c.strokes.length || c.fills.length !== 1 || c.effects) return comp;
  var r = creativelinkAxisRect(c.subpaths);
  var tol = 0.01 + 0.001 * Math.max(comp.width, comp.height);
  if (!r || Math.abs(r.x) > tol || Math.abs(r.y) > tol || Math.abs(r.width - comp.width) > tol || Math.abs(r.height - comp.height) > tol) return comp;
  comp.background = c.fills[0];
  comp.children.splice(0, 1);
  return comp;
}

// ---- curves: lengths, points along a path, trimming --------------------------------------------
// Segment i of a subpath as cubic control points [x0, y0, x1, y1, x2, y2, x3, y3].

function creativelinkSegmentCount(sp) {
  var n = sp && sp.points ? sp.points.length : 0;
  if (n < 2) return 0;
  return sp.closed ? n : n - 1;
}

function creativelinkSegment(sp, i) {
  var n = sp.points.length,
    A = sp.points[i],
    B = sp.points[(i + 1) % n];
  return [A[0], A[1], A[4], A[5], B[2], B[3], B[0], B[1]];
}

function creativelinkBezierPoint(c, t) {
  var u = 1 - t,
    a = u * u * u,
    b = 3 * u * u * t,
    d = 3 * u * t * t,
    e = t * t * t;
  return [a * c[0] + b * c[2] + d * c[4] + e * c[6], a * c[1] + b * c[3] + d * c[5] + e * c[7]];
}

function creativelinkBezierDerivative(c, t) {
  var u = 1 - t;
  return [
    3 * u * u * (c[2] - c[0]) + 6 * u * t * (c[4] - c[2]) + 3 * t * t * (c[6] - c[4]),
    3 * u * u * (c[3] - c[1]) + 6 * u * t * (c[5] - c[3]) + 3 * t * t * (c[7] - c[5]),
  ];
}

// Arc length from 0 to t (Simpson's rule over the speed; plenty for placement).
function creativelinkBezierLength(c, t) {
  if (t === undefined) t = 1;
  if (t <= 0) return 0;
  var n = 32,
    h = t / n,
    sum = 0;
  for (var i = 0; i <= n; i++) {
    var d = creativelinkBezierDerivative(c, i * h);
    var s = Math.sqrt(d[0] * d[0] + d[1] * d[1]);
    // (no chained ternary: ExtendScript mis-evaluates them)
    var wgt = 2;
    if (i === 0 || i === n) wgt = 1;
    else if (i % 2) wgt = 4;
    sum += wgt * s;
  }
  return (sum * h) / 3;
}

// The t at which the arc length from 0 reaches len (bisection).
function creativelinkBezierAtLength(c, len) {
  var total = creativelinkBezierLength(c, 1);
  if (len <= 0) return 0;
  if (len >= total) return 1;
  var lo = 0,
    hi = 1;
  for (var i = 0; i < 40 && hi - lo > 1e-7; i++) {
    var mid = (lo + hi) / 2;
    if (creativelinkBezierLength(c, mid) < len) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// De Casteljau split at t: [left, right], each as 8 control-point numbers.
function creativelinkSplitBezier(c, t) {
  function lerp(a, b) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  var p0 = [c[0], c[1]],
    p1 = [c[2], c[3]],
    p2 = [c[4], c[5]],
    p3 = [c[6], c[7]];
  var a = lerp(p0, p1),
    b = lerp(p1, p2),
    d = lerp(p2, p3),
    e = lerp(a, b),
    f = lerp(b, d),
    g = lerp(e, f);
  return [
    [p0[0], p0[1], a[0], a[1], e[0], e[1], g[0], g[1]],
    [g[0], g[1], f[0], f[1], d[0], d[1], p3[0], p3[1]],
  ];
}

function creativelinkPathLength(sp) {
  var L = 0,
    n = creativelinkSegmentCount(sp);
  for (var i = 0; i < n; i++) L += creativelinkBezierLength(creativelinkSegment(sp, i), 1);
  return L;
}

// Distance along the path for Illustrator's path-text T value (segment index + bezier t).
function creativelinkLengthAtT(sp, T) {
  var n = creativelinkSegmentCount(sp),
    L = 0;
  if (!n) return 0;
  T = Math.max(0, Math.min(n, T));
  var k = Math.min(n - 1, Math.floor(T));
  for (var i = 0; i < k; i++) L += creativelinkBezierLength(creativelinkSegment(sp, i), 1);
  return L + creativelinkBezierLength(creativelinkSegment(sp, k), T - k);
}

// Inverse of creativelinkLengthAtT: { seg, t, T } for a distance along the path (clamped to the path).
function creativelinkTAtLength(sp, len) {
  var n = creativelinkSegmentCount(sp);
  if (!n) return { seg: 0, t: 0, T: 0 };
  for (var i = 0; i < n; i++) {
    var c = creativelinkSegment(sp, i),
      l = creativelinkBezierLength(c, 1);
    if (len <= l || i === n - 1) {
      var t = creativelinkBezierAtLength(c, len);
      return { seg: i, t: t, T: i + t };
    }
    len -= l;
  }
  return { seg: n - 1, t: 1, T: n };
}

// Unit direction of travel at the start (end = false) or end (end = true) of an open subpath. Uses the
// first control point that differs from the anchor, so handles sitting on their anchor still work.
function creativelinkEndDirection(sp, end) {
  var n = creativelinkSegmentCount(sp);
  if (!n) return [1, 0];
  var c = creativelinkSegment(sp, end ? n - 1 : 0);
  var dx = 0,
    dy = 0;
  if (end) {
    var cand = [[c[4], c[5]], [c[2], c[3]], [c[0], c[1]]];
    for (var i = 0; i < 3; i++) {
      dx = c[6] - cand[i][0];
      dy = c[7] - cand[i][1];
      if (dx * dx + dy * dy > 1e-10) break;
    }
  } else {
    var cs = [[c[2], c[3]], [c[4], c[5]], [c[6], c[7]]];
    for (var j = 0; j < 3; j++) {
      dx = cs[j][0] - c[0];
      dy = cs[j][1] - c[1];
      if (dx * dx + dy * dy > 1e-10) break;
    }
  }
  var len = Math.sqrt(dx * dx + dy * dy);
  return len > 0 ? [dx / len, dy / len] : [1, 0];
}

// An open subpath shortened by `a` at its start and `b` at its end (arc lengths). null if nothing is left.
function creativelinkTrimSubpath(sp, a, b) {
  var L = creativelinkPathLength(sp);
  if (a + b >= L - 1e-6) return null;
  var pts = [];
  for (var i = 0; i < sp.points.length; i++) pts.push(sp.points[i].slice(0));
  var out = { closed: false, op: sp.op || "add", points: pts };
  if (b > 0) {
    var e = creativelinkTAtLength(out, L - b);
    var halves = creativelinkSplitBezier(creativelinkSegment(out, e.seg), e.t);
    var l = halves[0];
    pts.length = e.seg + 2;
    pts[e.seg][4] = l[2];
    pts[e.seg][5] = l[3];
    pts[e.seg + 1] = [l[6], l[7], l[4], l[5], l[6], l[7]];
  }
  if (a > 0) {
    var s = creativelinkTAtLength(out, a);
    var parts = creativelinkSplitBezier(creativelinkSegment(out, s.seg), s.t);
    var r = parts[1];
    pts.splice(0, s.seg);
    pts[0] = [r[0], r[1], r[0], r[1], r[2], r[3]];
    pts[1][2] = r[4];
    pts[1][3] = r[5];
  }
  return out;
}

// ---- arrowheads ---------------------------------------------------------------------------------
// Stroke `arrows: [start, end]` (SCHEMA.md). Builders without native arrowheads draw them as shapes.
// Shapes are in a local frame for a stroke of width w: the tip at the origin, the head pointing along +x
// (the path arrives from -x). Proportions follow Figma's caps. `inset` is how far the line is shortened so
// its end hides inside the head; `stroked` heads are drawn with the line's stroke (round cap and join).
var CREATIVELINK_ARROW_TYPES = { line: 1, triangle: 1, reverseTriangle: 1, circle: 1, diamond: 1 };

function creativelinkArrowHead(type, w) {
  var K = 0.5522847498;
  function P(x, y) {
    return [x * w, y * w, x * w, y * w, x * w, y * w];
  }
  if (type === "line") return { closed: false, stroked: true, inset: 0, points: [P(-3.18, -3.18), P(0, 0), P(-3.18, 3.18)] };
  if (type === "triangle") return { closed: true, stroked: false, inset: 2.4 * w, points: [P(0, 0), P(-5.02, 2.9), P(-5.02, -2.9)] };
  if (type === "reverseTriangle") return { closed: true, stroked: false, inset: 2.4 * w, points: [P(0, -3), P(0, 3), P(-5.4, 0.24), P(-5.4, -0.24)] };
  if (type === "diamond") return { closed: true, stroked: false, inset: 0, points: [P(2.04, 0), P(0, 2.04), P(-2.04, 0), P(0, -2.04)] };
  if (type === "circle") {
    var r = 2.67 * w,
      k = r * K;
    return {
      closed: true,
      stroked: false,
      inset: 0,
      points: [[r, 0, r, -k, r, k], [0, r, k, r, -k, r], [-r, 0, -r, k, -r, -k], [0, -r, -k, -r, k, -r]],
    };
  }
  return null;
}

function creativelinkArrowTypes(stroke) {
  var a = stroke && stroke.arrows;
  if (!a || !a.length) return null;
  var s = CREATIVELINK_ARROW_TYPES[a[0]] ? a[0] : null,
    e = CREATIVELINK_ARROW_TYPES[a[1]] ? a[1] : null;
  return s || e ? [s, e] : null;
}

// Head points placed at `tip`, pointing along unit direction `dir`.
function creativelinkPlaceHead(head, tip, dir) {
  var c = dir[0],
    s = dir[1];
  function f(x, y) {
    return [tip[0] + x * c - y * s, tip[1] + x * s + y * c];
  }
  var out = [];
  for (var i = 0; i < head.points.length; i++) {
    var p = head.points[i],
      a = f(p[0], p[1]),
      b = f(p[2], p[3]),
      d = f(p[4], p[5]);
    out.push([a[0], a[1], b[0], b[1], d[0], d[1]]);
  }
  return { closed: head.closed, op: "add", points: out };
}

// The open subpaths that carry the start and end heads: the first and the last open one.
function creativelinkArrowPaths(subpaths) {
  var first = -1,
    last = -1;
  for (var i = 0; i < (subpaths || []).length; i++) {
    if (!subpaths[i].closed && subpaths[i].points && subpaths[i].points.length > 1) {
      if (first < 0) first = i;
      last = i;
    }
  }
  return first < 0 ? null : [first, last];
}

// A shape whose stroke has arrows becomes a group: the line (shortened under filled heads) plus one shape
// per head. Other nodes come back unchanged. Only the first stroke with arrows gets heads.
function creativelinkExpandArrows(n) {
  if (!n || n.kind !== "shape" || !n.strokes) return n;
  var si = -1,
    types = null;
  for (var i = 0; i < n.strokes.length; i++) {
    types = creativelinkArrowTypes(n.strokes[i]);
    if (types) {
      si = i;
      break;
    }
  }
  var k;
  if (si < 0) {
    for (k = 0; k < n.strokes.length; k++) if (n.strokes[k]) delete n.strokes[k].arrows;
    return n;
  }
  var ends = creativelinkArrowPaths(n.subpaths);
  var st = n.strokes[si];
  for (k = 0; k < n.strokes.length; k++) if (n.strokes[k]) delete n.strokes[k].arrows;
  if (!ends) return n;
  var w = st.width > 0 ? st.width : 1;
  var heads = [];
  var subs = [];
  for (k = 0; k < n.subpaths.length; k++) subs.push(n.subpaths[k]);
  var hs = types[0] ? creativelinkArrowHead(types[0], w) : null,
    he = types[1] ? creativelinkArrowHead(types[1], w) : null;
  var sp0 = n.subpaths[ends[0]],
    sp1 = n.subpaths[ends[1]];
  if (hs) {
    var d0 = creativelinkEndDirection(sp0, false);
    heads.push({ which: "start", type: types[0], head: hs, sub: creativelinkPlaceHead(hs, [sp0.points[0][0], sp0.points[0][1]], [-d0[0], -d0[1]]) });
  }
  if (he) {
    var last = sp1.points[sp1.points.length - 1];
    heads.push({ which: "end", type: types[1], head: he, sub: creativelinkPlaceHead(he, [last[0], last[1]], creativelinkEndDirection(sp1, true)) });
  }
  // shorten the line under filled heads
  var a = hs ? hs.inset : 0,
    b = he ? he.inset : 0;
  if (ends[0] === ends[1]) {
    var t = a || b ? creativelinkTrimSubpath(sp0, a, b) : sp0;
    if (t) subs[ends[0]] = t;
  } else {
    if (a) {
      var t0 = creativelinkTrimSubpath(sp0, a, 0);
      if (t0) subs[ends[0]] = t0;
    }
    if (b) {
      var t1 = creativelinkTrimSubpath(sp1, 0, b);
      if (t1) subs[ends[1]] = t1;
    }
  }
  var name = n.name || "Line";
  var line = {};
  for (var key in n) if (n.hasOwnProperty(key)) line[key] = n[key];
  line.subpaths = subs;
  line.opacity = 1;
  line.blendMode = "normal";
  delete line.effects;
  delete line.hint;
  delete line.id;
  var kids = [line];
  for (var h = 0; h < heads.length; h++) {
    var hd = heads[h];
    var paint = st.paint;
    var node = { kind: "shape", name: name + " " + hd.which + " arrow", opacity: 1, blendMode: "normal", subpaths: [hd.sub], fills: [], strokes: [] };
    if (hd.head.stroked) node.strokes.push({ paint: paint, width: w, cap: "round", join: "round", miterLimit: 4, dashes: [], dashOffset: 0, align: "center" });
    else node.fills.push(paint);
    kids.push(node);
  }
  var g = { kind: "group", name: name, opacity: typeof n.opacity === "number" ? n.opacity : 1, blendMode: n.blendMode && n.blendMode !== "normal" ? n.blendMode : "passThrough", children: kids };
  if (n.id) g.id = n.id;
  if (n.effects) g.effects = n.effects;
  return g;
}

// Walks a node list and expands arrowheads everywhere (in place).
function creativelinkExpandArrowsIn(nodes) {
  if (!nodes) return nodes;
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.children) creativelinkExpandArrowsIn(n.children);
    nodes[i] = creativelinkExpandArrows(n);
  }
  return nodes;
}

// ---- variable fonts ---------------------------------------------------------------------------------
// Adobe apps name a variable-font instance that isn't a named style "<prefix>_<value><tag>_…", for
// example "Inter_650.000wght_0ital" (Photoshop, After Effects) or "Inter_650wght". Returns {tag: value}
// or null for ordinary PostScript names.
function creativelinkFontAxes(psName) {
  if (!psName || psName.indexOf("_") < 0) return null;
  var parts = String(psName).split("_");
  var axes = null;
  for (var i = 1; i < parts.length; i++) {
    var m = /^(-?\d+(?:\.\d+)?)([A-Za-z]{4})$/.exec(parts[i]);
    if (!m) continue;
    if (!axes) axes = {};
    axes[m[2]] = parseFloat(m[1]);
  }
  return axes;
}

// "<prefix>_<value><tag>_…" from a prefix and {tag: value}.
function creativelinkFontInstanceName(prefix, axes) {
  var s = prefix;
  for (var tag in axes) if (axes.hasOwnProperty(tag)) s += "_" + axes[tag] + tag;
  return s;
}

// The usual style name for a weight-axis value (for apps that can only pick named styles).
function creativelinkWeightStyles(wght) {
  var names = [
    [100, ["Thin", "Hairline"]],
    [200, ["ExtraLight", "Extra Light", "UltraLight", "Ultra Light"]],
    [300, ["Light"]],
    [400, ["Regular", "Normal", "Book"]],
    [500, ["Medium"]],
    [600, ["SemiBold", "Semi Bold", "Semibold", "DemiBold", "Demi Bold"]],
    [700, ["Bold"]],
    [800, ["ExtraBold", "Extra Bold", "UltraBold", "Ultra Bold", "Heavy"]],
    [900, ["Black", "Heavy"]],
  ];
  var best = names[3],
    d = Infinity;
  for (var i = 0; i < names.length; i++) {
    var e = Math.abs(names[i][0] - wght);
    if (e < d) {
      d = e;
      best = names[i];
    }
  }
  return best[1];
}

// ---- text on a path fallback -------------------------------------------------------------------------
// For builders without type on a path: point text anchored where the text starts (by alignment), turned to
// the path's direction there. Warns once per app.
var CREATIVELINK_PATH_TEXT_WARNED = false;
function creativelinkPathTextAsPoint(n, appName) {
  var f = n.frame,
    sp = f.path;
  var L = creativelinkPathLength(sp);
  var s = typeof f.start === "number" ? f.start : 0,
    e = typeof f.end === "number" ? f.end : L;
  var d = s;
  if (n.align === "center" || n.align === "justifyCenter") d = (s + e) / 2;
  else if (n.align === "right" || n.align === "justifyRight") d = e;
  var at = creativelinkTAtLength(sp, Math.max(0, Math.min(L, d)));
  var c = creativelinkSegment(sp, at.seg);
  var p = creativelinkBezierPoint(c, at.t),
    dv = creativelinkBezierDerivative(c, Math.max(1e-4, Math.min(1 - 1e-4, at.t)));
  var out = {};
  for (var k in n) if (n.hasOwnProperty(k)) out[k] = n[k];
  out.frame = { type: "point", x: p[0], y: p[1] };
  out.rotation = dv[0] || dv[1] ? (Math.atan2(dv[1], dv[0]) * 180) / Math.PI : 0;
  if (!CREATIVELINK_PATH_TEXT_WARNED) {
    CREATIVELINK_PATH_TEXT_WARNED = true;
    creativelinkWarn((appName || "This app") + " can't script text on a path; \"" + (n.name || "text") + "\" became straight text at the path's start.");
  }
  return out;
}
