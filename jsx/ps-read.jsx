// Reads Photoshop content into a creativelink/2 document (see SCHEMA.md). `args.what` picks the kind:
// layers (default), artboard, guides, swatches, file, sequence.
// Coordinates: model units (mode "physical": points, px x 72/ppi; "pixel": px), y-down, relative to the
// artboard that contains the (first) selected layer, or the canvas.

var P = {}; // run state

function main(args) {
  if (!app.documents.length) return creativelinkError("NO_DOCUMENT", "Open a Photoshop document first.");
  var what = args.what || "layers";
  var doc = app.activeDocument;
  var prevUnits = app.preferences.rulerUnits;
  var prevDialogs = app.displayDialogs;
  app.preferences.rulerUnits = Units.PIXELS;
  app.displayDialogs = DialogModes.NO;
  var res = doc.resolution;
  var inv = args.mode === "pixel" ? 1 : 72 / res; // document pixels -> model units
  P = {
    doc: doc,
    docId: docId(),
    res: res,
    mode: args.mode === "pixel" ? "pixel" : "physical",
    inv: inv,
    rasterAll: !!args.raster,
    // what the target builds natively (SCHEMA.md "Reader arguments that depend on the target")
    styles: creativelinkTargetCan(args, "styles"),
    mattes: creativelinkTargetCan(args, "mattes"),
    adjustments: creativelinkTargetCan(args, "adjustments"),
    // subpath op "intersect": Photoshop and After Effects (Merge Paths) build it; other targets get pixels
    intersect: creativelinkTargetCan(args, "intersect"),
    // rendered images: args.rasterScale px per model unit, never below the layer's own pixels
    rasterScale: args.rasterScale > 0 && args.rasterScale * inv > 1.0001 ? args.rasterScale * inv : 1,
    tmpDir: args.tmpDir,
    imageCount: 0,
    byId: null,
    selected: {},
    ab: null,
    byIdBounds: function (id) {
      var b = psGetLayer(id).getObjectValue(sID("bounds"));
      return [b.getUnitDoubleValue(sID("left")), b.getUnitDoubleValue(sID("top")), b.getUnitDoubleValue(sID("right")), b.getUnitDoubleValue(sID("bottom"))];
    },
  };
  var ids = psSelectedLayerIds();
  try {
    if (what === "layers") return readLayers(args, ids);
    if (what === "artboard") return envelope("artboard", artboardContext(ids));
    if (what === "guides") return readGuides(ids);
    if (what === "swatches") return readSwatches(ids);
    if (what === "file") return readFile(ids);
    if (what === "sequence") return readSequence(ids);
    return creativelinkError("UNSUPPORTED", "Photoshop can't send " + what + ".");
  } finally {
    // reading may change the targeted layers (raster export); restore the user's selection
    try {
      app.activeDocument = doc;
      if (ids.length) {
        psSelectLayer(ids[0]);
        for (var j = 1; j < ids.length; j++) psSelectLayer(ids[j], true);
      }
    } catch (e) {}
    app.preferences.rulerUnits = prevUnits;
    app.displayDialogs = prevDialogs;
  }
}

function pt(v) {
  return v * P.inv;
}

function docId() {
  try {
    var r = new ActionReference();
    r.putProperty(cID("Prpr"), sID("documentID"));
    r.putEnumerated(cID("Dcmn"), cID("Ordn"), cID("Trgt"));
    return executeActionGet(r).getInteger(sID("documentID"));
  } catch (e) {
    return 0;
  }
}

// Stable asset id of a layer's rendered pixels (SCHEMA image/sequence `key`).
function layerKey(id) {
  return "ps:" + P.docId + ":" + id;
}

function envelope(kind, artboard) {
  return { format: "creativelink/2", kind: kind, source: "photoshop", unit: "pt", mode: P.mode, document: P.doc.name, artboard: artboard };
}

// Origin: the artboard of the first selected layer, else the canvas. Sets P.ab (pixels) and returns the SCHEMA Artboard.
function artboardContext(ids) {
  var ab = null;
  try {
    if (ids.length) ab = psArtboardOf(ids[0]);
  } catch (e) {}
  if (!ab) ab = { left: 0, top: 0, width: P.doc.width.as("px"), height: P.doc.height.as("px"), name: P.doc.name.replace(/\.[^.]+$/, ""), background: null };
  P.ab = ab;
  var out = { name: ab.name, width: pt(ab.width), height: pt(ab.height), background: ab.background };
  var tl = timelineInfo();
  if (tl) {
    out.frameRate = tl.frameRate;
    out.duration = tl.frameCount / tl.frameRate;
  }
  return out;
}

// ---- kinds ------------------------------------------------------------------

function readLayers(args, ids) {
  if (!ids.length) return creativelinkError("NO_SELECTION", "Select one or more layers in Photoshop first.");
  for (var s = 0; s < ids.length; s++) P.selected[ids[s]] = true;
  var artboard = artboardContext(ids);
  P.globalAngle = globalLight("globalAngle", 120);
  P.globalAltitude = globalLight("globalAltitude", 30);
  var top = topLevelSelection(ids);
  var nodes;
  if (args.flatten && args.raster) {
    // one image of the whole selection, blended as it shows
    var name = top.length === 1 ? psGetLayer(top[0]).getString(cID("Nm  ")) : P.doc.name.replace(/\.[^.]+$/, "");
    var flat = rasterLayers(top, { name: name, opacity: 1, blendMode: "normal" }, false, { flatten: true });
    if (flat) {
      delete flat._baked;
      flat.key = layerKey(top.join("-"));
    }
    nodes = flat ? [flat] : [];
  } else nodes = readList(top, true);
  for (var i = 0; i < nodes.length; i++) creativelinkTranslateNode(nodes[i], -pt(P.ab.left), -pt(P.ab.top));
  var out = envelope("layers", artboard);
  out.nodes = nodes;
  return out;
}

function readGuides(ids) {
  var artboard = artboardContext(ids);
  var guides = [];
  var g = P.doc.guides;
  for (var i = 0; i < g.length; i++) {
    var c = g[i].coordinate.as("px");
    if (g[i].direction == Direction.HORIZONTAL) guides.push({ orientation: "horizontal", position: pt(c - P.ab.top) });
    else guides.push({ orientation: "vertical", position: pt(c - P.ab.left) });
  }
  if (!guides.length) return creativelinkError("NO_SELECTION", "This document has no guides.");
  var out = envelope("guides", artboard);
  out.guides = guides;
  return out;
}

function readFile(ids) {
  var artboard = artboardContext(ids);
  var f = null;
  try {
    f = P.doc.fullName;
  } catch (e) {}
  if (!f || !f.exists) return creativelinkError("UNSAVED", "Save the Photoshop document first.");
  if (!P.doc.saved) creativelinkWarn("The document has unsaved changes; sending the last saved version");
  var ext = (/\.([^.]+)$/.exec(f.name) || [0, "psd"])[1].toLowerCase();
  var out = envelope("file", artboard);
  out.path = f.fsName;
  out.fileType = "psd";
  if (ext === "pdf") out.fileType = "pdf";
  else if (ext === "ai") out.fileType = "ai";
  return out;
}

// Photoshop has no scripting access to swatch colours, so the Swatches panel is saved to an .aco file and parsed.
function readSwatches(ids) {
  var artboard = artboardContext(ids);
  var f = new File(P.tmpDir + "/swatches.aco");
  try {
    var d = new ActionDescriptor();
    d.putPath(cID("null"), f);
    var r = new ActionReference();
    r.putProperty(cID("Prpr"), cID("Clrs"));
    r.putEnumerated(cID("capp"), cID("Ordn"), cID("Trgt"));
    d.putReference(cID("T   "), r);
    executeAction(cID("save"), d, DialogModes.NO);
  } catch (e) {
    // Photoshop 2027 refuses to save swatches from a script; its settings keep the panel as an .aco file
    // (written when Photoshop quits).
    f = new File(app.preferencesFolder + "/Swatches.psp");
    if (!f.exists) return creativelinkError("UNSUPPORTED", "Photoshop doesn't let scripts read its swatches.");
    creativelinkWarn("Read Photoshop's saved swatches; swatches added since Photoshop started may be missing");
  }
  var swatches = parseAco(f);
  if (!swatches.length) return creativelinkError("NO_SELECTION", "The Swatches panel has no colour swatches.");
  var out = envelope("swatches", artboard);
  out.swatches = swatches;
  return out;
}

function parseAco(f) {
  f.encoding = "BINARY";
  if (!f.open("r")) throw new Error("Cannot read " + f.fsName);
  var s = f.read();
  f.close();
  var pos = 0;
  function u16() {
    var v = (s.charCodeAt(pos) << 8) | s.charCodeAt(pos + 1);
    pos += 2;
    return v;
  }
  function u32() {
    return u16() * 65536 + u16();
  }
  function color() {
    var space = u16(),
      w = u16(),
      x = u16(),
      y = u16(),
      z = u16();
    var sc = new SolidColor();
    if (space === 0) return [w / 257, x / 257, y / 257];
    if (space === 1) {
      sc.hsb.hue = (w / 65535) * 360;
      sc.hsb.saturation = (x / 65535) * 100;
      sc.hsb.brightness = (y / 65535) * 100;
    } else if (space === 2) {
      sc.cmyk.cyan = 100 - (w / 65535) * 100;
      sc.cmyk.magenta = 100 - (x / 65535) * 100;
      sc.cmyk.yellow = 100 - (y / 65535) * 100;
      sc.cmyk.black = 100 - (z / 65535) * 100;
    } else if (space === 7) {
      sc.lab.l = w / 100;
      sc.lab.a = (x > 32767 ? x - 65536 : x) / 100;
      sc.lab.b = (y > 32767 ? y - 65536 : y) / 100;
    } else if (space === 8) {
      sc.gray.gray = w / 100;
    } else return null;
    return [sc.rgb.red, sc.rgb.green, sc.rgb.blue];
  }
  var out = [];
  if (s.length < 4) return out;
  var version = u16(),
    count = u16(),
    i;
  if (version === 1) {
    // skip the unnamed version-1 block; the version-2 block that follows carries names
    pos += count * 10;
    if (pos + 4 > s.length) return out;
    version = u16();
    count = u16();
  }
  if (version !== 2) return out;
  for (i = 0; i < count && pos < s.length; i++) {
    var rgb = color();
    var len = u32();
    var name = "";
    for (var k = 0; k < len; k++) {
      var ch = u16();
      if (ch) name += String.fromCharCode(ch);
    }
    if (rgb) out.push({ name: name, rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])] });
  }
  return out;
}

// ---- layer lists ------------------------------------------------------------

// Selected layer ids, minus those whose ancestor group is also selected, bottom-to-top.
function topLevelSelection(ids) {
  var items = [];
  for (var i = 0; i < ids.length; i++) {
    var d = psGetLayer(ids[i]);
    var parent = d.hasKey(sID("parentLayerID")) ? d.getInteger(sID("parentLayerID")) : -1;
    var skip = false;
    while (parent > 0) {
      if (P.selected[parent]) {
        skip = true;
        break;
      }
      var pd = psGetLayer(parent);
      parent = pd.hasKey(sID("parentLayerID")) ? pd.getInteger(sID("parentLayerID")) : -1;
    }
    if (!skip) items.push({ id: ids[i], index: d.getInteger(sID("itemIndex")) });
  }
  items.sort(function (a, b) {
    return a.index - b.index;
  });
  var out = [];
  for (var k = 0; k < items.length; k++) out.push(items[k].id);
  return out;
}

function isClipped(d) {
  return psBool(d, "group", false);
}

function parentOf(d) {
  return d.hasKey(sID("parentLayerID")) ? d.getInteger(sID("parentLayerID")) : -1;
}

// Reads a bottom-to-top list of sibling layers. Layers clipped to the one below ("Create Clipping Mask") are
// read together with their base (readClipStack).
function readList(ids, fromSelection) {
  var out = [];
  var i = 0;
  while (i < ids.length) {
    var d = psGetLayer(ids[i]);
    var clipped = [];
    if (!isClipped(d)) {
      var prev = d;
      for (var j = i + 1; j < ids.length; j++) {
        var dj = psGetLayer(ids[j]);
        if (!isClipped(dj) || parentOf(dj) !== parentOf(prev) || dj.getInteger(sID("itemIndex")) !== prev.getInteger(sID("itemIndex")) + 1) break;
        clipped.push(ids[j]);
        prev = dj;
      }
    } else if (fromSelection) creativelinkWarn('"' + d.getString(cID("Nm  ")) + '" is clipped to a layer that is not selected; sent unclipped');
    var n = clipped.length ? readClipStack(ids[i], d, clipped) : readLayer(ids[i], d);
    if (n) out.push(n);
    i += 1 + clipped.length;
  }
  return out;
}

// Clipping mask. For targets that build mattes: a group whose `matte` is the base (alpha, drawn too) and whose
// children are the clipped layers. Otherwise a shape base becomes a group masked by the base's path (base
// included as the bottom child), and any other base renders the whole stack into one image. The base's opacity
// and blend apply to the stack.
function readClipStack(baseId, d, clippedIds) {
  if (!psBool(d, "visible", true)) return null;
  var base = baseProps(d);
  var bn = P.rasterAll ? null : readLayer(baseId, d);
  if (bn && P.mattes) {
    var clipped = readList(clippedIds, false);
    if (!clipped.length) return bn;
    bn.opacity = 1;
    if (bn.blendMode !== "passThrough") bn.blendMode = "normal";
    var bm = base.blendMode === "passThrough" ? "normal" : base.blendMode;
    // clipped layers blend within the clipping group (Photoshop's default), i.e. an isolated group
    return { kind: "group", name: base.name, opacity: base.opacity, blendMode: bm, matte: { node: bn, type: "alpha", inverted: false, visible: true }, children: clipped };
  }
  if (bn && bn.kind === "shape" && !bn.effects) {
    var kids = [bn];
    var rest = readList(clippedIds, false);
    for (var i = 0; i < rest.length; i++) kids.push(rest[i]);
    var mask = LJSON.parse(LJSON.stringify(bn.subpaths));
    bn.opacity = 1;
    bn.blendMode = "normal";
    // clipped layers blend within the clipping group (Photoshop's default), i.e. an isolated group
    return { kind: "group", name: base.name, opacity: base.opacity, blendMode: base.blendMode, mask: mask, children: kids };
  }
  if (!P.rasterAll) creativelinkWarn('"' + base.name + '": clipping mask with a ' + (bn ? bn.kind : "pixel") + " base, sent as one image");
  return rasterLayers([baseId].concat(clippedIds), base, false);
}

// DOM layer object for an id (needed to walk group children).
function domLayer(id) {
  if (!P.byId) {
    P.byId = {};
    (function walk(layers) {
      for (var i = 0; i < layers.length; i++) {
        var l = layers[i];
        P.byId[l.id] = l;
        if (l.typename === "LayerSet") walk(l.layers);
      }
    })(P.doc.layers);
  }
  return P.byId[id];
}

function baseProps(d) {
  return {
    name: d.getString(cID("Nm  ")),
    opacity: d.getInteger(cID("Opct")) / 255,
    blendMode: psBlendName(typeIDToStringID(d.getEnumerationValue(cID("Md  ")))),
  };
}

function withBase(node, base) {
  node.name = base.name;
  node.opacity = base.opacity;
  node.blendMode = base.blendMode;
  return node;
}

function readLayer(id, d) {
  d = d || psGetLayer(id);
  if (!psBool(d, "visible", true)) return null;
  var kind = d.getInteger(sID("layerKind"));
  var base = baseProps(d);
  if (kind === 13) return null; // group end marker
  if (kind === 2) return readAdjustment(id, base, d);
  if (kind !== 7 && base.blendMode === "passThrough") base.blendMode = "normal";
  if (P.rasterAll && kind !== 7) return rasterLayers([id], base, false);
  var fx = readEffects(d, kind);
  if (!fx.ok) {
    creativelinkWarn('"' + base.name + '" has layer effects ' + (P.styles ? "CreativeLink can't send (" + fx.bad.join(", ") + ")" : "other than shadows") + ", sent as an image");
    return rasterLayers([id], base, false);
  }
  var pixelMask = psBool(d, "hasUserMask", false) && psBool(d, "userMaskEnabled", true);
  var vectorMask = psBool(d, "hasVectorMask", false) && psBool(d, "vectorMaskEnabled", true);
  var contentLayer = kind === 4 || kind === 9 || kind === 10 || kind === 11;
  var wrap = null; // the layer's masks, sent as a group mask / matte around the live layer
  if (pixelMask || (vectorMask && !contentLayer && kind !== 7)) {
    wrap = maskWrap(id, kind, pixelMask, vectorMask, base);
    if (!wrap) {
      creativelinkWarn('"' + base.name + '" has a ' + (pixelMask ? "pixel" : "vector") + " mask, sent as an image");
      return rasterLayers([id], base, false);
    }
  }
  var node = null;
  try {
    if (kind === 7) node = readGroup(id, base, d);
    else if (vectorMask && (kind === 4 || kind === 9 || kind === 11)) node = readShape(id, base, d, fx);
    else if (kind === 3) node = readText(id, base, d, fx);
    else if (kind === 9 || kind === 11) node = readFillLayer(id, base, d, fx);
  } catch (e) {
    creativelinkWarn('"' + base.name + '" read as image (' + e + ")");
    node = null;
  }
  if (kind === 7) {
    if (node && fx.effects.length) node.effects = fx.effects;
    return node && wrap ? applyWrap(node, wrap) : node;
  }
  if (!node) node = rasterLayers([id], base, fx.effects.length > 0, wrap ? { noMasks: true } : null);
  if (node && fx.effects.length && !node._baked) node.effects = fx.effects;
  if (node) delete node._baked;
  return node && wrap ? applyWrap(node, wrap) : node;
}

// ---- masks on text, smart objects and groups ---------------------------

// Masks that can travel around the live layer: a vector mask as the group `mask` (every target), a pixel mask as a
// luma `matte` (targets that build mattes). Returns { mask?, matte? } or null (the caller bakes the layer).
function maskWrap(id, kind, pixelMask, vectorMask, base) {
  if (kind !== 3 && kind !== 5 && kind !== 7) return null; // pixel layers etc.: masks baked into the image
  if (pixelMask && !P.mattes) return null;
  var w = {};
  if (vectorMask && kind !== 7) {
    var m = readVectorMask(id);
    if (m.length) w.mask = m;
  }
  if (pixelMask) {
    var img = maskImage(id, base, false);
    if (!img) return null;
    if (img !== "white") w.matte = { node: img, type: "luma", inverted: false, visible: false };
  }
  return w;
}

function applyWrap(node, wrap) {
  if (!wrap.mask && !wrap.matte) return node;
  if (node.kind === "group" && !node.matte && !(wrap.mask && node.mask)) {
    if (wrap.mask) node.mask = wrap.mask;
    if (wrap.matte) node.matte = wrap.matte;
    return node;
  }
  var g = { kind: "group", name: node.name, opacity: node.opacity, blendMode: node.blendMode === "passThrough" ? "normal" : node.blendMode, children: [node] };
  node.opacity = 1;
  if (node.blendMode !== "passThrough") node.blendMode = "normal";
  if (wrap.mask) g.mask = wrap.mask;
  if (wrap.matte) g.matte = wrap.matte;
  return g;
}

// The layer's pixel mask as an opaque grey PNG `image` over the layer's unmasked content (whole canvas with
// fullCanvas). Returns "white" when the mask hides nothing, or null when it can't be rendered.
function maskImage(id, base, fullCanvas) {
  var src = P.doc;
  var file = new File(P.tmpDir + "/ps-" + ++P.imageCount + "-mask.png");
  var tmp = scratchDoc("creativelink-mask");
  var result = null;
  try {
    app.activeDocument = src;
    psSelectLayer(id);
    var dup = src.activeLayer.duplicate(tmp, ElementPlacement.PLACEATBEGINNING);
    var shift = dupShift(src, id, tmp, dup);
    app.activeDocument = tmp;
    tmp.activeLayer = dup;
    setMasksEnabled(false);
    var l = 0,
      t = 0,
      r = tmp.width.as("px"),
      btm = tmp.height.as("px");
    if (!fullCanvas) {
      var b = dup.bounds;
      l = Math.max(0, b[0].as("px"));
      t = Math.max(0, b[1].as("px"));
      r = Math.min(r, b[2].as("px"));
      btm = Math.min(btm, b[3].as("px"));
    }
    if (r - l < 1 || btm - t < 1) return null;
    // black layer, then white through a selection made from the mask: the layer's grey values are the mask's
    var layer = tmp.artLayers.add();
    var black = new SolidColor(),
      white = new SolidColor();
    black.rgb.red = black.rgb.green = black.rgb.blue = 0;
    white.rgb.red = white.rgb.green = white.rgb.blue = 255;
    tmp.selection.selectAll();
    tmp.selection.fill(black);
    tmp.activeLayer = dup;
    var sd = new ActionDescriptor();
    var sr = new ActionReference();
    sr.putProperty(cID("Chnl"), sID("selection"));
    sd.putReference(cID("null"), sr);
    var mr = new ActionReference();
    mr.putEnumerated(cID("Chnl"), cID("Chnl"), cID("Msk "));
    sd.putReference(cID("T   "), mr);
    executeAction(cID("setd"), sd, DialogModes.NO);
    var any = true;
    try {
      tmp.selection.bounds; // throws when the mask is all black (nothing selected)
    } catch (e0) {
      any = false;
    }
    tmp.activeLayer = layer;
    if (any) tmp.selection.fill(white); // without a selection fill() would paint the whole layer
    tmp.selection.deselect();
    dup.remove();
    tmp.crop([new UnitValue(l, "px"), new UnitValue(t, "px"), new UnitValue(r, "px"), new UnitValue(btm, "px")]);
    var hist = tmp.histogram;
    var w = Math.round(r - l),
      h = Math.round(btm - t);
    if (hist[255] >= w * h) return "white";
    savePng(tmp, file, 1);
    result = { kind: "image", name: base.name + " mask", opacity: 1, blendMode: "normal", file: file.fsName, x: pt(l + shift[0]), y: pt(t + shift[1]), width: pt(r - l), height: pt(btm - t), rotation: 0, key: layerKey(id) + ":mask" };
  } catch (e) {
    creativelinkWarn('"' + base.name + '": could not read the layer mask (' + e + ")");
    result = null;
  } finally {
    tmp.close(SaveOptions.DONOTSAVECHANGES);
    app.activeDocument = src;
  }
  return result;
}

// ---- adjustment layers (SCHEMA "adjustment") ----------------------------------------------------

var ADJUSTMENT_TYPES = {
  brightnessEvent: "brightnessContrast",
  hueSaturation: "hueSaturation",
  levels: "levels",
  exposure: "exposure",
  vibrance: "vibrance",
  colorBalance: "colorBalance",
  photoFilter: "photoFilter",
  channelMixer: "channelMixer",
  invert: "invert",
  posterization: "posterize",
  thresholdClassEvent: "threshold",
  selectiveColor: "selectiveColor",
};

function readAdjustment(id, base, d) {
  if (!P.adjustments) {
    creativelinkWarn('Skipped adjustment layer "' + base.name + '"');
    return null;
  }
  var cls = "",
    a = null;
  try {
    var list = d.getList(sID("adjustment"));
    a = list.getObjectValue(0);
    cls = typeIDToStringID(list.getObjectType(0));
  } catch (e) {}
  var type = ADJUSTMENT_TYPES[cls];
  if (!type || !a) {
    creativelinkWarn('Skipped adjustment layer "' + base.name + '" (' + (cls || "unknown type") + " has no CreativeLink equivalent)");
    return null;
  }
  var node = { kind: "adjustment", name: base.name, opacity: base.opacity, blendMode: base.blendMode === "passThrough" ? "normal" : base.blendMode, adjustment: readAdjustmentValues(type, a, base.name) };
  if (psBool(d, "hasVectorMask", false) && psBool(d, "vectorMaskEnabled", true)) {
    var m = readVectorMask(id);
    if (m.length) node.mask = m;
  }
  // new adjustment layers come with an empty (white) pixel mask; only a painted one is worth a warning
  if (psBool(d, "hasUserMask", false) && psBool(d, "userMaskEnabled", true) && maskImage(id, base, true) !== "white")
    creativelinkWarn('"' + base.name + '": the pixel mask of an adjustment layer is not sent (only vector masks are)');
  return node;
}

function adjNum(desc, key, dflt) {
  var k = sID(key);
  if (!desc.hasKey(k)) return dflt;
  var t = desc.getType(k);
  if (t === DescValueType.INTEGERTYPE) return desc.getInteger(k);
  if (t === DescValueType.DOUBLETYPE) return desc.getDouble(k);
  if (t === DescValueType.UNITDOUBLE) return desc.getUnitDoubleValue(k);
  return dflt;
}

function adjList(desc, key, n) {
  var out = [];
  var k = sID(key);
  var l = desc.hasKey(k) ? desc.getList(k) : null;
  for (var i = 0; i < n; i++) {
    var v = 0;
    if (l && i < l.count) {
      var t = l.getType(i);
      if (t === DescValueType.INTEGERTYPE) v = l.getInteger(i);
      else if (t === DescValueType.DOUBLETYPE) v = l.getDouble(i);
      else if (t === DescValueType.UNITDOUBLE) v = l.getUnitDoubleValue(i);
    }
    out.push(v);
  }
  return out;
}

function readAdjustmentValues(type, a, name) {
  var out = { type: type },
    i,
    e;
  if (type === "brightnessContrast") {
    out.brightness = adjNum(a, "brightness", 0);
    out.contrast = adjNum(a, "center", 0); // contrast is stored under "center"
    out.legacy = psBool(a, "useLegacy", false);
    var light = ["brightnessExposure", "brightnessWhites", "brightnessBlacks", "brightnessHighlights", "brightnessShadows"];
    for (i = 0; i < light.length; i++)
      if (adjNum(a, light[i], 0) !== 0) {
        creativelinkWarn('"' + name + '": the Light adjustment\'s exposure, whites, blacks, highlights and shadows are not sent');
        break;
      }
  } else if (type === "hueSaturation") {
    out.hue = 0;
    out.saturation = 0;
    out.lightness = 0;
    out.colorize = psBool(a, "colorize", false);
    if (a.hasKey(sID("adjustment"))) {
      var hl = a.getList(sID("adjustment"));
      for (i = 0; i < hl.count; i++) {
        e = hl.getObjectValue(i);
        if (e.hasKey(sID("localRange"))) continue; // per-colour ranges; the master entry has none
        out.hue = adjNum(e, "hue", 0);
        out.saturation = adjNum(e, "saturation", 0);
        out.lightness = adjNum(e, "lightness", 0);
        break;
      }
    }
  } else if (type === "levels") {
    var dflt = { inputBlack: 0, inputWhite: 255, gamma: 1, outputBlack: 0, outputWhite: 255 };
    for (var k in dflt) out[k] = dflt[k];
    if (a.hasKey(sID("adjustment"))) {
      var ll = a.getList(sID("adjustment"));
      var names = { composite: null, red: "red", grain: "green", green: "green", blue: "blue" };
      for (i = 0; i < ll.count; i++) {
        e = ll.getObjectValue(i);
        var ch = "composite";
        try {
          ch = typeIDToStringID(e.getReference(sID("channel")).getEnumeratedValue());
        } catch (e1) {}
        if (!(ch in names)) continue;
        var input = adjList(e, "input", 2),
          output = adjList(e, "output", 2);
        var v = {
          inputBlack: e.hasKey(sID("input")) ? input[0] : 0,
          inputWhite: e.hasKey(sID("input")) ? input[1] : 255,
          gamma: adjNum(e, "gamma", 1),
          outputBlack: e.hasKey(sID("output")) ? output[0] : 0,
          outputWhite: e.hasKey(sID("output")) ? output[1] : 255,
        };
        if (names[ch]) out[names[ch]] = v;
        else for (var kk in v) out[kk] = v[kk];
      }
    }
  } else if (type === "exposure") {
    out.exposure = adjNum(a, "exposure", 0);
    out.offset = adjNum(a, "offset", 0);
    out.gamma = adjNum(a, "gammaCorrection", 1);
  } else if (type === "vibrance") {
    out.vibrance = adjNum(a, "vibrance", 0);
    out.saturation = adjNum(a, "saturation", 0);
  } else if (type === "colorBalance") {
    out.shadows = adjList(a, "shadowLevels", 3);
    out.midtones = adjList(a, "midtoneLevels", 3);
    out.highlights = adjList(a, "highlightLevels", 3);
    out.preserveLuminosity = psBool(a, "preserveLuminosity", true);
  } else if (type === "photoFilter") {
    out.rgb = a.hasKey(cID("Clr ")) ? roundRgb(readColor(a, cID("Clr "))) : [236, 138, 0];
    out.density = adjNum(a, "density", 25);
    out.preserveLuminosity = psBool(a, "preserveLuminosity", true);
  } else if (type === "channelMixer") {
    out.monochrome = psBool(a, "monochromatic", false);
    var unit = { red: [100, 0, 0, 0], grain: [0, 100, 0, 0], blue: [0, 0, 100, 0] };
    var keys = { red: "red", grain: "green", blue: "blue" };
    for (var c in keys) {
      var srcKey = out.monochrome && a.hasKey(sID("gray")) ? "gray" : c;
      var row = unit[c];
      if (a.hasKey(sID(srcKey))) {
        var mx = a.getObjectValue(sID(srcKey));
        row = [adjNum(mx, "red", 0), adjNum(mx, "grain", 0), adjNum(mx, "blue", 0), adjNum(mx, "constant", 0)];
      }
      out[keys[c]] = row;
    }
  } else if (type === "posterize") out.levels = adjNum(a, "levels", 4);
  else if (type === "threshold") out.level = adjNum(a, "level", 128);
  else if (type === "selectiveColor") {
    out.method = enumValue(a, "method", "relative") === "absolute" ? "absolute" : "relative";
    var ranges = { radius: "reds", reds: "reds", yellows: "yellows", greens: "greens", cyans: "cyans", blues: "blues", magentas: "magentas", whites: "whites", neutrals: "neutrals", blacks: "blacks" };
    for (var rk in ranges) if (rk !== "radius") out[ranges[rk]] = [0, 0, 0, 0];
    if (a.hasKey(sID("colorCorrection"))) {
      var cl = a.getList(sID("colorCorrection"));
      for (i = 0; i < cl.count; i++) {
        e = cl.getObjectValue(i);
        var col = ranges[enumValue(e, "colors", "")];
        if (col) out[col] = [adjNum(e, "cyan", 0), adjNum(e, "magenta", 0), adjNum(e, "yellowColor", 0), adjNum(e, "black", 0)];
      }
    }
  }
  return out;
}

function roundRgb(c) {
  return [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])];
}

// ---- layer styles -----------------------------------------------------------

function globalLight(key, dflt) {
  try {
    var r = new ActionReference();
    r.putEnumerated(cID("Dcmn"), cID("Ordn"), cID("Trgt"));
    var d = executeActionGet(r);
    if (d.hasKey(sID(key))) return d.getUnitDoubleValue(sID(key));
  } catch (e) {}
  return dflt;
}

// Visible, enabled layer styles as SCHEMA effects. Drop and inner shadows go to every target; the other styles
// only to targets that build them (P.styles), otherwise ok = false (the layer is rasterized). On text, a solid
// stroke and a linear/radial gradient overlay become the runs' `stroke` and the text `fills` (textStroke,
// textFill) for every target. fillOpacity: the layer's Fill opacity when below 100 %.
function readEffects(d, kind) {
  var res = { ok: true, effects: [], bad: [] };
  var fo = d.hasKey(sID("fillOpacity")) ? d.getInteger(sID("fillOpacity")) / 255 : 1;
  if (fo < 0.999) res.fillOpacity = fo;
  if (!d.hasKey(sID("layerEffects")) || !psBool(d, "layerFXVisible", true)) return res;
  var fx = d.getObjectValue(sID("layerEffects"));
  var scale = fx.hasKey(cID("Scl ")) ? fx.getUnitDoubleValue(cID("Scl ")) / 100 : 1;
  var multi = {},
    k,
    key;
  for (k = 0; k < fx.count; k++) {
    key = typeIDToStringID(fx.getKey(k));
    if (/Multi$/.test(key)) multi[key.replace(/Multi$/, "")] = true;
  }
  for (k = 0; k < fx.count; k++) {
    var tid = fx.getKey(k);
    key = typeIDToStringID(tid);
    var t = fx.getType(tid);
    var list = [],
      name = key;
    if (t === DescValueType.LISTTYPE) {
      name = key.replace(/Multi$/, "");
      var l = fx.getList(tid);
      for (var i = 0; i < l.count; i++) if (l.getType(i) === DescValueType.OBJECTTYPE) list.push(l.getObjectValue(i));
    } else if (t === DescValueType.OBJECTTYPE) {
      if (multi[key]) continue;
      list.push(fx.getObjectValue(tid));
    } else continue;
    for (var j = 0; j < list.length; j++) {
      var e = list[j],
        s = null;
      if (!psBool(e, "enabled", true) || !psBool(e, "present", true)) continue;
      if (name === "dropShadow" || name === "innerShadow") {
        res.effects.push(readShadow(e, name, scale));
        continue;
      }
      if (kind === 3 && name === "frameFX" && !res.textStroke && (s = textStroke(e, scale))) {
        res.textStroke = s;
        continue;
      }
      if (kind === 3 && name === "gradientFill" && !res.textFill && (s = textGradient(e, d))) {
        res.textFill = s;
        continue;
      }
      s = P.styles ? readStyle(name, e, scale, d) : null;
      if (s) res.effects.push(s);
      else {
        res.ok = false;
        res.bad.push(name);
      }
    }
  }
  return res;
}

// Photoshop stores angle + distance (light angle: 120 = light from the upper left, shadow down-right) and a
// spread/choke in percent of the size.
function readShadow(e, type, scale) {
  var angle = 120;
  if (psBool(e, "useGlobalAngle", false)) angle = P.globalAngle;
  else if (e.hasKey(sID("localLightingAngle"))) angle = e.getUnitDoubleValue(sID("localLightingAngle"));
  var dist = (e.hasKey(sID("distance")) ? psUnitToPx(e, sID("distance"), P.res) : 0) * (scale || 1);
  var blur = (e.hasKey(sID("blur")) ? psUnitToPx(e, sID("blur"), P.res) : 0) * (scale || 1);
  var choke = e.hasKey(sID("chokeMatte")) ? e.getUnitDoubleValue(sID("chokeMatte")) : 0;
  var a = (angle * Math.PI) / 180;
  var out = {
    type: type,
    rgb: e.hasKey(cID("Clr ")) ? readColor(e, cID("Clr ")) : [0, 0, 0],
    opacity: e.hasKey(cID("Opct")) ? e.getUnitDoubleValue(cID("Opct")) / 100 : 0.75,
    blendMode: e.hasKey(cID("Md  ")) ? psBlendName(typeIDToStringID(e.getEnumerationValue(cID("Md  ")))) : "multiply",
    x: pt(-dist * Math.cos(a)),
    y: pt(dist * Math.sin(a)),
    blur: pt(blur),
    spread: pt((blur * choke) / 100),
  };
  var noise = fxPct(e, "noise", 0);
  if (noise) out.noise = noise;
  return out;
}

function fxColor(e, key) {
  var k = key ? sID(key) : cID("Clr ");
  return e.hasKey(k) ? roundRgb(readColor(e, k)) : [0, 0, 0];
}
function fxOpacity(e, key, dflt) {
  var k = key ? sID(key) : cID("Opct");
  return e.hasKey(k) ? e.getUnitDoubleValue(k) / 100 : dflt;
}
function fxBlend(e, key, dflt) {
  var k = key ? sID(key) : cID("Md  ");
  return e.hasKey(k) ? psBlendName(typeIDToStringID(e.getEnumerationValue(k))) : dflt;
}
function fxSize(e, key, scale) {
  return e.hasKey(sID(key)) ? pt(psUnitToPx(e, sID(key), P.res) * scale) : 0;
}
function fxPct(e, key, dflt) {
  return e.hasKey(sID(key)) ? e.getUnitDoubleValue(sID(key)) : dflt;
}
function fxAngle(e, keyLocal, global, dflt) {
  if (global !== undefined && psBool(e, "useGlobalAngle", false)) return global;
  return e.hasKey(sID(keyLocal)) ? e.getUnitDoubleValue(sID(keyLocal)) : dflt;
}

// Layer bounds without effects, in model units.
function layerBoundsPt(d) {
  var b = d.getObjectValue(sID(d.hasKey(sID("boundsNoEffects")) ? "boundsNoEffects" : "bounds"));
  return [pt(b.getUnitDoubleValue(sID("left"))), pt(b.getUnitDoubleValue(sID("top"))), pt(b.getUnitDoubleValue(sID("right"))), pt(b.getUnitDoubleValue(sID("bottom")))];
}

// The box a style gradient spans: the layer's bounds ("Align with Layer"), else the canvas.
function styleGradientBox(e, d) {
  if (psBool(e, "align", true)) return layerBoundsPt(d);
  return [0, 0, pt(P.doc.width.as("px")), pt(P.doc.height.as("px"))];
}

// Run stroke from a solid Stroke style on a text layer (SCHEMA text `stroke`): an outside stroke of size s is a
// stroke of width 2s under the fill, a centred one of width s over it. Inside and non-normal strokes stay styles.
function textStroke(e, scale) {
  if (enumValue(e, "paintType", "solidColor") !== "solidColor" || fxBlend(e, null, "normal") !== "normal") return null;
  var pos = enumValue(e, "style", "outsetFrame");
  var size = fxSize(e, "size", scale);
  if (pos === "outsetFrame") return { rgb: fxColor(e), opacity: fxOpacity(e, null, 1), width: 2 * size, overFill: false };
  if (pos === "centeredFrame") return { rgb: fxColor(e), opacity: fxOpacity(e, null, 1), width: size, overFill: true };
  return null;
}

// Text `fills` from a linear or radial Gradient Overlay on a text layer.
function textGradient(e, d) {
  var style = enumValue(e, "type", "linear");
  if (style !== "linear" && style !== "radial") return null;
  var paint = readGradient(e, styleGradientBox(e, d));
  if (paint === "unsupported") return null;
  paint.opacity = fxOpacity(e, null, 1);
  paint.blendMode = fxBlend(e, null, "normal");
  return paint;
}

var BEVEL_STYLES = { outerBevel: "outerBevel", innerBevel: "innerBevel", emboss: "emboss", pillowEmboss: "pillowEmboss", strokeEmboss: "strokeEmboss" };
var BEVEL_TECHNIQUES = { softMatte: "smooth", preciseMatte: "chiselHard", slopeLimitMatte: "chiselSoft" };
var FRAME_POSITIONS = { outsetFrame: "outside", insetFrame: "inside", centeredFrame: "center" };

// One SCHEMA layer-style effect, or null for styles CreativeLink can't describe (pattern overlay, pattern strokes).
function readStyle(name, e, scale, d) {
  if (name === "outerGlow" || name === "innerGlow") {
    var g = {
      type: name,
      rgb: fxColor(e),
      opacity: fxOpacity(e, null, 0.75),
      blendMode: fxBlend(e, null, "screen"),
      size: fxSize(e, "blur", scale),
      range: fxPct(e, "inputRange", 50),
      noise: fxPct(e, "noise", 0),
      jitter: fxPct(e, "shadingNoise", 0),
      technique: enumValue(e, "glowTechnique", "softMatte") === "preciseMatte" ? "precise" : "softer",
    };
    if (name === "outerGlow") g.spread = fxPct(e, "chokeMatte", 0);
    else {
      g.choke = fxPct(e, "chokeMatte", 0);
      g.source = enumValue(e, "innerGlowSource", "edgeGlow") === "centerGlow" ? "center" : "edge";
    }
    if (e.hasKey(sID("gradient")) && !e.hasKey(cID("Clr "))) {
      var gp = readGradient(e, styleGradientBox(e, d), true);
      if (gp !== "unsupported") {
        g.gradient = gp;
        g.rgb = gp.stops[0].rgb;
      }
    }
    return g;
  }
  if (name === "bevelEmboss") {
    return {
      type: "bevel",
      style: BEVEL_STYLES[enumValue(e, "bevelStyle", "innerBevel")] || "innerBevel",
      technique: BEVEL_TECHNIQUES[enumValue(e, "bevelTechnique", "softMatte")] || "smooth",
      depth: fxPct(e, "strengthRatio", 100),
      direction: enumValue(e, "bevelDirection", "stampIn") === "stampOut" ? "down" : "up",
      size: fxSize(e, "blur", scale),
      soften: fxSize(e, "softness", scale),
      angle: fxAngle(e, "localLightingAngle", P.globalAngle, 120),
      altitude: psBool(e, "useGlobalAngle", false) ? P.globalAltitude : fxPct(e, "localLightingAltitude", 30),
      highlight: { rgb: fxColor(e, "highlightColor"), opacity: fxOpacity(e, "highlightOpacity", 0.75), blendMode: fxBlend(e, "highlightMode", "screen") },
      shadow: { rgb: fxColor(e, "shadowColor"), opacity: fxOpacity(e, "shadowOpacity", 0.75), blendMode: fxBlend(e, "shadowMode", "multiply") },
    };
  }
  if (name === "frameFX") {
    var st = {
      type: "stroke",
      rgb: fxColor(e),
      opacity: fxOpacity(e, null, 1),
      blendMode: fxBlend(e, null, "normal"),
      size: fxSize(e, "size", scale),
      position: FRAME_POSITIONS[enumValue(e, "style", "outsetFrame")] || "outside",
    };
    var pt0 = enumValue(e, "paintType", "solidColor");
    if (pt0 === "gradientFill") {
      var sp = readGradient(e, styleGradientBox(e, d), true);
      if (sp === "unsupported") return null;
      st.paint = sp;
      st.rgb = sp.stops[0].rgb;
    } else if (pt0 !== "solidColor") return null; // pattern
    return st;
  }
  if (name === "chromeFX") {
    return {
      type: "satin",
      rgb: fxColor(e),
      opacity: fxOpacity(e, null, 0.5),
      blendMode: fxBlend(e, null, "multiply"),
      angle: fxAngle(e, "localLightingAngle", undefined, 19),
      distance: fxSize(e, "distance", scale),
      size: fxSize(e, "blur", scale),
      invert: psBool(e, "invert", true),
    };
  }
  if (name === "solidFill") return { type: "colorOverlay", rgb: fxColor(e), opacity: fxOpacity(e, null, 1), blendMode: fxBlend(e, null, "normal") };
  if (name === "gradientFill") {
    var paint = readGradient(e, styleGradientBox(e, d), true);
    if (paint === "unsupported") return null;
    var off = [0, 0];
    if (e.hasKey(cID("Ofst"))) {
      var o = e.getObjectValue(cID("Ofst"));
      off = [o.getUnitDoubleValue(cID("Hrzn")), o.getUnitDoubleValue(cID("Vrtc"))];
    }
    return {
      type: "gradientOverlay",
      paint: paint,
      opacity: fxOpacity(e, null, 1),
      blendMode: fxBlend(e, null, "normal"),
      style: enumValue(e, "type", "linear"),
      angle: e.hasKey(cID("Angl")) ? e.getUnitDoubleValue(cID("Angl")) : 0,
      reverse: psBool(e, "reverse", false),
      align: psBool(e, "align", true),
      scale: e.hasKey(cID("Scl ")) ? e.getUnitDoubleValue(cID("Scl ")) : 100,
      offset: off,
    };
  }
  return null; // patternFill and anything newer
}

// ---- groups -----------------------------------------------------------------

function readGroup(id, base, d) {
  var g = domLayer(id);
  if (!g) return null;
  var ids = [];
  for (var i = g.layers.length - 1; i >= 0; i--) ids.push(g.layers[i].id);
  var node = { kind: "group", name: base.name, opacity: base.opacity, blendMode: base.blendMode, children: readList(ids, false) };
  if (psBool(d, "hasVectorMask", false) && psBool(d, "vectorMaskEnabled", true)) {
    var m = readVectorMask(id);
    if (m && m.length) node.mask = m;
  }
  if (!node.children.length) return null;
  if (!node.mask) {
    var merged = creativelinkMergeStack(node); // "<name>_fill N" stacks built by CreativeLink
    if (merged) return merged;
  }
  if (base.name.charAt(0) === "_") return compNode(node, d);
  return node;
}

// a group named "_..." is a comp. The box is its rectangular vector mask, or its bounds.
function compNode(node, d) {
  var box = null;
  if (node.mask) {
    box = creativelinkAxisRect(node.mask);
    if (!box) return node;
  } else {
    var b = d.getObjectValue(sID(d.hasKey(sID("boundsNoEffects")) ? "boundsNoEffects" : "bounds"));
    var l = b.getUnitDoubleValue(sID("left")),
      t = b.getUnitDoubleValue(sID("top"));
    box = { x: pt(l), y: pt(t), width: pt(b.getUnitDoubleValue(sID("right")) - l), height: pt(b.getUnitDoubleValue(sID("bottom")) - t) };
  }
  for (var i = 0; i < node.children.length; i++) creativelinkTranslateNode(node.children[i], -box.x, -box.y);
  return creativelinkCompBackground({
    kind: "comp",
    name: node.name,
    opacity: node.opacity,
    blendMode: node.blendMode === "passThrough" ? "normal" : node.blendMode,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    background: null,
    children: node.children,
  });
}

// ---- shapes -----------------------------------------------------------------

function readVectorMask(id) {
  var r = new ActionReference();
  r.putEnumerated(cID("Path"), cID("Path"), sID("vectorMask"));
  r.putIdentifier(cID("Lyr "), id);
  var d = executeActionGet(r);
  var comps = d.getObjectValue(sID("pathContents")).getList(sID("pathComponents"));
  var out = [];
  for (var c = 0; c < comps.count; c++) {
    var comp = comps.getObjectValue(c);
    var op = typeIDToStringID(comp.getEnumerationValue(sID("shapeOperation")));
    var subs = comp.getList(sID("subpathListKey"));
    for (var s = 0; s < subs.count; s++) {
      var sub = subs.getObjectValue(s);
      var closed = sub.hasKey(sID("closedSubpath")) ? sub.getBoolean(sID("closedSubpath")) : false;
      var pts = sub.getList(sID("points"));
      var points = [];
      for (var i = 0; i < pts.count; i++) {
        var p = pts.getObjectValue(i);
        var a = readPoint(p.getObjectValue(sID("anchor")));
        var bw = p.hasKey(sID("backward")) ? readPoint(p.getObjectValue(sID("backward"))) : a;
        var fw = p.hasKey(sID("forward")) ? readPoint(p.getObjectValue(sID("forward"))) : a;
        points.push([a[0], a[1], bw[0], bw[1], fw[0], fw[1]]);
      }
      // every subpath of a component combines with what is below it by the component's operation
      if (points.length) out.push({ closed: closed, op: normOp(op), points: points });
    }
  }
  return out;
}

function normOp(op) {
  if (op === "subtract") return "subtract";
  // 'Intr' (intersect) shares its charID with "interfaceIconFrameDimmed", which is what typeIDToStringID returns
  if (op === "intersect" || op === "interfaceIntersect" || op === "interfaceIconFrameDimmed") return "intersect";
  if (op === "xor" || op === "exclude") return "xor";
  return "add";
}

function readPoint(p) {
  return [pt(psUnitToPx(p, sID("horizontal"), P.res)), pt(psUnitToPx(p, sID("vertical"), P.res))];
}

function readShape(id, base, d, fx) {
  var subpaths = readVectorMask(id);
  if (!subpaths.length) return null;
  // intersect: Photoshop and After Effects build it; other targets get the layer's pixels
  if (!P.intersect) for (var i = 0; i < subpaths.length; i++) if (subpaths[i].op === "intersect") return null;
  var node = withBase({ kind: "shape", subpaths: subpaths, fills: [], strokes: [] }, base);
  var bounds = creativelinkPathBounds(subpaths);
  var fillEnabled = true;
  if (d.hasKey(sID("AGMStrokeStyleInfo"))) {
    var ss = d.getObjectValue(sID("AGMStrokeStyleInfo"));
    fillEnabled = psBool(ss, "fillEnabled", true);
    if (psBool(ss, "strokeEnabled", false)) {
      var stroke = readStroke(ss, bounds);
      if (!stroke) return null;
      node.strokes.push(stroke);
    }
  }
  if (fillEnabled) {
    var adj = d.getList(sID("adjustment")).getObjectValue(0);
    var cls = typeIDToStringID(d.getList(sID("adjustment")).getObjectType(0));
    var fill = readFill(cls, adj, bounds);
    if (fill === "unsupported") return null;
    node.fills.push(fill);
  }
  // Fill opacity fades the layer's content: the fill and the shape stroke (not layer styles).
  applyFillOpacity(node, fx, function (fo) {
    for (var f = 0; f < node.fills.length; f++) node.fills[f].opacity *= fo;
    for (var s = 0; s < node.strokes.length; s++) node.strokes[s].paint.opacity *= fo;
  });
  if (subpaths.length === 1) {
    var hint = creativelinkDetectHint(subpaths[0]) || liveShapeHint(d, subpaths);
    if (hint) node.hint = hint;
  }
  return node;
}

// Fill opacity: sent as the node's `fillOpacity` when layer styles travel with it to a target that builds them
// (the styles stay opaque), and for text to those targets (a run's opacity isn't a Photoshop property; text with
// Fill 0 and a stroke is outline text); otherwise folded into the content's paints by `fold`.
function applyFillOpacity(node, fx, fold) {
  if (!fx || fx.fillOpacity === undefined) return;
  if (P.styles && (fx.effects.length || node.kind === "text")) node.fillOpacity = fx.fillOpacity;
  else fold(fx.fillOpacity);
}

// A live rectangle whose corners have different radii (creativelinkDetectHint only finds equal ones): Photoshop keeps
// its box corners and radii (keyOriginType 1/2). Checked against the path's bounds.
function liveShapeHint(d, subpaths) {
  try {
    if (!d.hasKey(sID("keyOriginType"))) return null;
    var list = d.getList(sID("keyOriginType"));
    if (list.count !== 1) return null;
    var k = list.getObjectValue(0);
    var type = k.getInteger(sID("keyOriginType"));
    if ((type !== 1 && type !== 2) || !k.hasKey(sID("keyOriginBoxCorners"))) return null;
    var bc = k.getObjectValue(sID("keyOriginBoxCorners"));
    var corner = function (n) {
      var p = bc.getObjectValue(sID(n));
      return [p.getDouble(sID("horizontal")), p.getDouble(sID("vertical"))];
    };
    var A = corner("rectangleCornerA"),
      B = corner("rectangleCornerB"),
      C = corner("rectangleCornerC"),
      D = corner("rectangleCornerD");
    var w = Math.sqrt((B[0] - A[0]) * (B[0] - A[0]) + (B[1] - A[1]) * (B[1] - A[1])),
      h = Math.sqrt((D[0] - A[0]) * (D[0] - A[0]) + (D[1] - A[1]) * (D[1] - A[1]));
    if (w < 0.5 || h < 0.5) return null;
    var cx = (A[0] + C[0]) / 2,
      cy = (A[1] + C[1]) / 2;
    var radius = [0, 0, 0, 0];
    if (k.hasKey(sID("keyOriginRRectRadii"))) {
      var rr = k.getObjectValue(sID("keyOriginRRectRadii"));
      var names = ["topLeft", "topRight", "bottomRight", "bottomLeft"];
      for (var i = 0; i < 4; i++) if (rr.hasKey(sID(names[i]))) radius[i] = pt(psUnitToPx(rr, sID(names[i]), P.res));
    }
    var rot = (Math.atan2(B[1] - A[1], B[0] - A[0]) * 180) / Math.PI;
    if (Math.abs(rot) < 0.001) rot = 0;
    var b = creativelinkPathBounds(subpaths);
    var tol = Math.max(1, 0.01 * Math.max(pt(w), pt(h)));
    if (Math.abs((b[0] + b[2]) / 2 - pt(cx)) > tol || Math.abs((b[1] + b[3]) / 2 - pt(cy)) > tol) return null;
    if (!rot && (Math.abs(b[2] - b[0] - pt(w)) > tol || Math.abs(b[3] - b[1] - pt(h)) > tol)) return null;
    return { type: "rect", x: pt(cx - w / 2), y: pt(cy - h / 2), width: pt(w), height: pt(h), radius: radius, rotation: rot };
  } catch (e) {
    return null;
  }
}

function readFillLayer(id, base, d, fx) {
  // solid/gradient fill layer without vector mask: covers the artboard (or canvas)
  var x = pt(P.ab.left),
    y = pt(P.ab.top),
    w = pt(P.ab.width),
    h = pt(P.ab.height);
  var adj = d.getList(sID("adjustment")).getObjectValue(0);
  var cls = typeIDToStringID(d.getList(sID("adjustment")).getObjectType(0));
  var fill = readFill(cls, adj, [x, y, x + w, y + h]);
  if (fill === "unsupported") return null;
  var node = withBase({ kind: "shape", subpaths: [creativelinkRectSubpath(x, y, w, h)], fills: [fill], strokes: [] }, base);
  applyFillOpacity(node, fx, function (fo) {
    fill.opacity *= fo;
  });
  return node;
}

function readColor(desc, key) {
  var c = desc.getObjectValue(key);
  var cls = typeIDToStringID(desc.getObjectType(key));
  var sc = new SolidColor();
  if (cls === "RGBColor") return [c.getDouble(cID("Rd  ")), c.getDouble(cID("Grn ")), c.getDouble(cID("Bl  "))];
  if (cls === "HSBColorClass") {
    sc.hsb.hue = c.getUnitDoubleValue(cID("H   "));
    sc.hsb.saturation = c.getDouble(cID("Strt"));
    sc.hsb.brightness = c.getDouble(cID("Brgh"));
  } else if (cls === "CMYKColorClass") {
    sc.cmyk.cyan = c.getDouble(cID("Cyn "));
    sc.cmyk.magenta = c.getDouble(cID("Mgnt"));
    sc.cmyk.yellow = c.getDouble(cID("Ylw "));
    sc.cmyk.black = c.getDouble(cID("Blck"));
  } else if (cls === "grayscale") {
    sc.gray.gray = c.getDouble(cID("Gry "));
  } else if (cls === "labColor") {
    sc.lab.l = c.getDouble(cID("Lmnc"));
    sc.lab.a = c.getDouble(cID("A   "));
    sc.lab.b = c.getDouble(cID("B   "));
  } else if (cls === "book" || cls === "bookColor") {
    return [0, 0, 0];
  }
  return [sc.rgb.red, sc.rgb.green, sc.rgb.blue];
}

function readFill(cls, adj, bounds) {
  if (cls === "solidColorLayer") return { type: "solid", rgb: readColor(adj, cID("Clr ")), opacity: 1, blendMode: "normal" };
  if (cls === "gradientLayer") return readGradient(adj, bounds);
  return "unsupported";
}

// Inverse of the angle/scale/offset mapping in ps-build.jsx.
// anyType: angle, reflected and diamond gradients are read as linear (layer styles; only their stops matter).
function readGradient(adj, b, anyType) {
  var grad = adj.getObjectValue(cID("Grad"));
  if (!grad.hasKey(cID("Clrs"))) return "unsupported"; // noise gradients
  var type = adj.hasKey(cID("Type")) ? typeIDToStringID(adj.getEnumerationValue(cID("Type"))) : "linear";
  var radial = type === "radial" || type === "Rdl ";
  if (!radial && type !== "linear" && type !== "Lnr " && !anyType) return "unsupported"; // angle, reflected, diamond
  var colors = grad.getList(cID("Clrs"));
  var alphas = grad.hasKey(cID("Trns")) ? grad.getList(cID("Trns")) : null;
  var stops = [];
  for (var i = 0; i < colors.count; i++) {
    var cs = colors.getObjectValue(i);
    var rgb = cs.hasKey(cID("Clr ")) ? readColor(cs, cID("Clr ")) : [0, 0, 0];
    var at = cs.getInteger(cID("Lctn")) / 4096;
    stops.push({ at: at, mid: cs.getInteger(cID("Mdpn")) / 100, rgb: rgb, opacity: alphaAt(alphas, at) });
  }
  // Photoshop omits keys that hold default values (angle 0, scale 100%, offset 0)
  var angle = adj.hasKey(cID("Angl")) ? adj.getUnitDoubleValue(cID("Angl")) : 0;
  var scale = adj.hasKey(cID("Scl ")) ? adj.getUnitDoubleValue(cID("Scl ")) / 100 : 1;
  var ox = 0,
    oy = 0;
  if (adj.hasKey(cID("Ofst"))) {
    var o = adj.getObjectValue(cID("Ofst"));
    ox = o.getUnitDoubleValue(cID("Hrzn")) / 100;
    oy = o.getUnitDoubleValue(cID("Vrtc")) / 100;
  }
  var w = Math.max(0.001, b[2] - b[0]),
    h = Math.max(0.001, b[3] - b[1]);
  var theta = (-angle * Math.PI) / 180;
  var c = Math.abs(Math.cos(theta)),
    s = Math.abs(Math.sin(theta));
  var fit = Infinity;
  if (c > 1e-6) fit = w / c;
  if (s > 1e-6) fit = Math.min(fit, h / s);
  var dist = (scale * fit) / (radial ? 2 : 1);
  var center = [(b[0] + b[2]) / 2 + ox * w, (b[1] + b[3]) / 2 + oy * h];
  var ux = Math.cos(theta),
    uy = Math.sin(theta);
  var start, end;
  if (radial) {
    start = center;
    end = [center[0] + ux * dist, center[1] + uy * dist];
  } else {
    start = [center[0] - (ux * dist) / 2, center[1] - (uy * dist) / 2];
    end = [center[0] + (ux * dist) / 2, center[1] + (uy * dist) / 2];
  }
  if (adj.hasKey(cID("Rvrs")) && adj.getBoolean(cID("Rvrs"))) {
    for (var k = 0; k < stops.length; k++) stops[k].at = 1 - stops[k].at;
    stops.reverse();
  }
  return { type: "gradient", gradient: radial ? "radial" : "linear", start: start, end: end, stops: stops, opacity: 1, blendMode: "normal" };
}

function alphaAt(alphas, at) {
  if (!alphas || !alphas.count) return 1;
  var prev = null;
  for (var i = 0; i < alphas.count; i++) {
    var a = alphas.getObjectValue(i);
    var loc = a.getInteger(cID("Lctn")) / 4096,
      op = a.getUnitDoubleValue(cID("Opct")) / 100;
    if (loc >= at) {
      if (!prev || loc === prev[0]) return op;
      var t = (at - prev[0]) / (loc - prev[0]);
      return prev[1] + (op - prev[1]) * t;
    }
    prev = [loc, op];
  }
  return prev ? prev[1] : 1;
}

// Returns null for content that has no CreativeLink equivalent (pattern strokes, angle/diamond gradients).
function readStroke(ss, bounds) {
  var caps = { strokeStyleButtCap: "butt", strokeStyleRoundCap: "round", strokeStyleSquareCap: "square" };
  var joins = { strokeStyleMiterJoin: "miter", strokeStyleRoundJoin: "round", strokeStyleBevelJoin: "bevel" };
  var aligns = { strokeStyleAlignCenter: "center", strokeStyleAlignInside: "inside", strokeStyleAlignOutside: "outside" };
  var width = pt(psUnitToPx(ss, sID("strokeStyleLineWidth"), P.res));
  var contentCls = typeIDToStringID(ss.getObjectType(sID("strokeStyleContent")));
  var content = ss.getObjectValue(sID("strokeStyleContent"));
  var paint = readFill(contentCls, content, bounds);
  if (paint === "unsupported") return null;
  var dashes = [];
  if (ss.hasKey(sID("strokeStyleLineDashSet"))) {
    var dl = ss.getList(sID("strokeStyleLineDashSet"));
    for (var i = 0; i < dl.count; i++) dashes.push(dl.getUnitDoubleValue(i) * width);
  }
  paint.opacity = ss.hasKey(sID("strokeStyleOpacity")) ? ss.getUnitDoubleValue(sID("strokeStyleOpacity")) / 100 : 1;
  if (ss.hasKey(sID("strokeStyleBlendMode"))) paint.blendMode = psBlendName(typeIDToStringID(ss.getEnumerationValue(sID("strokeStyleBlendMode"))));
  return {
    paint: paint,
    width: width,
    cap: caps[typeIDToStringID(ss.getEnumerationValue(sID("strokeStyleLineCapType")))] || "butt",
    join: joins[typeIDToStringID(ss.getEnumerationValue(sID("strokeStyleLineJoinType")))] || "miter",
    miterLimit: ss.hasKey(sID("strokeStyleMiterLimit")) ? ss.getDouble(sID("strokeStyleMiterLimit")) : 4,
    dashes: dashes,
    dashOffset: ss.hasKey(sID("strokeStyleLineDashOffset")) ? ss.getUnitDoubleValue(sID("strokeStyleLineDashOffset")) * width : 0,
    align: aligns[typeIDToStringID(ss.getEnumerationValue(sID("strokeStyleLineAlignment")))] || "center",
  };
}

// ---- text -------------------------------------------------------------------

function enumValue(st, key, dflt) {
  var k = sID(key);
  return st.hasKey(k) ? typeIDToStringID(st.getEnumerationValue(k)) : dflt;
}

function readText(id, base, d, fx) {
  var tk = d.getObjectValue(sID("textKey"));
  var text = tk.getString(sID("textKey"));
  if (!text) return null;
  // a font that isn't installed: Photoshop shows a substitute, so send the pixels
  var styles0 = tk.getList(sID("textStyleRange"));
  for (var m = 0; m < styles0.count; m++) {
    var st0 = styles0.getObjectValue(m).getObjectValue(sID("textStyle"));
    if (!psBool(st0, "fontAvailable", true)) {
      creativelinkWarn('"' + base.name + '": font ' + (st0.hasKey(sID("fontPostScriptName")) ? st0.getString(sID("fontPostScriptName")) : "?") + " is missing in Photoshop, sent as an image");
      return null;
    }
  }
  if (tk.hasKey(sID("warp"))) {
    var warp = tk.getObjectValue(sID("warp"));
    if (typeIDToStringID(warp.getEnumerationValue(sID("warpStyle"))) !== "warpNone") return null;
  }
  // type on a path (anything but point or paragraph type) is sent as an image
  try {
    var shape0 = tk.getList(sID("textShape")).getObjectValue(0);
    var ch = typeIDToStringID(shape0.getEnumerationValue(sID("char")));
    if (ch !== "box" && ch !== "paint") return null;
  } catch (e) {}
  var xx = 1,
    xy = 0,
    yx = 0,
    yy = 1;
  if (tk.hasKey(sID("transform"))) {
    var tr = tk.getObjectValue(sID("transform"));
    xx = tr.getDouble(sID("xx"));
    xy = tr.getDouble(sID("xy"));
    yx = tr.getDouble(sID("yx"));
    yy = tr.getDouble(sID("yy"));
  }
  var sx = Math.sqrt(xx * xx + xy * xy),
    sy = Math.sqrt(yx * yx + yy * yy);
  if (Math.abs(sx - sy) > 0.01 * sx || Math.abs(xx * yx + xy * yy) > 0.01) return null; // skew / non-uniform scale

  // click point (percent of canvas or pixels, depending on version)
  var cp = tk.getObjectValue(sID("textClickPoint"));
  var cx = clickCoord(cp, sID("horizontal"), P.doc.width.as("px")),
    cy = clickCoord(cp, sID("vertical"), P.doc.height.as("px"));

  // Type sizes are points at the document resolution; convert to model points.
  var sizeK = (P.res / 72) * P.inv;
  var caps = { allCaps: "allCaps", smallCaps: "smallCaps" };
  var baselines = { superScript: "superscript", subScript: "subscript" };
  var runs = [];
  var styles = tk.getList(sID("textStyleRange"));
  for (var i = 0; i < styles.count; i++) {
    var r = styles.getObjectValue(i);
    var st = r.getObjectValue(sID("textStyle"));
    var size = st.hasKey(sID("impliedFontSize")) ? st.getUnitDoubleValue(sID("impliedFontSize")) : st.getUnitDoubleValue(sID("size")) * sy;
    var auto = psBool(st, "autoLeading", true);
    var leading = null;
    if (!auto && st.hasKey(sID("leading"))) leading = (st.hasKey(sID("impliedLeading")) ? st.getUnitDoubleValue(sID("impliedLeading")) : st.getUnitDoubleValue(sID("leading")) * sy) * sizeK;
    runs.push({
      from: r.getInteger(sID("from")),
      to: Math.min(r.getInteger(sID("to")), text.length),
      font: st.hasKey(sID("fontPostScriptName")) ? st.getString(sID("fontPostScriptName")) : "MyriadPro-Regular",
      family: st.hasKey(sID("fontName")) ? st.getString(sID("fontName")) : "Myriad Pro",
      style: st.hasKey(sID("fontStyleName")) ? st.getString(sID("fontStyleName")) : "Regular",
      size: size * sizeK,
      rgb: st.hasKey(cID("Clr ")) ? readColor(st, cID("Clr ")) : [0, 0, 0],
      opacity: 1,
      tracking: st.hasKey(sID("tracking")) ? st.getInteger(sID("tracking")) : 0,
      leading: leading,
      baselineShift: st.hasKey(sID("baselineShift")) ? st.getUnitDoubleValue(sID("baselineShift")) * sizeK : 0,
      hScale: st.hasKey(sID("horizontalScale")) ? st.getDouble(sID("horizontalScale")) : 100,
      vScale: st.hasKey(sID("verticalScale")) ? st.getDouble(sID("verticalScale")) : 100,
      caps: caps[enumValue(st, "fontCaps", "normal")] || "normal",
      baseline: baselines[enumValue(st, "baseline", "normal")] || "normal",
      underline: enumValue(st, "underline", "underlineOff") !== "underlineOff",
      strike: enumValue(st, "strikethrough", "strikethroughOff") !== "strikethroughOff",
    });
    var ak = enumValue(st, "autoKern", "metricsKern");
    if (ak === "opticalKern") runs[runs.length - 1].kerning = "optical";
    else if (ak === "manual") runs[runs.length - 1].kerning = "none";
    if (fx && fx.textStroke) runs[runs.length - 1].stroke = fx.textStroke;
    addAxes(runs[runs.length - 1], st);
  }
  runs = mergeRuns(splitKerning(runs, tk), text.length);

  var align = "left",
    rtl = false;
  var paras = tk.getList(sID("paragraphStyleRange"));
  if (paras.count) {
    var ps = paras.getObjectValue(0).getObjectValue(sID("paragraphStyle"));
    if (ps.hasKey(sID("align"))) align = typeIDToStringID(ps.getEnumerationValue(sID("align")));
    rtl = enumValue(ps, "directionType", "dirLeftToRight") === "dirRightToLeft";
  }

  var shape = tk.getList(sID("textShape")).getObjectValue(0);
  var isBox = typeIDToStringID(shape.getEnumerationValue(sID("char"))) === "box";
  var frame;
  if (isBox) {
    var bb = shape.getObjectValue(sID("bounds"));
    // box bounds are in points relative to the click point, before the transform
    var k = P.res / 72;
    var l = bb.getUnitDoubleValue(sID("left")) * k,
      t = bb.getUnitDoubleValue(sID("top")) * k,
      rr = bb.getUnitDoubleValue(sID("right")) * k,
      btm = bb.getUnitDoubleValue(sID("bottom")) * k;
    // the box is in text space (before the transform, origin at the click point); SCHEMA wants the unrotated
    // box whose centre is the transformed box centre
    var ux = (l + rr) / 2,
      uy = (t + btm) / 2;
    var w = (rr - l) * sx,
      h = (btm - t) * sy;
    frame = { type: "area", x: pt(cx + xx * ux + yx * uy - w / 2), y: pt(cy + xy * ux + yy * uy - h / 2), width: pt(w), height: pt(h) };
  } else frame = { type: "point", x: pt(cx), y: pt(cy) };

  var node = withBase({ kind: "text", text: text, runs: runs, align: align, rotation: (Math.atan2(xy, xx) * 180) / Math.PI, frame: frame }, base);
  if (rtl) node.direction = "rtl";
  if (fx && fx.textFill) {
    // a Gradient Overlay paints the glyphs; runs keep the first stop's colour for builders without gradients
    node.fills = [fx.textFill];
    for (var g = 0; g < runs.length; g++) runs[g].rgb = fx.textFill.stops[0].rgb.slice(0);
  }
  applyFillOpacity(node, fx, function (fo) {
    for (var o = 0; o < runs.length; o++) runs[o].opacity *= fo;
    if (node.fills) node.fills[0].opacity *= fo;
  });
  return node;
}

// Manual kerning lives in the text's kerningRange list ({from: i, to: i + 1, kerning}: after character i).
// Runs are split where it changes; `kern` is set where it isn't 0.
function splitKerning(runs, tk) {
  if (!tk.hasKey(sID("kerningRange"))) return runs;
  var kl = tk.getList(sID("kerningRange"));
  if (!kl.count) return runs;
  var kern = {};
  for (var i = 0; i < kl.count; i++) {
    var e = kl.getObjectValue(i);
    var from = e.getInteger(sID("from")),
      to = e.hasKey(sID("to")) ? e.getInteger(sID("to")) : from + 1;
    var v = e.hasKey(sID("kerning")) ? e.getInteger(sID("kerning")) : 0;
    for (var c = from; c < Math.max(to, from + 1); c++) kern[c] = v;
  }
  var out = [];
  for (var r = 0; r < runs.length; r++) {
    var run = runs[r],
      start = run.from;
    for (var j = run.from; j <= run.to; j++) {
      var cur = kern[j] || 0;
      if (j < run.to && j > start && cur === (kern[j - 1] || 0)) continue;
      if (j === start) continue;
      var piece = LJSON.parse(LJSON.stringify(run));
      piece.from = start;
      piece.to = j;
      var k = kern[start] || 0;
      if (k) piece.kern = k;
      out.push(piece);
      start = j;
    }
  }
  return out;
}

function clickCoord(cp, key, total) {
  var v = cp.getUnitDoubleValue(key);
  var t = cp.getUnitDoubleType(key);
  if (t === cID("#Prc") || t === sID("percentUnit")) return (v / 100) * total;
  return psUnitToPx(cp, key, P.res);
}

function runKey(r) {
  var c = {};
  for (var k in r) if (r.hasOwnProperty(k) && k !== "from" && k !== "to") c[k] = r[k];
  return LJSON.stringify(c);
}

function mergeRuns(runs, len) {
  var out = [];
  for (var i = 0; i < runs.length; i++) {
    var r = runs[i];
    var prev = out[out.length - 1];
    if (prev && r.from < prev.to) r.from = prev.to; // Photoshop can repeat a range (e.g. two 0..n entries)
    if (r.from >= len || r.to <= r.from) continue;
    if (prev && prev.to === r.from && runKey(prev) === runKey(r)) {
      prev.to = r.to;
      continue;
    }
    out.push(r);
  }
  if (out.length) out[out.length - 1].to = len;
  return out;
}

// ---- raster fallback --------------------------------------------------------

// Transparent scratch document like the source (size, resolution, bit depth: layers only duplicate between
// documents of the same depth).
function scratchDoc(name) {
  var src = P.doc;
  var bits = BitsPerChannelType.EIGHT;
  try {
    bits = src.bitsPerChannel;
  } catch (e) {}
  return app.documents.add(src.width, src.height, src.resolution, name, NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, bits);
}

// PNG of the scratch document at 8 bits per channel (16/32-bit documents are converted; 32-bit HDR is toned
// with Photoshop's default method), resampled to args.rasterScale.
function savePng(tmp, file, scale) {
  if (scale > 1.0001) {
    var w = tmp.width.as("px"),
      h = tmp.height.as("px");
    tmp.resizeImage(new UnitValue(Math.max(1, Math.round(w * scale)), "px"), new UnitValue(Math.max(1, Math.round(h * scale)), "px"), tmp.resolution, ResampleMethod.BICUBIC);
  }
  try {
    if (tmp.bitsPerChannel != BitsPerChannelType.EIGHT) tmp.bitsPerChannel = BitsPerChannelType.EIGHT;
  } catch (e) {}
  var o = new PNGSaveOptions();
  o.compression = 3;
  o.interlaced = false;
  tmp.saveAs(file, o, true, Extension.LOWERCASE);
}

// Switch the targeted layer's pixel and vector masks on or off.
function setMasksEnabled(on) {
  var keys = ["userMaskEnabled", "vectorMaskEnabled"];
  for (var i = 0; i < keys.length; i++) {
    try {
      var d = new ActionDescriptor();
      d.putReference(cID("null"), psTargetLayerRef());
      var l = new ActionDescriptor();
      l.putBoolean(sID(keys[i]), on);
      d.putObject(cID("T   "), cID("Lyr "), l);
      executeAction(cID("setd"), d, DialogModes.NO);
    } catch (e) {}
  }
}

// Duplicate the layers (a clip stack when several: base first) into a transparent scratch document, crop to
// their pixels and save a PNG. Opacity and blend mode travel as properties; with hideFx the layer styles stay
// out of the pixels (they travel as `effects`), otherwise they're baked in.
// opts.flatten: the layers are a selection, rendered as they show (own opacity and blend, no clipping).
// opts.noMasks: the first layer's own masks are switched off (they travel as a group mask/matte).
function rasterLayers(ids, base, hideFx, opts) {
  opts = opts || {};
  var src = P.doc;
  var file = new File(P.tmpDir + "/ps-" + ++P.imageCount + ".png");
  var tmp = scratchDoc("creativelink-raster");
  var result = null;
  try {
    var dups = [];
    for (var i = 0; i < ids.length; i++) {
      app.activeDocument = src;
      psSelectLayer(ids[i]);
      dups.push(src.activeLayer.duplicate(tmp, ElementPlacement.PLACEATBEGINNING));
    }
    var shift = dupShift(src, ids[0], tmp, dups[0]);
    app.activeDocument = tmp;
    var first = dups[0];
    if (!opts.flatten) {
      try {
        if (first.typename === "ArtLayer" && first.grouped) first.grouped = false; // a lone clipped layer would clip to nothing
      } catch (e0) {}
      first.opacity = 100;
      if (first.typename === "ArtLayer") first.blendMode = BlendMode.NORMAL;
      else first.blendMode = BlendMode.PASSTHROUGH;
      for (var c = 1; c < dups.length; c++) {
        try {
          if (dups[c].typename === "ArtLayer") dups[c].grouped = true;
        } catch (e) {}
      }
    }
    if (opts.noMasks) {
      tmp.activeLayer = first;
      setMasksEnabled(false);
    }
    var baked = !hideFx;
    if (hideFx) {
      try {
        tmp.activeLayer = first;
        var hd = new ActionDescriptor();
        var hl = new ActionList();
        var hr = new ActionReference();
        hr.putClass(cID("Lefx"));
        hr.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
        hl.putReference(hr);
        hd.putList(cID("null"), hl);
        executeAction(cID("Hd  "), hd, DialogModes.NO);
      } catch (e2) {
        baked = true;
      }
    }
    tmp.mergeVisibleLayers();
    var b = tmp.activeLayer.bounds;
    var l = b[0].as("px"),
      t = b[1].as("px"),
      r = b[2].as("px"),
      btm = b[3].as("px");
    if (r - l >= 1 && btm - t >= 1) {
      tmp.crop([b[0], b[1], b[2], b[3]]);
      savePng(tmp, file, P.rasterScale);
      result = withBase({ kind: "image", file: file.fsName, x: pt(l + shift[0]), y: pt(t + shift[1]), width: pt(r - l), height: pt(btm - t), rotation: 0, key: layerKey(ids[0]) }, base);
      result._baked = baked;
    }
  } finally {
    tmp.close(SaveOptions.DONOTSAVECHANGES);
    app.activeDocument = src;
  }
  return result;
}

// Layers duplicated out of an artboard land relative to the artboard's origin in the scratch document.
// Returns the [x, y] (px) to add to scratch coordinates to get canvas coordinates.
function dupShift(src, id, tmp, dup) {
  try {
    app.activeDocument = src;
    var sb = P.byIdBounds(id);
    app.activeDocument = tmp;
    var tb = dup.bounds;
    var tw = tb[2].as("px") - tb[0].as("px");
    if (sb && tw > 0 && Math.abs(sb[2] - sb[0] - tw) < 0.5) return [sb[0] - tb[0].as("px"), sb[1] - tb[1].as("px")];
  } catch (e) {}
  var ab = null;
  try {
    ab = psArtboardOf(id);
  } catch (e2) {}
  return ab ? [ab.left, ab.top] : [0, 0];
}

// ---- sequences ------------------------------------------

function getClassProps(cls, keys) {
  var out = {};
  for (var i = 0; i < keys.length; i++) {
    try {
      var r = new ActionReference();
      r.putProperty(cID("Prpr"), sID(keys[i]));
      r.putClass(sID(cls));
      var d = new ActionDescriptor();
      d.putReference(cID("null"), r);
      var res = executeAction(cID("getd"), d, DialogModes.NO);
      var k = sID(keys[i]);
      if (!res.hasKey(k)) continue;
      var t = res.getType(k);
      if (t === DescValueType.INTEGERTYPE) out[keys[i]] = res.getInteger(k);
      else if (t === DescValueType.DOUBLETYPE) out[keys[i]] = res.getDouble(k);
      else if (t === DescValueType.UNITDOUBLE) out[keys[i]] = res.getUnitDoubleValue(k);
      else if (t === DescValueType.BOOLEANTYPE) out[keys[i]] = res.getBoolean(k);
      else if (t === DescValueType.OBJECTTYPE) out[keys[i]] = res.getObjectValue(k);
    } catch (e) {}
  }
  return out;
}

function timecodeFrames(tc, fps) {
  if (!tc || typeof tc !== "object") return null;
  var s = tc.hasKey(sID("seconds")) ? tc.getInteger(sID("seconds")) : 0;
  var f = tc.hasKey(sID("frame")) ? tc.getInteger(sID("frame")) : 0;
  return Math.round(s * fps) + f;
}

// Video timeline: { frameRate, frameCount, start, end, current } in frames, or null.
function timelineInfo() {
  var t = getClassProps("timeline", ["frameRate", "frameCount", "currentFrame", "workInTime", "workOutTime"]);
  if (!t.frameRate || !t.frameCount) return null;
  var start = timecodeFrames(t.workInTime, t.frameRate),
    end = timecodeFrames(t.workOutTime, t.frameRate);
  if (start === null) start = 0;
  if (end === null || end <= start) end = t.frameCount - 1;
  return { frameRate: t.frameRate, frameCount: t.frameCount, start: start, end: Math.min(end, t.frameCount - 1), current: t.currentFrame || 0 };
}

function setTimelineFrame(f, fps) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(cID("Prpr"), sID("time"));
  r.putClass(sID("timeline"));
  d.putReference(cID("null"), r);
  var tc = new ActionDescriptor();
  tc.putInteger(sID("seconds"), Math.floor(f / fps));
  tc.putInteger(sID("frame"), Math.round(f - Math.floor(f / fps) * fps));
  tc.putDouble(sID("frameRate"), fps);
  d.putObject(cID("T   "), sID("timecode"), tc);
  executeAction(cID("setd"), d, DialogModes.NO);
}

// Frame animation: { count, delays[] (seconds), current (1-based) } or null.
function animationInfo() {
  var a = getClassProps("animationClass", ["frameCount"]);
  if (!a.frameCount || a.frameCount < 2) return null;
  var cur = getClassProps("animationFrameClass", ["animationFrameIndex"]).animationFrameIndex || 1;
  var delays = [];
  for (var i = 1; i <= a.frameCount; i++) {
    selectAnimationFrame(i);
    delays.push(getClassProps("animationFrameClass", ["animationFrameDelay"]).animationFrameDelay || 0);
  }
  selectAnimationFrame(cur);
  return { count: a.frameCount, delays: delays, current: cur };
}

function selectAnimationFrame(i) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putIndex(sID("animationFrameClass"), i);
  d.putReference(cID("null"), r);
  executeAction(cID("slct"), d, DialogModes.NO);
}

// Renders every frame of the video timeline (work area) or frame animation into PNGs: one sequence per selected
// (top-level) layer or group, each full-canvas (the artboard), so each layer stays its own footage in After Effects.
function readSequence(ids) {
  if (!ids.length) return creativelinkError("NO_SELECTION", "Select the layers or group to render in Photoshop first.");
  for (var s = 0; s < ids.length; s++) P.selected[ids[s]] = true;
  var artboard = artboardContext(ids);
  var top = topLevelSelection(ids);
  var tl = timelineInfo();
  var anim = tl ? null : animationInfo();
  if (!tl && !anim) return creativelinkError("UNSUPPORTED", "No timeline or frame animation in this Photoshop document.");
  var files = [],
    fps,
    f,
    t,
    count = 0,
    start = 0;
  for (t = 0; t < top.length; t++) files.push([]);
  try {
    if (tl) {
      fps = tl.frameRate;
      start = tl.start / fps;
      for (f = tl.start; f <= tl.end; f++) {
        setTimelineFrame(f, fps);
        count++;
        for (t = 0; t < top.length; t++) files[t].push(renderFrame([top[t]], count, top[t]));
      }
    } else {
      var total = 0;
      for (f = 0; f < anim.delays.length; f++) total += anim.delays[f];
      fps = total > 0 ? anim.count / total : 10; // frame delays vary; use the average rate
      for (f = 1; f <= anim.count; f++) {
        selectAnimationFrame(f);
        count++;
        for (t = 0; t < top.length; t++) files[t].push(renderFrame([top[t]], f, top[t]));
      }
    }
  } finally {
    try {
      if (tl) setTimelineFrame(tl.current, tl.frameRate);
      else selectAnimationFrame(anim.current);
    } catch (e) {}
  }
  artboard.frameRate = fps;
  artboard.duration = count / fps;
  var out = envelope("sequence", artboard);
  out.nodes = [];
  for (t = 0; t < top.length; t++)
    out.nodes.push({
      kind: "sequence",
      name: psGetLayer(top[t]).getString(cID("Nm  ")),
      opacity: 1,
      blendMode: "normal",
      files: files[t],
      frameRate: fps,
      x: 0,
      y: 0,
      width: pt(P.ab.width),
      height: pt(P.ab.height),
      startTime: start,
      key: layerKey(top[t]),
    });
  return out;
}

// One frame of one layer: its current state, duplicated into a scratch document, cropped to the artboard.
function renderFrame(ids, index, tag) {
  var src = P.doc;
  var file = new File(P.tmpDir + "/seq-" + (tag ? tag + "-" : "") + ("0000" + index).slice(-4) + ".png");
  var tmp = scratchDoc("creativelink-frame");
  try {
    var shift = null;
    for (var i = 0; i < ids.length; i++) {
      app.activeDocument = src;
      // hidden in this frame: leave it out (a lone hidden duplicate would still be saved)
      if (!psBool(psGetLayer(ids[i]), "visible", true)) continue;
      psSelectLayer(ids[i]);
      var dup = src.activeLayer.duplicate(tmp, ElementPlacement.PLACEATBEGINNING);
      if (!shift) {
        var ab0 = null;
        try {
          ab0 = psArtboardOf(ids[i]);
        } catch (e) {}
        shift = ab0 ? [ab0.left, ab0.top] : [0, 0];
      }
    }
    app.activeDocument = tmp;
    try {
      tmp.mergeVisibleLayers();
    } catch (e1) {} // the layer is hidden in this frame: a transparent frame
    var ab = P.ab;
    if (!shift) shift = [0, 0];
    var l = ab.left - shift[0],
      t = ab.top - shift[1];
    if (l !== 0 || t !== 0 || ab.width !== tmp.width.as("px") || ab.height !== tmp.height.as("px"))
      tmp.crop([new UnitValue(l, "px"), new UnitValue(t, "px"), new UnitValue(l + ab.width, "px"), new UnitValue(t + ab.height, "px")]);
    savePng(tmp, file, 1);
  } finally {
    tmp.close(SaveOptions.DONOTSAVECHANGES);
    app.activeDocument = src;
  }
  return file.fsName;
}

// Variable-font instances: Photoshop reports a generated PostScript name ("Inter_650.000wght_0ital") and the
// design vector in the font's axis order (fontDesignAxes).
function addAxes(run, st) {
  var axes = creativelinkFontAxes(run.font);
  if (!axes) return;
  run.axes = axes;
  if (!st.hasKey(sID("fontDesignAxes"))) return;
  try {
    var list = st.getList(sID("fontDesignAxes")),
      v = [];
    for (var i = 0; i < list.count; i++) v.push(list.getObjectValue(i).getDouble(sID("fontDesignAxesVectors")));
    if (v.length) run.axisVector = v;
  } catch (e) {}
}
