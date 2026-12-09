// After Effects helpers shared by jsx/ae-read.jsx and jsx/ae-build.jsx.
// Model unit = 1 px; the comp's top-left is the artboard's top-left; y down; rotation clockwise.
// Everything is reached by matchName (display names are localised).

// ---- comps and project --------------------------------------------------------

// The comp in the viewer wins over a Project-panel selection.
function aeActiveComp() {
  try {
    if (app.activeViewer && app.activeViewer.type === ViewerType.VIEWER_COMPOSITION) app.activeViewer.setActive();
  } catch (e) {}
  var item = app.project ? app.project.activeItem : null;
  if (item && item instanceof CompItem) return item;
  return null;
}

function aeFolder(name) {
  var items = app.project.items;
  for (var i = 1; i <= items.length; i++) {
    var it = items[i];
    if (it instanceof FolderItem && it.name === name && it.parentFolder === app.project.rootFolder) return it;
  }
  return items.addFolder(name);
}

function aeClamp(v, lo, hi) {
  // (no chained ternary: ExtendScript reads a ? b : c ? d : e as (a ? b : c) ? d : e)
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

// ---- colour -----------------------------------------------------------------------

function aeColor(rgb) {
  if (!rgb) return [0, 0, 0];
  return [aeClamp(rgb[0] / 255, 0, 1), aeClamp(rgb[1] / 255, 0, 1), aeClamp(rgb[2] / 255, 0, 1)];
}

function aeRgb255(c) {
  return [Math.round(c[0] * 2550) / 10, Math.round(c[1] * 2550) / 10, Math.round(c[2] * 2550) / 10];
}

// ---- blend modes ----------------------------------------------------------------

// Values of the "ADBE Vector Blend Mode" popup (menu separators take slots 2, 8, 14, 22, 25).
var AE_SHAPE_BLEND = {
  normal: 1, darken: 3, multiply: 4, colorBurn: 5, linearBurn: 6, darkerColor: 7,
  lighten: 9, screen: 10, colorDodge: 11, linearDodge: 12, lighterColor: 13,
  overlay: 15, softLight: 16, hardLight: 17, linearLight: 18, vividLight: 19, pinLight: 20, hardMix: 21,
  difference: 23, exclusion: 24, hue: 26, saturation: 27, color: 28, luminosity: 29,
};

function aeShapeBlend(name) {
  if (!name || name === "normal" || name === "passThrough") return 1;
  if (AE_SHAPE_BLEND.hasOwnProperty(name)) return AE_SHAPE_BLEND[name];
  creativelinkWarn('Blend mode "' + name + '" has no shape-level equivalent in After Effects; used normal.');
  return 1;
}

function aeShapeBlendName(v) {
  for (var k in AE_SHAPE_BLEND) if (AE_SHAPE_BLEND.hasOwnProperty(k) && AE_SHAPE_BLEND[k] === v) return k;
  return "normal";
}

// Values of a layer style's "…/mode2" popup (Photoshop's menu order, separators included). Measured on
// Ae 27 by rendering a Color Overlay in every mode: it differs from the shape popup (Dissolve, Subtract and
// Divide exist; Vivid Light comes before Linear Light).
var AE_STYLE_BLEND = {
  normal: 1, dissolve: 2, darken: 4, multiply: 5, colorBurn: 6, linearBurn: 7, darkerColor: 8,
  lighten: 10, screen: 11, colorDodge: 12, linearDodge: 13, lighterColor: 14,
  overlay: 16, softLight: 17, hardLight: 18, vividLight: 19, linearLight: 20, pinLight: 21, hardMix: 22,
  difference: 24, exclusion: 25, hue: 27, saturation: 28, color: 29, luminosity: 30, subtract: 32, divide: 33,
};

function aeStyleBlend(name) {
  if (!name || name === "passThrough") return 1;
  if (AE_STYLE_BLEND.hasOwnProperty(name)) return AE_STYLE_BLEND[name];
  creativelinkWarn('Blend mode "' + name + '" has no layer-style equivalent in After Effects; used normal.');
  return 1;
}

function aeStyleBlendName(v) {
  for (var k in AE_STYLE_BLEND) if (AE_STYLE_BLEND.hasOwnProperty(k) && AE_STYLE_BLEND[k] === v) return k;
  return "normal";
}

var AE_LAYER_BLEND_NAMES = [
  ["normal", "NORMAL"], ["dissolve", "DISSOLVE"], ["darken", "DARKEN"], ["multiply", "MULTIPLY"],
  ["colorBurn", "COLOR_BURN"], ["linearBurn", "LINEAR_BURN"], ["darkerColor", "DARKER_COLOR"],
  ["lighten", "LIGHTEN"], ["screen", "SCREEN"], ["colorDodge", "COLOR_DODGE"], ["linearDodge", "LINEAR_DODGE"],
  ["linearDodge", "ADD"], ["lighterColor", "LIGHTER_COLOR"], ["overlay", "OVERLAY"], ["softLight", "SOFT_LIGHT"],
  ["hardLight", "HARD_LIGHT"], ["vividLight", "VIVID_LIGHT"], ["linearLight", "LINEAR_LIGHT"], ["pinLight", "PIN_LIGHT"],
  ["hardMix", "HARD_MIX"], ["difference", "DIFFERENCE"], ["exclusion", "EXCLUSION"], ["subtract", "SUBTRACT"],
  ["divide", "DIVIDE"], ["hue", "HUE"], ["saturation", "SATURATION"], ["color", "COLOR"], ["luminosity", "LUMINOSITY"],
];

function aeLayerBlend(name) {
  if (!name || name === "normal" || name === "passThrough") return BlendingMode.NORMAL;
  for (var i = 0; i < AE_LAYER_BLEND_NAMES.length; i++) {
    var pair = AE_LAYER_BLEND_NAMES[i];
    if (pair[0] === name && BlendingMode[pair[1]] !== undefined) return BlendingMode[pair[1]];
  }
  creativelinkWarn('Unknown blend mode "' + name + '"; used normal.');
  return BlendingMode.NORMAL;
}

function aeLayerBlendName(mode) {
  for (var i = 0; i < AE_LAYER_BLEND_NAMES.length; i++) {
    var e = BlendingMode[AE_LAYER_BLEND_NAMES[i][1]];
    if (e !== undefined && e == mode) return AE_LAYER_BLEND_NAMES[i][0];
  }
  return "normal";
}

// ---- 2D affine matrices [a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f ----

function aeMatIdentity() {
  return [1, 0, 0, 1, 0, 0];
}

// m * n: apply n first, then m.
function aeMatMul(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function aeMatApply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function aeMatInvert(m) {
  var det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

function aeMatTranslate(x, y) {
  return [1, 0, 0, 1, x, y];
}

function aeMatScale(sx, sy) {
  return [sx, 0, 0, sy, 0, 0];
}

// Clockwise in a y-down space.
function aeMatRotate(deg) {
  var r = (deg * Math.PI) / 180,
    c = Math.cos(r),
    s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
}

// After Effects skew: rotate by the skew axis, shear x by -skew, rotate back.
function aeMatSkew(skew, axis) {
  if (!skew) return aeMatIdentity();
  var t = Math.tan((-skew * Math.PI) / 180);
  return aeMatMul(aeMatRotate(-axis), aeMatMul([1, 0, t, 1, 0, 0], aeMatRotate(axis)));
}

// translate(position) * rotate * skew * scale * translate(-anchor), scale in percent.
function aeMatCompose(anchor, position, scale, rotation, skew, skewAxis) {
  var m = aeMatTranslate(-anchor[0], -anchor[1]);
  m = aeMatMul(aeMatScale(scale[0] / 100, scale[1] / 100), m);
  if (skew) m = aeMatMul(aeMatSkew(skew, skewAxis || 0), m);
  if (rotation) m = aeMatMul(aeMatRotate(rotation), m);
  return aeMatMul(aeMatTranslate(position[0], position[1]), m);
}

// Decompose into translation, rotation, scale; `similar` = no skew and uniform scale (sign-free).
function aeMatInfo(m) {
  var sx = Math.sqrt(m[0] * m[0] + m[1] * m[1]);
  var det = m[0] * m[3] - m[1] * m[2];
  var sy = sx ? det / sx : 0;
  var rot = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
  var shear = sx ? (m[0] * m[2] + m[1] * m[3]) / (sx * sx) : 0;
  return {
    rotation: rot,
    sx: sx,
    sy: sy,
    det: det,
    scale: Math.sqrt(Math.abs(det)),
    similar: Math.abs(shear) < 1e-6 && Math.abs(Math.abs(sx) - Math.abs(sy)) < 1e-6 * Math.max(1, Math.abs(sx)) && det > 0,
  };
}

// ---- property helpers ---------------------------------------------------------------

function aeProp(parent, matchName) {
  try {
    return parent.property(matchName);
  } catch (e) {
    return null;
  }
}

function aeSet(parent, matchName, value) {
  var p = parent.property(matchName);
  if (!p) throw new Error("No property " + matchName);
  if (p.numKeys > 0) p.setValueAtTime(p.propertyGroup(p.propertyDepth).containingComp.time, value);
  else p.setValue(value);
  return p;
}

function aeTrySet(parent, matchName, value) {
  try {
    aeSet(parent, matchName, value);
    return true;
  } catch (e) {
    return false;
  }
}

function aeVal(parent, matchName, t) {
  var p = parent.property(matchName);
  if (!p) return null;
  return t === undefined ? p.value : p.valueAtTime(t, false);
}

function aeDeselectAll(comp) {
  var sel = comp.selectedLayers;
  for (var i = 0; i < sel.length; i++) sel[i].selected = false;
  var props = comp.selectedProperties;
  for (var j = 0; j < props.length; j++) {
    try {
      props[j].selected = false;
    } catch (e) {}
  }
}

// ---- fonts --------------------------------------------------------------------------

function aeFontExists(psName) {
  try {
    if (app.fonts && app.fonts.getFontsByPostScriptName) return app.fonts.getFontsByPostScriptName(psName).length > 0;
  } catch (e) {}
  return true; // can't tell on old versions; let Ae fall back
}

// ---- gradient colours via a generated .ffx preset --------------------------------------
// Scripting can't write "ADBE Vector Grad Colors" (propertyValueType NO_VALUE). An animation preset
// can: we generate a small RIFX ("FaFX") preset holding just that property's value, select the target
// property and apply the preset to its layer. Chunk sizes are computed, so values need no fixed width.

function aeU32(n) {
  return String.fromCharCode((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
}

function aeBytes(hex) {
  var s = "";
  for (var i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
  return s;
}

function aeChunk(id, data) {
  return id + aeU32(data.length) + data + (data.length % 2 ? "\u0000" : "");
}

function aeList(type, body) {
  return "LIST" + aeU32(body.length + 4) + type + body;
}

function aeFixedString(s, size) {
  var out = s.substr(0, size - 1);
  while (out.length < size) out += "\u0000";
  return out;
}

function aeZeros(n) {
  var s = "";
  while (s.length < n) s += "\u0000";
  return s;
}

// Property path from the layer down to `prop`, as "tdsp": one tdsi (index, matchName) per level.
// Members of indexed groups carry their 0-based index; members of named groups carry -1.
function aePresetPath(prop) {
  var chain = [];
  var p = prop;
  while (p && p.propertyDepth > 0) {
    var parent = p.parentProperty;
    var idx = -1;
    if (parent && parent.propertyType === PropertyType.INDEXED_GROUP) idx = p.propertyIndex - 1;
    chain.unshift(aeList("tdsi", aeChunk("tdix", aeU32(idx < 0 ? 0xffffffff : idx)) + aeChunk("tdmn", aeFixedString(p.matchName, 40))));
    p = parent;
  }
  return aeList("tdsp", aeChunk("tdot", aeU32(0xffffffff)) + aeChunk("tdpl", aeU32(chain.length)) + chain.join(""));
}

function aeNum(v) {
  var s = (Math.round(v * 1e6) / 1e6).toString();
  return s.indexOf("e") >= 0 ? v.toFixed(6) : s;
}

// Gradient Color Data as After Effects stores it: alpha stops [position, midpoint, opacity] and
// colour stops [position, midpoint, r, g, b, 1], all 0..1.
function aeGradientXml(stops) {
  function arr(vals) {
    var s = "<array>\n<array.type><float/></array.type>\n";
    for (var i = 0; i < vals.length; i++) s += "<float>" + aeNum(vals[i]) + "</float>\n";
    return s + "</array>\n";
  }
  function list(key, inner) {
    return "<prop.pair>\n<key>" + key + "</key>\n<prop.list>\n" + inner + "</prop.list>\n</prop.pair>\n";
  }
  var alpha = "",
    color = "";
  for (var i = 0; i < stops.length; i++) {
    var st = stops[i];
    var mid = st.mid === undefined || st.mid === null ? 0.5 : st.mid;
    var op = st.opacity === undefined || st.opacity === null ? 1 : st.opacity;
    var c = aeColor(st.rgb);
    alpha += list("Stop-" + i, "<prop.pair>\n<key>Stops Alpha</key>\n" + arr([st.at, mid, op]) + "</prop.pair>\n");
    color += list("Stop-" + i, "<prop.pair>\n<key>Stops Color</key>\n" + arr([st.at, mid, c[0], c[1], c[2], 1]) + "</prop.pair>\n");
  }
  function size(n) {
    return "<prop.pair>\n<key>Stops Size</key>\n<int type='unsigned' size='32'>" + n + "</int>\n</prop.pair>\n";
  }
  var data = list("Alpha Stops", list("Stops List", alpha) + size(stops.length)) + list("Color Stops", list("Stops List", color) + size(stops.length));
  return (
    "<?xml version='1.0'?>\n<prop.map version='4'>\n<prop.list>\n" +
    list("Gradient Color Data", data) +
    "<prop.pair>\n<key>Gradient Colors</key>\n<string>1.0</string>\n</prop.pair>\n</prop.list>\n</prop.map>\n"
  );
}

// Stream descriptor ("tdb4") of a non-animated custom-data property such as a gradient or a mask
// shape: magic DB99, 1 dimension, custom-data flags, then the defaults Ae writes for such streams.
// Layout taken from the "ADBE Mask Shape" streams in the presets After Effects ships
// (Presets/Legacy/*.ffx); verified on Ae 27 by rendering the result.
function aeCustomStreamTdb4() {
  var s = aeBytes("db99" + "0001" + "0007" + "0000" + "ffffffff" + "00005da8");
  s += aeBytes("3f1a36e2eb1c432d"); // 0.0001
  s += aeBytes("3ff0000000000000" + "3ff0000000000000" + "3ff0000000000000" + "3ff0000000000000"); // 1.0 x4
  s += aeBytes("0001" + "0008"); // offset 56: custom data stream flags
  s += aeZeros(79 - s.length) + "\u0001"; // offset 79
  return s + aeZeros(124 - s.length);
}

function aeGradientPreset(colorsProp, stops) {
  var name = colorsProp.name;
  var stream = aeList(
    "GCst",
    aeList("tdbs", aeChunk("tdsb", aeU32(1)) + aeChunk("tdsn", name + "\u0000") + aeChunk("tdb4", aeCustomStreamTdb4()) + aeChunk("cdat", aeU32(0))) +
      aeList("GCky", aeChunk("Utf8", aeGradientXml(stops)))
  );
  var sentinel = aeList(
    "tdsp",
    aeChunk("tdot", aeU32(0xffffffff)) + aeChunk("tdpl", aeU32(1)) + aeList("tdsi", aeChunk("tdix", aeU32(0xffffffff)) + aeChunk("tdmn", aeFixedString("ADBE End of path sentinel", 40)))
  );
  // "head"/"beso": file header and preset-wide settings block, as in Ae's own shipped presets.
  var beso = aeChunk("beso", aeBytes("00000001000000010000000000005da8001df852000000040001000107800438" + "3ff0000000000000" + "3ff0000000000000" + "00000000ffffffff"));
  var body = beso + aePresetPath(colorsProp) + aeChunk("tdsn", name + "\u0000") + sentinel + stream;
  var head = aeChunk("head", aeBytes("00000003000000570000000100000000"));
  var inner = "FaFX" + head + aeList("besc", body);
  return "RIFX" + aeU32(inner.length) + inner;
}

// Normalise stops: sorted, clamped, at most 64; a single stop becomes two.
function aeNormStops(stops) {
  var out = [];
  for (var i = 0; i < stops.length; i++) out.push(stops[i]);
  out.sort(function (a, b) {
    return a.at - b.at;
  });
  if (out.length === 1) out.push({ at: 1, mid: 0.5, rgb: out[0].rgb, opacity: out[0].opacity });
  for (var j = 0; j < out.length; j++) out[j] = { at: aeClamp(out[j].at, 0, 1), mid: out[j].mid, rgb: out[j].rgb, opacity: out[j].opacity };
  return out;
}

var AE_PRESET_COUNT = 0;

// paintProp: an "ADBE Vector Graphic - G-Fill" / "- G-Stroke" group. Returns true on success.
function aeApplyGradientColors(paintProp, stops, layer, dir) {
  if (!stops || !stops.length) return false;
  var colors = paintProp.property("ADBE Vector Grad Colors");
  if (!colors) return false;
  return aeApplyGradientPreset(colors, stops, layer, dir);
}

// colors: any gradient-colour property: a shape paint's "ADBE Vector Grad Colors" or a layer style's
// "outerGlow/gradient", "innerGlow/gradient", "gradientFill/gradient" (verified on Ae 27: the same preset
// data lands in a layer-style gradient).
function aeApplyGradientPreset(colors, stops, layer, dir) {
  if (!stops || !stops.length || !colors) return false;
  var folder = new Folder(dir || Folder.temp.fsName);
  if (!folder.exists) folder.create();
  var file = new File(folder.fsName + "/creativelink-grad-" + ++AE_PRESET_COUNT + ".ffx");
  file.encoding = "BINARY";
  if (!file.open("w")) return false;
  file.write(aeGradientPreset(colors, aeNormStops(stops)));
  file.close();
  // applyPreset works on the selection of the comp in the viewer: make it this layer's comp, select
  // the layer and the target property. With no layer selected Ae would add a new solid instead.
  var comp = layer.containingComp;
  try {
    var viewer = comp.openInViewer();
    if (viewer) viewer.setActive();
  } catch (e0) {}
  aeDeselectAll(comp);
  layer.selected = true;
  colors.selected = true;
  var before = comp.numLayers;
  try {
    layer.applyPreset(file);
    if (comp.numLayers > before) {
      comp.layer(1).remove();
      return false;
    }
  } finally {
    try {
      colors.selected = false;
      layer.selected = false;
    } catch (e) {}
    try {
      file.remove();
    } catch (e2) {}
  }
  return true;
}

// ---- PNG rendering -------------------------------------------------------------------------------
// CompItem.saveFrameToPng writes colour premultiplied by alpha (matted on black), which darkens
// anti-aliased edges and translucent pixels in every other app. On macOS we convert the file to
// straight alpha with Core Image through JXA (osascript ships with the OS). Elsewhere it stays as is.

var AE_UNPREMUL_JXA = [
  'ObjC.import("Foundation"); ObjC.import("CoreImage"); ObjC.import("CoreGraphics");',
  "function run(argv) {",
  "  var off = $.NSNull.null;",
  "  var img = $.CIImage.imageWithContentsOfURLOptions($.NSURL.fileURLWithPath(argv[0]), $.NSDictionary.dictionaryWithObjectForKey(off, $.kCIImageColorSpace));",
  '  if (!img || img.isNil()) return "ERR";',
  "  var ctx = $.CIContext.contextWithOptions($.NSDictionary.dictionaryWithObjectForKey(off, $.kCIContextWorkingColorSpace));",
  "  var cs = $.CGColorSpaceCreateWithName($.kCGColorSpaceSRGB);",
  "  var ok = ctx.writePNGRepresentationOfImageToURLFormatColorSpaceOptionsError(img.imageByUnpremultiplyingAlpha, $.NSURL.fileURLWithPath(argv[1]), $.kCIFormatRGBA8, cs, $(), null);",
  '  return ok ? "OK" : "ERR";',
  "}",
].join("\n");

function aeShellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// Returns true when the file now holds straight alpha.
function aeUnpremultiplyPng(file, dir) {
  if ($.os.indexOf("Mac") < 0 || typeof system === "undefined" || !system.callSystem) return false;
  var script = new File((dir || Folder.temp.fsName) + "/creativelink-unpremultiply.js");
  if (!script.exists) creativelinkWrite(script.fsName, AE_UNPREMUL_JXA);
  var out = new File(file.fsName.replace(/\.png$/i, "") + ".straight.png");
  var res = "";
  try {
    res = system.callSystem("/usr/bin/osascript -l JavaScript " + aeShellQuote(script.fsName) + " " + aeShellQuote(file.fsName) + " " + aeShellQuote(out.fsName));
  } catch (e) {
    return false;
  }
  if (String(res).indexOf("OK") < 0 || !out.exists) return false;
  var name = file.name;
  file.remove();
  return out.rename(name);
}

// Render one frame of `comp` to a PNG with straight alpha. Returns false when the render failed.
function aeRenderPng(comp, t, file, dir) {
  var fut = comp.saveFrameToPng(t, file);
  try {
    if (fut && fut.wait) fut.wait();
  } catch (e) {}
  var n = 0;
  while (!file.exists && n++ < 400) $.sleep(25);
  if (!file.exists) return false;
  if (!aeUnpremultiplyPng(file, dir)) creativelinkWarn("Rendered PNGs keep After Effects' premultiplied colour (edges may look dark).");
  return true;
}

// Property indices from the layer down to `prop`, so it can be found again after the layer's structure
// changes (applyPreset and addProperty invalidate references), or in a copy of the layer.
function aePropPath(prop) {
  var path = [];
  var p = prop;
  while (p && p.propertyDepth > 0) {
    path.unshift(p.propertyIndex);
    p = p.parentProperty;
  }
  return path;
}

function aeResolvePath(layer, path) {
  var p = layer;
  for (var i = 0; i < path.length; i++) p = p.property(path[i]);
  return p;
}

// ---- layer comments ---------------------------------------------------------------------------------
// The builder leaves notes for the reader in a layer's (or project item's) comment, one per line:
// "CreativeLink <kind> <json>". A comment holding only one note (older builds) reads the same.

function aeNote(obj, kind) {
  var text = "";
  try {
    text = String(obj.comment || "");
  } catch (e) {
    return null;
  }
  var prefix = "CreativeLink " + kind + " ";
  var lines = text.split("\n");
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf(prefix) !== 0) continue;
    try {
      return LJSON.parse(lines[i].substr(prefix.length));
    } catch (e2) {
      return null;
    }
  }
  return null;
}

function aeSetNote(obj, kind, data) {
  var text = "";
  try {
    text = String(obj.comment || "");
  } catch (e) {}
  var prefix = "CreativeLink " + kind + " ";
  var lines = text.length ? text.split("\n") : [];
  var out = [];
  for (var i = 0; i < lines.length; i++) if (lines[i].indexOf(prefix) !== 0) out.push(lines[i]);
  if (data !== null && data !== undefined) out.push(prefix + LJSON.stringify(data));
  try {
    obj.comment = out.join("\n");
  } catch (e2) {}
}

// ---- layer styles ---------------------------------------------------------------------------------
// Scripts can't add layer styles; the Layer > Layer Styles menu commands can, on the selected layers of the
// comp in the viewer. Command ids and match names measured on Ae 27 (the ids are looked up by name first).
var AE_STYLES = {
  dropShadow: { menu: "Drop Shadow", id: 9000 },
  innerShadow: { menu: "Inner Shadow", id: 9001 },
  outerGlow: { menu: "Outer Glow", id: 9002 },
  innerGlow: { menu: "Inner Glow", id: 9003 },
  bevelEmboss: { menu: "Bevel and Emboss", id: 9004 },
  chromeFX: { menu: "Satin", id: 9005 },
  solidFill: { menu: "Color Overlay", id: 9006 },
  gradientFill: { menu: "Gradient Overlay", id: 9007 },
  frameFX: { menu: "Stroke", id: 9008 },
};

function aeStyleCommand(kind) {
  var s = AE_STYLES[kind];
  if (!s) return 0;
  if (s.found === undefined) {
    s.found = 0;
    try {
      s.found = app.findMenuCommandId(s.menu) || 0;
    } catch (e) {}
  }
  return s.found || s.id;
}

// ---- adjustment effects ------------------------------------------------------------------------------
// Photoshop adjustments (SCHEMA.md "adjustment") <-> After Effects effects. Parameter indices and ranges
// measured on Ae 27: Levels takes 0–1 (Ps 0–255) and a gamma of at most 5; Threshold takes 0–1; Photo
// Filter's "Custom" entry is 22; Hue/Saturation renders the same as Color Balance (HLS) for the master
// channel, so it is used for both colorize and plain adjustments.

function aeFxSet(fx, idx, v) {
  var p = fx.property(fx.matchName + "-" + (idx < 10 ? "000" : "00") + idx);
  if (!p) throw new Error("No parameter " + idx + " on " + fx.matchName);
  p.setValue(v);
}

function aeFxGet(fx, idx, t) {
  var p = fx.property(fx.matchName + "-" + (idx < 10 ? "000" : "00") + idx);
  if (!p) return null;
  return t === undefined ? p.value : p.valueAtTime(t, false);
}

function aeNumOr(v, d) {
  return typeof v === "number" && isFinite(v) ? v : d;
}

var AE_ADJ_LEVELS = { composite: 4, red: 11, green: 18, blue: 25 };
var AE_ADJ_SELECTIVE = ["reds", "yellows", "greens", "cyans", "blues", "magentas", "whites", "neutrals", "blacks"];

var AE_ADJUSTMENTS = {
  brightnessContrast: "ADBE Brightness & Contrast 2",
  hueSaturation: "ADBE HUE SATURATION",
  levels: "ADBE Pro Levels2",
  exposure: "ADBE Exposure2",
  vibrance: "ADBE Vibrance",
  colorBalance: "ADBE Color Balance 2",
  photoFilter: "ADBE PhotoFilterPS",
  channelMixer: "ADBE CHANNEL MIXER",
  invert: "ADBE Invert",
  posterize: "ADBE Posterize",
  threshold: "ADBE Threshold2",
  selectiveColor: "ADBE SelectiveColor",
};

// Adds the effect for `adj` to the layer. Returns the effect, or null for an unknown type.
function aeAddAdjustment(layer, adj) {
  var mn = AE_ADJUSTMENTS[adj.type];
  if (!mn) return null;
  var fx = layer.property("ADBE Effect Parade").addProperty(mn);
  var clampWarn = false;
  function cl(v, lo, hi) {
    if (v < lo || v > hi) clampWarn = true;
    return aeClamp(v, lo, hi);
  }
  var t = adj.type;
  if (t === "brightnessContrast") {
    aeFxSet(fx, 1, cl(aeNumOr(adj.brightness, 0), -150, 150));
    aeFxSet(fx, 2, cl(aeNumOr(adj.contrast, 0), -100, 100));
    aeFxSet(fx, 3, adj.legacy ? 1 : 0);
  } else if (t === "hueSaturation") {
    if (adj.colorize) {
      aeFxSet(fx, 7, 1);
      aeFxSet(fx, 8, aeNumOr(adj.hue, 0));
      aeFxSet(fx, 9, cl(aeNumOr(adj.saturation, 25), 0, 100));
      aeFxSet(fx, 10, cl(aeNumOr(adj.lightness, 0), -100, 100));
    } else {
      aeFxSet(fx, 4, aeNumOr(adj.hue, 0));
      aeFxSet(fx, 5, cl(aeNumOr(adj.saturation, 0), -100, 100));
      aeFxSet(fx, 6, cl(aeNumOr(adj.lightness, 0), -100, 100));
    }
  } else if (t === "levels") {
    var chans = ["composite", "red", "green", "blue"];
    for (var c = 0; c < chans.length; c++) {
      var lv = chans[c] === "composite" ? adj : adj[chans[c]];
      if (!lv) continue;
      var b = AE_ADJ_LEVELS[chans[c]];
      aeFxSet(fx, b, aeNumOr(lv.inputBlack, 0) / 255);
      aeFxSet(fx, b + 1, aeNumOr(lv.inputWhite, 255) / 255);
      aeFxSet(fx, b + 2, cl(aeNumOr(lv.gamma, 1), 0.01, 5));
      aeFxSet(fx, b + 3, aeNumOr(lv.outputBlack, 0) / 255);
      aeFxSet(fx, b + 4, aeNumOr(lv.outputWhite, 255) / 255);
    }
  } else if (t === "exposure") {
    aeFxSet(fx, 3, cl(aeNumOr(adj.exposure, 0), -100, 100));
    aeFxSet(fx, 4, cl(aeNumOr(adj.offset, 0), -2, 2));
    aeFxSet(fx, 5, cl(aeNumOr(adj.gamma, 1), 0.1, 10));
  } else if (t === "vibrance") {
    aeFxSet(fx, 1, cl(aeNumOr(adj.vibrance, 0), -100, 100));
    aeFxSet(fx, 2, cl(aeNumOr(adj.saturation, 0), -100, 100));
  } else if (t === "colorBalance") {
    var tones = ["shadows", "midtones", "highlights"];
    for (var k = 0; k < 3; k++) {
      var v = adj[tones[k]] || [0, 0, 0];
      for (var j = 0; j < 3; j++) aeFxSet(fx, k * 3 + j + 1, cl(aeNumOr(v[j], 0), -100, 100));
    }
    aeFxSet(fx, 10, adj.preserveLuminosity === false ? 0 : 1);
  } else if (t === "photoFilter") {
    aeFxSet(fx, 1, 22); // Custom
    aeFxSet(fx, 2, aeColor(adj.rgb || [236, 138, 0]));
    aeFxSet(fx, 3, cl(aeNumOr(adj.density, 25), 0, 100));
    aeFxSet(fx, 4, adj.preserveLuminosity === false ? 0 : 1);
  } else if (t === "channelMixer") {
    var outs = ["red", "green", "blue"];
    for (var o = 0; o < 3; o++) {
      var row = adj[outs[o]] || [o === 0 ? 100 : 0, o === 1 ? 100 : 0, o === 2 ? 100 : 0, 0];
      for (var q = 0; q < 4; q++) aeFxSet(fx, o * 4 + q + 1, cl(aeNumOr(row[q], 0), -200, 200));
    }
    aeFxSet(fx, 13, adj.monochrome ? 1 : 0);
  } else if (t === "posterize") {
    aeFxSet(fx, 1, cl(Math.round(aeNumOr(adj.levels, 4)), 2, 255));
  } else if (t === "threshold") {
    aeFxSet(fx, 1, cl(aeNumOr(adj.level, 128), 1, 255) / 255);
  } else if (t === "selectiveColor") {
    aeFxSet(fx, 1, adj.method === "absolute" ? 2 : 1);
    for (var s = 0; s < AE_ADJ_SELECTIVE.length; s++) {
      var cmyk = adj[AE_ADJ_SELECTIVE[s]];
      if (!cmyk) continue;
      for (var u = 0; u < 4; u++) aeFxSet(fx, 9 + s * 6 + u, cl(aeNumOr(cmyk[u], 0), -100, 100));
    }
  }
  if (clampWarn) creativelinkWarn('Some "' + t + '" values are outside After Effects\' range and were clamped.');
  return fx;
}

// The adjustment an effect expresses exactly, or null.
function aeReadAdjustment(fx, t) {
  var mn = fx.matchName;
  function g(i) {
    return aeFxGet(fx, i, t);
  }
  function r1(v) {
    return Math.round(v * 1000) / 1000;
  }
  if (mn === "ADBE Brightness & Contrast 2") return { type: "brightnessContrast", brightness: g(1), contrast: g(2), legacy: !!g(3) };
  if (mn === "ADBE HUE SATURATION") {
    if (g(2) !== 1) return null; // a single channel
    if (g(7)) return { type: "hueSaturation", hue: g(8), saturation: g(9), lightness: g(10), colorize: true };
    return { type: "hueSaturation", hue: g(4), saturation: g(5), lightness: g(6), colorize: false };
  }
  if (mn === "ADBE Color Balance (HLS)") return { type: "hueSaturation", hue: g(1), saturation: g(3), lightness: g(2), colorize: false };
  if (mn === "ADBE Pro Levels2") {
    if (g(38) !== 3 || g(39) !== 3) return null; // clipping options other than the default
    var a = g(32), b = g(33), c = g(34), d = g(35), e = g(36);
    if (a !== 0 || b !== 1 || c !== 1 || d !== 0 || e !== 1) return null; // alpha levels
    var out = { type: "levels" };
    var lv = function (base) {
      return { inputBlack: r1(g(base) * 255), inputWhite: r1(g(base + 1) * 255), gamma: r1(g(base + 2)), outputBlack: r1(g(base + 3) * 255), outputWhite: r1(g(base + 4) * 255) };
    };
    var whole = lv(4);
    for (var k in whole) if (whole.hasOwnProperty(k)) out[k] = whole[k];
    var chans = ["red", "green", "blue"];
    for (var i = 0; i < 3; i++) {
      var ch = lv(AE_ADJ_LEVELS[chans[i]]);
      if (ch.inputBlack !== 0 || ch.inputWhite !== 255 || ch.gamma !== 1 || ch.outputBlack !== 0 || ch.outputWhite !== 255) out[chans[i]] = ch;
    }
    return out;
  }
  if (mn === "ADBE Exposure2") {
    if (g(1) !== 1 || g(22)) return null; // per-channel, or linear-light conversion bypassed
    return { type: "exposure", exposure: g(3), offset: g(4), gamma: g(5) };
  }
  if (mn === "ADBE Vibrance") return { type: "vibrance", vibrance: g(1), saturation: g(2) };
  if (mn === "ADBE Color Balance 2") {
    return { type: "colorBalance", shadows: [g(1), g(2), g(3)], midtones: [g(4), g(5), g(6)], highlights: [g(7), g(8), g(9)], preserveLuminosity: !!g(10) };
  }
  if (mn === "ADBE PhotoFilterPS") {
    if (g(1) !== 22 && g(1) !== 21) return null; // a preset filter
    return { type: "photoFilter", rgb: aeRgb255(g(2)), density: g(3), preserveLuminosity: !!g(4) };
  }
  if (mn === "ADBE CHANNEL MIXER") {
    return { type: "channelMixer", red: [g(1), g(2), g(3), g(4)], green: [g(5), g(6), g(7), g(8)], blue: [g(9), g(10), g(11), g(12)], monochrome: !!g(13) };
  }
  if (mn === "ADBE Invert") {
    if (g(1) !== 1 || g(2)) return null; // another channel, or blended
    return { type: "invert" };
  }
  if (mn === "ADBE Posterize") return { type: "posterize", levels: Math.round(g(1)) };
  if (mn === "ADBE Threshold2") return { type: "threshold", level: Math.round(aeClamp(g(1), 0, 1) * 255) };
  if (mn === "ADBE SelectiveColor") {
    var sc = { type: "selectiveColor", method: g(1) === 2 ? "absolute" : "relative" };
    for (var s = 0; s < AE_ADJ_SELECTIVE.length; s++) {
      var base = 9 + s * 6;
      sc[AE_ADJ_SELECTIVE[s]] = [g(base), g(base + 1), g(base + 2), g(base + 3)];
    }
    return sc;
  }
  return null;
}

// ---- layer space ----------------------------------------------------------------------------------

// Layer space -> parent space (anchor, position, scale, rotation) at comp time t.
function aeLayerLocalMatrix(L, t) {
  var tr = L.property("ADBE Transform Group");
  var a = tr.property("ADBE Anchor Point").valueAtTime(t, false);
  var posProp = tr.property("ADBE Position");
  var p;
  if (posProp.dimensionsSeparated) p = [tr.property("ADBE Position_0").valueAtTime(t, false), tr.property("ADBE Position_1").valueAtTime(t, false)];
  else p = posProp.valueAtTime(t, false);
  return aeMatCompose(a, p, tr.property("ADBE Scale").valueAtTime(t, false), tr.property("ADBE Rotate Z").valueAtTime(t, false), 0, 0);
}

// Layer space -> comp space through every parent.
function aeLayerMatrix(L, t) {
  var m = aeLayerLocalMatrix(L, t);
  var p = L.parent;
  var guard = 0;
  while (p && guard++ < 100) {
    m = aeMatMul(aeLayerLocalMatrix(p, t), m);
    p = p.parent;
  }
  return m;
}

function aeShapeGroupMatrix(tg, t) {
  function v(mn) {
    return tg.property(mn).valueAtTime(t, false);
  }
  return aeMatCompose(v("ADBE Vector Anchor"), v("ADBE Vector Position"), v("ADBE Vector Scale"), v("ADBE Vector Rotation"), v("ADBE Vector Skew"), v("ADBE Vector Skew Axis"));
}

// The space a shape-layer property lives in (its layer and every enclosing shape group) -> comp space.
function aePropertySpace(prop, t) {
  var chain = [];
  var p = prop.parentProperty;
  while (p && p.propertyDepth > 0) {
    if (p.matchName === "ADBE Vector Group") chain.unshift(p);
    p = p.parentProperty;
  }
  var layer = prop.propertyGroup(prop.propertyDepth);
  var m = aeLayerMatrix(layer, t);
  for (var i = 0; i < chain.length; i++) m = aeMatMul(m, aeShapeGroupMatrix(chain[i].property("ADBE Vector Transform Group"), t));
  return m;
}

// Comp-space bounds [x0, y0, x1, y1] of a layer's content at time t (sourceRectAtTime through its transforms),
// or null when it has none. Effects and layer styles aren't included.
function aeLayerBounds(L, t) {
  var r;
  try {
    r = L.sourceRectAtTime(t, true);
  } catch (e) {
    return null;
  }
  if (!r || !(r.width > 0 || r.height > 0)) return null;
  var M = aeLayerMatrix(L, t);
  var cs = [aeMatApply(M, r.left, r.top), aeMatApply(M, r.left + r.width, r.top), aeMatApply(M, r.left + r.width, r.top + r.height), aeMatApply(M, r.left, r.top + r.height)];
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  for (var k = 0; k < 4; k++) {
    b[0] = Math.min(b[0], cs[k][0]);
    b[1] = Math.min(b[1], cs[k][1]);
    b[2] = Math.max(b[2], cs[k][0]);
    b[3] = Math.max(b[3], cs[k][1]);
  }
  return b;
}

function aeUnionBounds(a, b) {
  if (!a) return b ? [b[0], b[1], b[2], b[3]] : null;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

// ---- animation ----------------------------------------------------------------------------------

function aeAnimated(prop) {
  try {
    return prop.numKeys > 0 || (prop.expressionEnabled && !!prop.expression);
  } catch (e) {
    return false;
  }
}

// Copies a property's value or keyframes (interpolation, eases, spatial tangents, roving) and its expression
// onto another property of the same kind; map(v) changes each value (an offset, say).
function aeCopyAnimation(src, dst, map) {
  if (!map)
    map = function (v) {
      return v;
    };
  for (var k = dst.numKeys; k >= 1; k--) dst.removeKey(k);
  try {
    if (dst.expression) dst.expression = "";
  } catch (e0) {}
  if (src.numKeys === 0) dst.setValue(map(src.value));
  else {
    for (var i = 1; i <= src.numKeys; i++) dst.setValueAtTime(src.keyTime(i), map(src.keyValue(i)));
    for (var j = 1; j <= src.numKeys; j++) {
      try {
        dst.setInterpolationTypeAtKey(j, src.keyInInterpolationType(j), src.keyOutInterpolationType(j));
      } catch (e1) {}
      try {
        dst.setTemporalEaseAtKey(j, src.keyInTemporalEase(j), src.keyOutTemporalEase(j));
        dst.setTemporalContinuousAtKey(j, src.keyTemporalContinuous(j));
        dst.setTemporalAutoBezierAtKey(j, src.keyTemporalAutoBezier(j));
      } catch (e2) {}
      if (src.isSpatial) {
        try {
          dst.setSpatialTangentsAtKey(j, src.keyInSpatialTangent(j), src.keyOutSpatialTangent(j));
          dst.setSpatialContinuousAtKey(j, src.keySpatialContinuous(j));
          dst.setSpatialAutoBezierAtKey(j, src.keySpatialAutoBezier(j));
        } catch (e3) {}
      }
    }
    for (var r = 1; r <= src.numKeys; r++) {
      try {
        if (src.isSpatial && src.keyRoving(r)) dst.setRovingAtKey(r, true);
      } catch (e4) {}
    }
  }
  try {
    if (src.expression) {
      dst.expression = src.expression;
      dst.expressionEnabled = src.expressionEnabled;
    }
  } catch (e5) {}
}

// Copies one layer's position (separated or not, plus `offset`), rotation, scale and, with `anchor`, anchor
// point onto another layer's transform.
function aeCopyTransform(srcL, dstL, offset, anchor) {
  var s = srcL.property("ADBE Transform Group"),
    d = dstL.property("ADBE Transform Group");
  var ox = offset ? offset[0] : 0,
    oy = offset ? offset[1] : 0;
  function shift(v) {
    var out = [];
    for (var i = 0; i < v.length; i++) {
      var d = 0;
      if (i === 0) d = ox;
      if (i === 1) d = oy;
      out.push(v[i] + d);
    }
    return out;
  }
  var sp = s.property("ADBE Position");
  if (sp.dimensionsSeparated) {
    d.property("ADBE Position").dimensionsSeparated = true;
    aeCopyAnimation(s.property("ADBE Position_0"), d.property("ADBE Position_0"), function (v) {
      return v + ox;
    });
    aeCopyAnimation(s.property("ADBE Position_1"), d.property("ADBE Position_1"), function (v) {
      return v + oy;
    });
  } else {
    if (d.property("ADBE Position").dimensionsSeparated) d.property("ADBE Position").dimensionsSeparated = false;
    aeCopyAnimation(sp, d.property("ADBE Position"), shift);
  }
  aeCopyAnimation(s.property("ADBE Rotate Z"), d.property("ADBE Rotate Z"));
  aeCopyAnimation(s.property("ADBE Scale"), d.property("ADBE Scale"));
  if (anchor) aeCopyAnimation(s.property("ADBE Anchor Point"), d.property("ADBE Anchor Point"));
}

// Adds (dx, dy) to a layer's position, keyframes included. False when an expression drives it.
function aeOffsetPosition(L, dx, dy) {
  var tr = L.property("ADBE Transform Group");
  var pos = tr.property("ADBE Position");
  var props = pos.dimensionsSeparated ? [[tr.property("ADBE Position_0"), dx], [tr.property("ADBE Position_1"), dy]] : [[pos, null]];
  var ok = true;
  for (var i = 0; i < props.length; i++) {
    var p = props[i][0];
    if (p.expressionEnabled && p.expression) ok = false;
    var f = function (v) {
      if (props[i][1] !== null) return v + props[i][1];
      var out = [];
      for (var k = 0; k < v.length; k++) {
        var d = 0;
        if (k === 0) d = dx;
        if (k === 1) d = dy;
        out.push(v[k] + d);
      }
      return out;
    };
    if (p.numKeys) for (var j = 1; j <= p.numKeys; j++) p.setValueAtKey(j, f(p.keyValue(j)));
    else p.setValue(f(p.value));
  }
  return ok;
}

// ---- group layers ------------------------------------------------------------------
// A group layer is a null CreativeLink made for a group (split mode; its comment notes "CreativeLink group"), or an
// shape layer whose first content is a rectangle named "Bounds".

function aeIsGroupLayer(L) {
  try {
    if (L.nullLayer) return aeNote(L, "group") !== null;
    if (L instanceof ShapeLayer) return !!aeBoundsRect(L);
  } catch (e) {}
  return false;
}

function aeBoundsRect(L) {
  try {
    var root = L.property("ADBE Root Vectors Group");
    if (!root || root.numProperties < 1) return null;
    var p = root.property(1);
    if (p.matchName === "ADBE Vector Shape - Rect" && String(p.name).toLowerCase() === "bounds") return p;
  } catch (e) {}
  return null;
}

// Every layer parented (directly or not) to `L`.
function aeDescendants(comp, L) {
  var out = [];
  for (var i = 1; i <= comp.numLayers; i++) {
    var c = comp.layer(i);
    var p = c.parent,
      guard = 0;
    while (p && guard++ < 100) {
      if (p.index === L.index) {
        out.push(c);
        break;
      }
      p = p.parent;
    }
  }
  return out;
}

function aeMakeGroupNull(comp, name) {
  var nl = comp.layers.addNull();
  nl.name = name || "Group";
  aeSetNote(nl, "group", {});
  try {
    var idx = app.preferences.getPrefAsLong("Label Preference Indices Section 5", "Null Label Index", PREFType.PREF_Type_MACHINE_INDEPENDENT);
    if (idx >= 0 && idx <= 16) nl.label = idx;
  } catch (e) {}
  return nl;
}

// Layer ids (Ae 22+) of a comp, to find the layer an operation added.
function aeLayerIds(comp) {
  var ids = {};
  for (var i = 1; i <= comp.numLayers; i++) {
    try {
      ids[comp.layer(i).id] = true;
    } catch (e) {}
  }
  return ids;
}

function aeNewLayer(comp, known) {
  for (var i = 1; i <= comp.numLayers; i++) {
    var id = null;
    try {
      id = comp.layer(i).id;
    } catch (e) {}
    if (id !== null && id !== undefined && !known[id]) return comp.layer(i);
  }
  return comp.layer(1);
}

// Decomp: a precomp layer -> copies of its layers in the containing comp, in place, under a group null that
// takes over the precomp layer's transform (keyframes included). The precomp layer is removed; the source comp
// too when nothing uses it any more, unless opts.preserveSource. Returns { group, layers } or null.
// Copies are made bottom to top and every parent/matte link is mapped by source index.
function aeDecompose(P, opts) {
  opts = opts || {};
  var comp = P.containingComp,
    src = P.source;
  if (!(src instanceof CompItem) || !src.numLayers) return null;
  var warn = opts.warn || creativelinkWarn;
  if (P.timeRemapEnabled || Math.abs(P.stretch - 100) > 1e-6) warn('"' + P.name + '" is time-remapped or stretched; its layers keep their own timing.');
  if (P.threeDLayer) warn('"' + P.name + '" is a 3D layer; its layers were placed in 2D.');
  var fx = P.property("ADBE Effect Parade");
  if ((fx && fx.numProperties) || P.property("ADBE Mask Parade").numProperties) warn('Effects and masks on "' + P.name + '" apply to the whole precomp and were dropped.');
  var recs = [];
  var n = src.numLayers;
  // copyToComp pastes above the target comp's selected layer, so the copy is found as the layer that is new
  aeDeselectAll(comp);
  for (var i = n; i >= 1; i--) {
    var L = src.layer(i);
    var rec = { src: L, locked: L.locked, enabled: L.enabled, name: L.name, parent: L.parent ? L.parent.index : 0, matte: 0, matteType: null, startTime: L.startTime, inPoint: L.inPoint, outPoint: L.outPoint };
    try {
      if (L.hasTrackMatte && L.trackMatteLayer) {
        rec.matte = L.trackMatteLayer.index;
        rec.matteType = L.trackMatteType;
      }
    } catch (e) {}
    if (rec.locked) L.locked = false;
    var par = L.parent;
    var known = aeLayerIds(comp);
    // Ae 27 refuses to copy a parented layer inside an undo group: detach it for the copy, keeping its values
    if (par) L.setParentWithJump(null);
    try {
      L.copyToComp(comp);
    } finally {
      if (par) L.setParentWithJump(par);
      if (rec.locked) L.locked = true;
    }
    rec.copy = aeNewLayer(comp, known);
    rec.copy.name = rec.name;
    recs[i] = rec;
  }
  // timing: layer time in the precomp + the precomp layer's start, within its trim
  for (var t = 1; t <= n; t++) {
    var c = recs[t].copy;
    try {
      if (c.locked) c.locked = false;
      c.startTime = recs[t].startTime + P.startTime;
      var a = Math.max(recs[t].inPoint + P.startTime, P.inPoint),
        b = Math.min(recs[t].outPoint + P.startTime, P.outPoint);
      if (b > a) {
        c.inPoint = a;
        c.outPoint = b;
      }
    } catch (e2) {}
    try {
      if (c.parent) c.setParentWithJump(null);
    } catch (e3) {}
  }
  // the group null: the precomp's only root layer when it is a still, unrotated, unscaled group layer (what the
  // Precomp tool leaves) becomes the group again, with the precomp layer's animation and its anchor moved so the
  // picture doesn't change; otherwise a new null takes the precomp layer's transform
  var roots = [];
  for (var q = 1; q <= n; q++) if (!recs[q].parent && !recs[q].src.isTrackMatte) roots.push(q);
  var G = null,
    reuse = false;
  var pt = P.property("ADBE Transform Group");
  var pAnchor = pt.property("ADBE Anchor Point").value;
  var gAnchor = null;
  if (roots.length === 1 && aeIsGroupLayer(recs[roots[0]].src) && !aeAnimated(pt.property("ADBE Anchor Point"))) {
    var gt = recs[roots[0]].src.property("ADBE Transform Group");
    var gp = gt.property("ADBE Position").dimensionsSeparated ? [gt.property("ADBE Position_0").value, gt.property("ADBE Position_1").value] : gt.property("ADBE Position").value;
    var gs = gt.property("ADBE Scale").value;
    var still = !aeAnimated(gt.property("ADBE Position")) && !aeAnimated(gt.property("ADBE Rotate Z")) && !aeAnimated(gt.property("ADBE Scale")) && !aeAnimated(gt.property("ADBE Anchor Point"));
    if (gt.property("ADBE Position").dimensionsSeparated) still = still && !aeAnimated(gt.property("ADBE Position_0")) && !aeAnimated(gt.property("ADBE Position_1"));
    if (still && Math.abs(gt.property("ADBE Rotate Z").value) < 1e-6 && Math.abs(gs[0] - 100) < 1e-6 && Math.abs(gs[1] - 100) < 1e-6) {
      G = recs[roots[0]].copy;
      reuse = true;
      // P * T(gp) * T(-ga) = T(pos) R S T(-(ga + anchorP - gp))
      var ga = gt.property("ADBE Anchor Point").value;
      gAnchor = [ga[0] + pAnchor[0] - gp[0], ga[1] + pAnchor[1] - gp[1]];
      if (ga.length > 2) gAnchor.push(ga[2]);
    }
  }
  if (!G) {
    G = aeMakeGroupNull(comp, P.name);
    try {
      G.label = P.label;
    } catch (e4) {}
  }
  aeCopyTransform(P, G, null, !reuse);
  if (gAnchor) G.property("ADBE Transform Group").property("ADBE Anchor Point").setValue(gAnchor);
  try {
    G.startTime = P.startTime;
    G.inPoint = P.inPoint;
    G.outPoint = P.outPoint;
  } catch (e5) {}
  if (P.parent) G.setParentWithJump(P.parent);
  // links: parents and mattes by source index
  for (var k = 1; k <= n; k++) {
    var r = recs[k];
    if (r.copy === G) continue;
    if (r.parent) r.copy.setParentWithJump(recs[r.parent].copy);
    else r.copy.setParentWithJump(G);
  }
  for (var m = 1; m <= n; m++) {
    var rm = recs[m];
    if (!rm.matte) continue;
    try {
      rm.copy.setTrackMatte(recs[rm.matte].copy, rm.matteType);
    } catch (e6) {}
  }
  for (var e7 = 1; e7 <= n; e7++) {
    try {
      recs[e7].copy.enabled = recs[e7].enabled; // a switched-on matte stays visible (Ae 23+)
    } catch (e8) {}
  }
  // the precomp layer's own clip and opacity go onto the copies
  var op = P.property("ADBE Transform Group").property("ADBE Opacity");
  if (aeAnimated(op)) warn('The opacity animation of "' + P.name + '" was dropped.');
  var opv = op.value;
  var pm = null,
    pmType = null;
  try {
    if (P.hasTrackMatte && P.trackMatteLayer) {
      pm = P.trackMatteLayer;
      pmType = P.trackMatteType;
    }
  } catch (e9) {}
  var ownMatte = false;
  for (var o = 1; o <= n; o++) {
    var ro = recs[o];
    if (ro.copy === G || ro.src.isTrackMatte) continue;
    if (opv < 100) {
      var cop = ro.copy.property("ADBE Transform Group").property("ADBE Opacity");
      if (!aeAnimated(cop)) cop.setValue((cop.value * opv) / 100);
    }
    if (pm) {
      if (ro.matte) ownMatte = true;
      else {
        try {
          ro.copy.setTrackMatte(pm, pmType);
        } catch (e10) {}
      }
    }
  }
  if (opv < 100) warn('The opacity of "' + P.name + '" was multiplied into its layers (overlaps may look different).');
  if (ownMatte) warn('Some layers of "' + P.name + '" have their own track matte; the precomp\'s matte was left off them.');
  if (P.blendingMode !== BlendingMode.NORMAL) warn('The blend mode of "' + P.name + '" was dropped.');
  // layers that hung off the precomp layer follow the group null (same transform)
  for (var h = 1; h <= comp.numLayers; h++) {
    var hl = comp.layer(h);
    try {
      if (hl.parent && hl.parent.index === P.index) hl.setParentWithJump(G);
    } catch (e11) {}
    try {
      if (hl.hasTrackMatte && hl.trackMatteLayer && hl.trackMatteLayer.index === P.index) warn('"' + hl.name + '" used "' + P.name + '" as its track matte; that matte was removed.');
    } catch (e12) {}
  }
  // stacking: the copies take the precomp layer's place, the null right above them
  for (var s = 1; s <= n; s++) recs[s].copy.moveBefore(P);
  if (!reuse) G.moveBefore(recs[1].copy);
  for (var lk = 1; lk <= n; lk++) {
    try {
      if (recs[lk].locked) recs[lk].copy.locked = true;
    } catch (e13) {}
  }
  P.remove();
  if (!opts.preserveSource) {
    try {
      if (!src.usedIn.length) {
        var folder = src.parentFolder;
        src.remove();
        if (folder && folder !== app.project.rootFolder && folder.name === "CreativeLink" && folder.numItems === 0) folder.remove();
      }
    } catch (e14) {}
  }
  var layers = [G];
  for (var z = 1; z <= n; z++) if (recs[z].copy !== G) layers.push(recs[z].copy);
  return { group: G, layers: layers };
}
