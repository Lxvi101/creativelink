// Illustrator helpers.

var AI_BLEND = null;
function aiBlendMap() {
  if (AI_BLEND) return AI_BLEND;
  AI_BLEND = [
    [BlendModes.NORMAL, "normal"],
    [BlendModes.MULTIPLY, "multiply"],
    [BlendModes.SCREEN, "screen"],
    [BlendModes.OVERLAY, "overlay"],
    [BlendModes.SOFTLIGHT, "softLight"],
    [BlendModes.HARDLIGHT, "hardLight"],
    [BlendModes.COLORDODGE, "colorDodge"],
    [BlendModes.COLORBURN, "colorBurn"],
    [BlendModes.DARKEN, "darken"],
    [BlendModes.LIGHTEN, "lighten"],
    [BlendModes.DIFFERENCE, "difference"],
    [BlendModes.EXCLUSION, "exclusion"],
    [BlendModes.HUE, "hue"],
    [BlendModes.SATURATIONBLEND, "saturation"],
    [BlendModes.COLORBLEND, "color"],
    [BlendModes.LUMINOSITY, "luminosity"],
  ];
  return AI_BLEND;
}

function aiBlendName(mode) {
  var m = aiBlendMap();
  for (var i = 0; i < m.length; i++) if (m[i][0] == mode) return m[i][1];
  return "normal";
}

function aiBlendEnum(name) {
  var m = aiBlendMap();
  for (var i = 0; i < m.length; i++) if (m[i][1] === name) return m[i][0];
  return BlendModes.NORMAL;
}

function aiConvert(space, values) {
  try {
    var r = app.convertSampleColor(space, values, ImageColorSpace.RGB, ColorConvertPurpose.defaultpurpose);
    return [r[0], r[1], r[2]];
  } catch (e) {
    return null;
  }
}

// Any Illustrator color -> [r, g, b] 0..255, or null for none/unsupported.
function aiRgb(c) {
  if (!c) return null;
  switch (c.typename) {
    case "RGBColor":
      return [c.red, c.green, c.blue];
    case "GrayColor":
      var v = 255 * (1 - c.gray / 100);
      return [v, v, v];
    case "CMYKColor":
      var r = aiConvert(ImageColorSpace.CMYK, [c.cyan, c.magenta, c.yellow, c.black]);
      if (r) return r;
      var k = 1 - c.black / 100;
      return [255 * (1 - c.cyan / 100) * k, 255 * (1 - c.magenta / 100) * k, 255 * (1 - c.yellow / 100) * k];
    case "LabColor":
      return aiConvert(ImageColorSpace.LAB, [c.l, c.a, c.b]);
    case "SpotColor":
      var base = aiRgb(c.spot.color);
      if (!base) return null;
      var t = c.tint / 100;
      return [255 - (255 - base[0]) * t, 255 - (255 - base[1]) * t, 255 - (255 - base[2]) * t];
  }
  return null;
}

function aiRgbColor(rgb) {
  var c = new RGBColor();
  c.red = Math.max(0, Math.min(255, rgb[0]));
  c.green = Math.max(0, Math.min(255, rgb[1]));
  c.blue = Math.max(0, Math.min(255, rgb[2]));
  return c;
}

function aiToArray(coll) {
  var a = [];
  if (!coll) return a;
  for (var i = 0; i < coll.length; i++) a.push(coll[i]);
  return a;
}

// Effective gradient vector [start, end] in document coordinates. Gradient-only transforms are
// stored in gc.matrix while angle/origin/length keep their untransformed values.
function aiGradientVector(gc) {
  var m = gc.matrix,
    o = gc.origin,
    a = (gc.angle * Math.PI) / 180,
    len = gc.length;
  var e = [o[0] + len * Math.cos(a), o[1] + len * Math.sin(a)];
  function tf(p) {
    return [p[0] * m.mValueA + p[1] * m.mValueC + m.mValueTX, p[0] * m.mValueB + p[1] * m.mValueD + m.mValueTY];
  }
  return [tf(o), tf(e)];
}

// Schema blend name -> Illustrator enum. passThrough is a non-isolated normal group; modes Illustrator
// lacks become normal with a warning (once per mode).
var AI_BLEND_WARNED = {};
function aiBlendFor(name) {
  if (!name || name === "normal" || name === "passThrough") return BlendModes.NORMAL;
  var m = aiBlendMap();
  for (var i = 0; i < m.length; i++) if (m[i][1] === name) return m[i][0];
  if (!AI_BLEND_WARNED[name]) creativelinkWarn("Illustrator has no " + name + " blend mode; using normal");
  AI_BLEND_WARNED[name] = true;
  return BlendModes.NORMAL;
}

// Index Illustrator's live effects use for blend modes (same order as the Transparency panel).
function aiEffectBlendIndex(name) {
  var order = ["normal", "multiply", "screen", "overlay", "softLight", "hardLight", "colorDodge", "colorBurn", "darken", "lighten", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];
  var i = creativelinkIndexOf(order, name || "normal");
  return i < 0 ? 0 : i;
}

function aiNum(v) {
  return String(Math.round(v * 10000) / 10000);
}

// Live-effect XML for "Adobe Drop Shadow". Lengths in points; colour 0..255 rgb.
function aiDropShadowXml(e, sf) {
  var rgb = e.rgb || [0, 0, 0];
  var data =
    "I blnd " + aiEffectBlendIndex(e.blendMode || "multiply") +
    " R opac " + aiNum(typeof e.opacity === "number" ? e.opacity : 0.75) +
    " R horz " + aiNum((e.x || 0) / sf) +
    " R vert " + aiNum((e.y || 0) / sf) +
    " R blur " + aiNum((e.blur || 0) / sf / 2) +
    " B usePSLBlur 1 I csrc 0 R dark 100 B pair 1 ";
  var fill = "5 " + aiNum(rgb[0] / 255) + " " + aiNum(rgb[1] / 255) + " " + aiNum(rgb[2] / 255);
  return '<LiveEffect name="Adobe Drop Shadow"><Dict data="' + data + '"><Entry name="sclr" valueType="F"><Fill color="' + fill + '"/></Entry></Dict></LiveEffect>';
}

// Live-effect XML for "Adobe Outer Glow" / "Adobe Inner Glow" (keys blnd, opac, blur, gclr, gtyp, verified on
// Illustrator 31). gtyp: 0 = glow from the centre, 1 = from the edges. Illustrator's glow blur spreads about twice
// as far as Photoshop's glow size, so blur = size / 2 (as for drop shadows).
function aiGlowXml(inner, e, size, gtyp, sf) {
  var rgb = e.rgb || [255, 255, 190];
  var data = "I blnd " + aiEffectBlendIndex(e.blendMode || "screen") + (inner ? " I gtyp " + gtyp : "") +
    " R opac " + aiNum(typeof e.opacity === "number" ? e.opacity : 0.75) + " R blur " + aiNum(Math.max(0, size || 0) / sf / 2) + " ";
  var fill = "5 " + aiNum(rgb[0] / 255) + " " + aiNum(rgb[1] / 255) + " " + aiNum(rgb[2] / 255);
  return '<LiveEffect name="Adobe ' + (inner ? "Inner" : "Outer") + ' Glow"><Dict data="' + data + '"><Entry name="gclr" valueType="F"><Fill color="' + fill + '"/></Entry></Dict></LiveEffect>';
}

// Rotation (degrees, clockwise-positive in y-down terms) and scale of a placed or raster item, or null when its
// matrix is skewed or mirrored. Placed images carry a y-flip in their matrix (determinant < 0); verified on
// Illustrator 31 with a placed PNG rotated by 30°.
function aiImageTransform(item) {
  var m;
  try {
    m = item.matrix;
  } catch (e) {
    return null;
  }
  var a = m.mValueA, b = m.mValueB, c = m.mValueC, d = m.mValueD;
  var sx = Math.sqrt(a * a + b * b), sy = Math.sqrt(c * c + d * d);
  if (sx < 1e-9 || sy < 1e-9) return null;
  if (Math.abs(a * c + b * d) / (sx * sy) > 0.001) return null; // skewed
  if (a * d - b * c > 0) return null; // mirrored relative to a normal placement
  return { rotation: (Math.atan2(b, a) * 180) / Math.PI, sx: sx, sy: sy };
}

// TextFont.axisVector (Illustrator 2024+): the design vector of a variable font as numbers, or null.
function aiAxisVector(font) {
  var v = null;
  try {
    v = font.axisVector;
  } catch (e) {
    return null;
  }
  if (v === undefined || v === null || v === "") return null;
  var parts = typeof v === "string" ? v.split(",") : v;
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var n = parseFloat(parts[i]);
    if (isNaN(n)) return null;
    out.push(n);
  }
  return out.length ? out : null;
}
