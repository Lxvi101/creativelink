// Builds a creativelink/2 document (see SCHEMA.md; creativelink/1 is upgraded on load) in Photoshop.
// Dispatches on doc.kind:
//   layers, sequence -> layers in the active document (into the artboard of the targeted layer), one history step:
//     shapes -> shape layers (live rectangles/ellipses from `hint`, else vector masks), text -> type layers,
//     images -> embedded smart objects, groups -> layer groups (clip paths become vector masks, mattes become
//     clipping masks or layer masks), comps -> groups with a rectangle mask, adjustments -> adjustment layers,
//     extra paints -> extra shape layers in a group named after the shape, effects -> layer styles
//   artboard -> a new artboard right of the others (a new document when none is open); guides; swatches;
//   file -> placed embedded.

var B = {}; // build state (global so suspendHistory can reach it)

function main(args) {
  var data = creativelinkUpgradeDoc(LJSON.parse(creativelinkRead(args.input)));
  var kind = data.kind || "layers";
  var mode = args.mode || data.mode || "physical";
  var prevUnits = app.preferences.rulerUnits;
  var prevType = app.preferences.typeUnits;
  var prevDialogs = app.displayDialogs;
  app.preferences.rulerUnits = Units.PIXELS;
  app.preferences.typeUnits = TypeUnits.POINTS;
  app.displayDialogs = DialogModes.NO;
  try {
    if (kind === "artboard") return app.documents.length ? buildArtboard(data, mode) : buildArtboardDoc(data);
    var doc;
    if (app.documents.length === 0) {
      var ab = data.artboard || { width: 1000, height: 1000 };
      doc = app.documents.add(Math.max(1, Math.round(ab.width)), Math.max(1, Math.round(ab.height)), 72, ab.name || "CreativeLink", NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
    } else doc = app.activeDocument;
    var res = doc.resolution;
    B = {
      doc: doc,
      data: data,
      res: res,
      k: mode === "pixel" ? 1 : res / 72, // model units -> document pixels
      count: 0,
      error: null,
      fonts: {},
      origin: targetOrigin(),
    };
    if (kind === "guides") return buildGuides();
    if (kind === "swatches") return buildSwatches();
    if (kind === "file") return buildFile();
    if (kind !== "layers" && kind !== "sequence") return creativelinkError("UNSUPPORTED", "Photoshop can't build " + kind + ".");
    var nodes = data.nodes || [];
    for (var i = 0; i < nodes.length; i++) creativelinkTranslateNode(nodes[i], B.origin.left / B.k, B.origin.top / B.k);
    B.nodes = prepareList(nodes);
    doc.suspendHistory("CreativeLink: from " + creativelinkAppName(data.source), "creativelinkBuildAll()");
    if (B.error) throw B.error;
    return { created: B.count, document: doc.name };
  } finally {
    app.preferences.rulerUnits = prevUnits;
    app.preferences.typeUnits = prevType;
    app.displayDialogs = prevDialogs;
  }
}

// Top-left (px) of the artboard holding the targeted layer, else the canvas.
function targetOrigin() {
  try {
    var ab = psArtboardOf(psTargetLayerId());
    if (ab) return ab;
  } catch (e) {}
  return { left: 0, top: 0 };
}

function creativelinkBuildAll() {
  try {
    var ids = buildList(B.nodes);
    restoreUserSelection();
    if (ids.length) {
      psSelectLayer(ids[0]);
      for (var i = 1; i < ids.length; i++) psSelectLayer(ids[i], true);
    }
  } catch (e) {
    B.error = e;
  }
}

// Masks are made through pixel selections; the user's own selection is kept in a temporary channel meanwhile.
function saveUserSelection() {
  if (B.selSaved) return;
  B.selSaved = true;
  try {
    B.doc.selection.bounds; // throws when nothing is selected
    B.selChannel = B.doc.channels.add();
    B.selChannel.name = "CreativeLink selection";
    B.doc.selection.store(B.selChannel);
    B.doc.activeChannels = B.doc.componentChannels;
  } catch (e) {
    B.selChannel = null;
  }
  B.doc.selection.deselect();
}

function restoreUserSelection() {
  if (!B.selSaved) return;
  try {
    B.doc.selection.deselect();
    if (B.selChannel) {
      B.doc.selection.load(B.selChannel);
      B.selChannel.remove();
      B.doc.activeChannels = B.doc.componentChannels;
    }
  } catch (e) {}
}

function px(v) {
  return v * B.k;
}
// Photoshop's DOM path API takes coordinates in points at the document resolution.
function dom(v) {
  return (v * B.k * 72) / B.res;
}

// ---- other kinds ------------------------------------------------------------

// A new artboard in the open document, right of the right-most one (+100 px). A document
// without artboards first becomes one: Photoshop turns the canvas and its layers into an artboard.
function buildArtboard(data, mode) {
  var doc = app.activeDocument;
  var k = mode === "pixel" ? 1 : doc.resolution / 72;
  var ab = data.artboard || { name: "Artboard 1", width: 1000, height: 1000 };
  var w = Math.max(1, Math.round(ab.width * k)),
    h = Math.max(1, Math.round(ab.height * k));
  var list = artboardRects();
  var left = 0,
    top = 0;
  if (!list.length) {
    var W = doc.width.as("px"),
      H = doc.height.as("px");
    makeArtboard(0, 0, W, H, doc.name.replace(/\.[^.]+$/, ""));
    left = W + 100;
  } else {
    var right = list[0];
    for (var i = 1; i < list.length; i++) if (list[i].right > right.right) right = list[i];
    left = right.right + 100;
    top = right.top;
  }
  makeArtboard(left, top, left + w, top + h, ab.name || "Artboard");
  if (ab.background) setArtboardBackground(ab.background);
  if (ab.frameRate) creativelinkWarn("Frame rate and duration are not applied to the new artboard");
  return { created: 1, document: doc.name };
}

function artboardRects() {
  var out = [];
  var r = new ActionReference();
  r.putEnumerated(cID("Dcmn"), cID("Ordn"), cID("Trgt"));
  var n = executeActionGet(r).getInteger(sID("numberOfLayers"));
  for (var i = 1; i <= n; i++) {
    try {
      var lr = new ActionReference();
      lr.putIndex(cID("Lyr "), i);
      var ld = executeActionGet(lr);
      if (!psBool(ld, "artboardEnabled", false)) continue;
      var rect = ld.getObjectValue(sID("artboard")).getObjectValue(sID("artboardRect"));
      out.push({ left: rect.getDouble(sID("left")), top: rect.getDouble(sID("top")), right: rect.getDouble(sID("right")), bottom: rect.getDouble(sID("bottom")) });
    } catch (e) {}
  }
  return out;
}

function makeArtboard(l, t, r, b, name) {
  var d = new ActionDescriptor();
  var ref = new ActionReference();
  ref.putClass(sID("artboardSection"));
  d.putReference(cID("null"), ref);
  var rect = new ActionDescriptor();
  rect.putDouble(sID("top"), t);
  rect.putDouble(sID("left"), l);
  rect.putDouble(sID("bottom"), b);
  rect.putDouble(sID("right"), r);
  d.putObject(sID("artboardRect"), sID("classFloatRect"), rect);
  executeAction(cID("Mk  "), d, DialogModes.NO);
  psSetLayerProps({ name: name });
  return psTargetLayerId();
}

// Artboard background: white / black / transparent presets or a custom colour (artboardBackgroundType 1–4).
function setArtboardBackground(bg) {
  if (bg.type !== "solid") {
    creativelinkWarn("Gradient artboard backgrounds are not supported; left transparent");
    return;
  }
  try {
    var d = new ActionDescriptor();
    d.putReference(cID("null"), psTargetLayerRef());
    var ab = new ActionDescriptor();
    var c = bg.rgb;
    var type = 4;
    if (c[0] >= 254.5 && c[1] >= 254.5 && c[2] >= 254.5) type = 1;
    else if (c[0] <= 0.5 && c[1] <= 0.5 && c[2] <= 0.5) type = 2;
    ab.putInteger(sID("artboardBackgroundType"), type);
    ab.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(c));
    d.putObject(sID("artboard"), sID("artboard"), ab);
    d.putInteger(sID("changeBackground"), 1);
    executeAction(sID("editArtboardEvent"), d, DialogModes.NO);
    if (bg.opacity !== undefined && bg.opacity < 0.999) creativelinkWarn("Artboard background opacity is not supported; made opaque");
  } catch (e) {
    creativelinkWarn("Could not set the artboard background (" + e + ")");
  }
}

function buildArtboardDoc(data) {
  var ab = data.artboard;
  var doc = app.documents.add(Math.max(1, Math.round(ab.width)), Math.max(1, Math.round(ab.height)), 72, ab.name || "Artboard", NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
  var bg = ab.background;
  if (bg && bg.type === "solid") {
    var c = new SolidColor();
    c.rgb.red = bg.rgb[0];
    c.rgb.green = bg.rgb[1];
    c.rgb.blue = bg.rgb[2];
    doc.selection.selectAll();
    doc.selection.fill(c, ColorBlendMode.NORMAL, (bg.opacity === undefined ? 1 : bg.opacity) * 100);
    doc.selection.deselect();
    doc.activeLayer.name = "Background colour";
  } else if (bg) creativelinkWarn("Gradient artboard backgrounds are not supported; left transparent");
  if (ab.frameRate) creativelinkWarn("Frame rate and duration are not applied to the new document");
  return { created: 1, document: doc.name };
}

function buildGuides() {
  var g = B.data.guides || [];
  for (var i = 0; i < g.length; i++) {
    if (g[i].orientation === "horizontal") B.doc.guides.add(Direction.HORIZONTAL, new UnitValue(B.origin.top + px(g[i].position), "px"));
    else B.doc.guides.add(Direction.VERTICAL, new UnitValue(B.origin.left + px(g[i].position), "px"));
  }
  return { created: g.length, document: B.doc.name };
}

function buildSwatches() {
  var list = B.data.swatches || [];
  var n = 0;
  for (var i = 0; i < list.length; i++) {
    try {
      var d = new ActionDescriptor();
      var r = new ActionReference();
      r.putClass(cID("Clrs"));
      d.putReference(cID("null"), r);
      var s = new ActionDescriptor();
      s.putString(cID("Nm  "), list[i].name || "CreativeLink " + (i + 1));
      s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(list[i].rgb));
      d.putObject(cID("Usng"), cID("Clrs"), s);
      executeAction(cID("Mk  "), d, DialogModes.NO);
      n++;
    } catch (e) {
      creativelinkWarn('Swatch "' + list[i].name + '": ' + e);
    }
  }
  return { created: n, document: B.doc.name };
}

function buildFile() {
  var f = new File(B.data.path);
  if (!f.exists) return creativelinkError("SCRIPT_ERROR", "File not found: " + B.data.path);
  var d = new ActionDescriptor();
  d.putPath(cID("null"), f);
  d.putEnumerated(cID("FTcs"), cID("QCSt"), cID("Qcsa"));
  var o = new ActionDescriptor();
  o.putUnitDouble(cID("Hrzn"), cID("#Pxl"), 0);
  o.putUnitDouble(cID("Vrtc"), cID("#Pxl"), 0);
  d.putObject(cID("Ofst"), cID("Ofst"), o);
  executeAction(cID("Plc "), d, DialogModes.NO);
  return { created: 1, document: B.doc.name };
}

// ---- preparing the tree -----------------------------------------------------

function clone(v) {
  return LJSON.parse(LJSON.stringify(v));
}

function plainPaint(p) {
  var c = clone(p);
  c.opacity = 1;
  c.blendMode = "normal";
  return c;
}

// Normalises the node tree into what Photoshop builds natively: comps -> masked groups, sequences -> their
// first frame, multi-paint shapes -> groups of single-paint shape layers, mattes -> clipping stacks or layer
// masks (prepareMatte), text strokes and gradient fills -> layer styles.
function prepareList(nodes) {
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.kind === "comp") n = creativelinkCompAsGroup(n);
    if (n.kind === "sequence") n = firstFrame(n);
    // Photoshop can't script arrowheads or type on a path: heads become shapes grouped with the line,
    // path text becomes point text along the path's start.
    if (n.kind === "shape") n = creativelinkExpandArrows(n);
    if (n.kind === "text" && n.frame && n.frame.type === "path") n = creativelinkPathTextAsPoint(n, "Photoshop");
    if (n.kind === "group") {
      n.children = prepareList(n.children || []);
      var parts = prepareMatte(n);
      for (var p = 0; p < parts.length; p++) out.push(parts[p]);
      continue;
    }
    if (n.kind === "shape") n = splitShape(n);
    else if (n.kind === "text") prepareText(n);
    else if (n.kind !== "image" && n.kind !== "adjustment") {
      creativelinkWarn("Skipped unknown node kind " + n.kind);
      continue;
    }
    out.push(n);
  }
  return out;
}

// A group's `matte`:
// - alpha, shown, not inverted -> a clipping mask: the matte is the base layer, the children are clipped to it.
//   When the group is just that clipping stack (Photoshop's reader names it after the base), base and clipped
//   layers go straight into the parent, as in the original document.
// - anything else -> a layer mask on the group: a vector mask for a plain shape alpha matte, otherwise a pixel
//   mask made from the rendered matte (its alpha, or its luminance for luma). `visible` adds a copy below.
// Returns the nodes that replace the group in its list.
function prepareMatte(g) {
  var m = g.matte;
  delete g.matte;
  if (!m || !m.node) return [unwrapMasked(g)];
  var mp = prepareList([clone(m.node)]);
  if (!mp.length) {
    creativelinkWarn('"' + g.name + '": its matte could not be built; the group is not masked');
    return [unwrapMasked(g)];
  }
  var type = m.type === "luma" ? "luma" : "alpha";
  // Photoshop 28 can't clip a layer group to the layer below ("Create Clipping Mask" isn't available), so plain
  // groups among the clipped layers give up their children; anything still grouped gets a layer mask instead.
  var clipped = type === "alpha" && !m.inverted && m.visible ? liftPlainGroups(g.children || []) : null;
  var clippable = !!clipped;
  for (var q = 0; clipped && q < clipped.length; q++) if (clipped[q].kind === "group") clippable = false;
  if (clippable) g.children = clipped;
  if (clippable) {
    var base = mp.length === 1 ? mp[0] : { kind: "group", name: m.node.name || "Matte", opacity: 1, blendMode: "passThrough", children: mp };
    for (var i = 0; i < g.children.length; i++) g.children[i]._clip = true;
    if (!g.mask && !(g.effects && g.effects.length) && g.name === m.node.name) {
      base.opacity = (typeof base.opacity === "number" ? base.opacity : 1) * (typeof g.opacity === "number" ? g.opacity : 1);
      if (g.blendMode && g.blendMode !== "normal" && g.blendMode !== "passThrough") base.blendMode = g.blendMode;
      return [base].concat(g.children);
    }
    g.children = [base].concat(g.children);
    return [g];
  }
  g._matte = { nodes: mp, type: type, inverted: !!m.inverted, grey: m.node.kind === "image" && /:mask$/.test(m.node.key || "") };
  var out = [];
  if (m.visible) {
    var copy = prepareList([clone(m.node)]);
    for (var c = 0; c < copy.length; c++) out.push(copy[c]);
  }
  out.push(unwrapMasked(g));
  return out;
}

// Groups that only group (full opacity, no blend mode, mask, matte or effects) replaced by their children.
function liftPlainGroups(nodes) {
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    var plain =
      n.kind === "group" &&
      !(n.mask && n.mask.length) &&
      !n.matte &&
      !(n.effects && n.effects.length) &&
      !(typeof n.opacity === "number" && n.opacity < 0.999) &&
      (!n.blendMode || n.blendMode === "normal" || n.blendMode === "passThrough");
    if (plain) out = out.concat(liftPlainGroups(n.children || []));
    else out.push(n);
  }
  return out;
}

// Photoshop's reader sends a masked text or smart object as a group (same name) around the layer; the mask goes
// back onto the layer itself.
function unwrapMasked(g) {
  if (!g.mask && !g._matte) return g;
  var c = g.children && g.children.length === 1 ? g.children[0] : null;
  if (!c || (c.kind !== "text" && c.kind !== "image") || c.name !== g.name || c._clip) return g;
  if ((g.effects && g.effects.length) || (typeof c.opacity === "number" && c.opacity < 0.999)) return g;
  if (c.blendMode && c.blendMode !== "normal") return g;
  c.opacity = g.opacity;
  c.blendMode = g.blendMode === "passThrough" ? "normal" : g.blendMode;
  if (g.mask) c._mask = g.mask;
  if (g._matte) c._matte = g._matte;
  return c;
}

// Text stroke (first run's) -> a Stroke style; a gradient in `fills` -> a Gradient Overlay style.
function prepareText(n) {
  var fx = [];
  var st = null;
  for (var i = 0; i < (n.runs || []).length && !st; i++) if (n.runs[i].stroke) st = n.runs[i].stroke;
  if (st && st.width > 0) {
    // an outside stroke of half the width shows what a centred stroke under the fill shows
    fx.push({ type: "stroke", rgb: st.rgb || [0, 0, 0], opacity: typeof st.opacity === "number" ? st.opacity : 1, blendMode: "normal", size: st.overFill ? st.width : st.width / 2, position: st.overFill ? "center" : "outside" });
  }
  var f = n.fills && n.fills.length ? n.fills[0] : null;
  if (f && f.type === "gradient") fx.push({ type: "gradientOverlay", paint: f, opacity: creativelinkPaintOpacity(f), blendMode: creativelinkPaintBlend(f) });
  if (fx.length) n.effects = (n.effects || []).concat(fx);
}

function firstFrame(n) {
  var files = n.files || [];
  if (files.length > 1) creativelinkWarn('"' + n.name + '": Photoshop gets the first of ' + files.length + " frames");
  return { kind: "image", name: n.name, opacity: n.opacity, blendMode: n.blendMode, file: files[0], x: n.x, y: n.y, width: n.width, height: n.height, rotation: 0 };
}

// A shape layer has one fill and one stroke. The stroke carries its own opacity and blend mode; the fill's
// opacity can only be the layer's fill opacity, which would fade the stroke too. Anything that doesn't fit
// becomes a group of "<name>_fill N" / "<name>_stroke N" layers, each carrying its paint's opacity and blend.
function splitShape(n) {
  var fills = n.fills || [],
    strokes = n.strokes || [];
  var f = fills[0],
    s = strokes[0];
  var split = fills.length > 1 || strokes.length > 1;
  if (!split && f && s && (creativelinkPaintOpacity(f) < 0.999 || creativelinkPaintBlend(f) !== "normal")) split = true;
  if (!split && f && !s && creativelinkPaintBlend(f) !== "normal" && n.blendMode && n.blendMode !== "normal") split = true;
  if (!split) return n;
  var kids = [],
    i;
  for (i = 0; i < fills.length; i++)
    kids.push({ kind: "shape", name: n.name + "_fill " + (i + 1), opacity: creativelinkPaintOpacity(fills[i]), blendMode: creativelinkPaintBlend(fills[i]), subpaths: clone(n.subpaths), hint: n.hint, fills: [plainPaint(fills[i])], strokes: [] });
  for (i = 0; i < strokes.length; i++) {
    var sc = clone(strokes[i]);
    sc.paint = plainPaint(strokes[i].paint);
    kids.push({ kind: "shape", name: n.name + "_stroke " + (i + 1), opacity: creativelinkPaintOpacity(strokes[i].paint), blendMode: creativelinkPaintBlend(strokes[i].paint), subpaths: clone(n.subpaths), hint: n.hint, fills: [], strokes: [sc] });
  }
  return { kind: "group", name: n.name, opacity: n.opacity, blendMode: n.blendMode && n.blendMode !== "normal" ? n.blendMode : "passThrough", effects: n.effects, fillOpacity: n.fillOpacity, children: kids };
}

// ---- building ---------------------------------------------------------------

// Phase 1 creates every leaf flat, in z-order (a layer made while a group is targeted would land
// inside that group). Phase 2 wraps groups innermost-first. Returns top-level layer ids.
function buildList(nodes) {
  createLeaves(nodes);
  groupUp(nodes);
  clipUp(nodes);
  var ids = [];
  for (var i = 0; i < nodes.length; i++) if (nodes[i]._id) ids.push(nodes[i]._id);
  return ids;
}

function createLeaves(nodes) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.kind === "group") createLeaves(n.children || []);
    else n._id = buildNode(n);
  }
}

function groupUp(nodes) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.kind !== "group") continue;
    groupUp(n.children || []);
    n._id = buildNode(n);
  }
}

// Phase 3: clipping masks (Create Clipping Mask onto the layer below), once every layer is in place.
function clipUp(nodes) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.kind === "group") clipUp(n.children || []);
    if (!n._clip || !n._id) continue;
    try {
      psSelectLayer(n._id);
      var d = new ActionDescriptor();
      d.putReference(cID("null"), psTargetLayerRef());
      executeAction(cID("GrpL"), d, DialogModes.NO);
    } catch (e) {
      creativelinkWarn('"' + n.name + '": could not clip it to the layer below (' + e + ")");
    }
  }
}

function buildNode(n) {
  var id = null;
  try {
    if (n.kind === "group") id = buildGroup(n);
    else if (n.kind === "shape") id = buildShape(n);
    else if (n.kind === "text") id = buildText(n);
    else if (n.kind === "image") id = buildImage(n);
    else if (n.kind === "adjustment") id = buildAdjustment(n);
  } catch (e) {
    creativelinkWarn("Skipped " + n.kind + ' "' + n.name + '": ' + e);
    return null;
  }
  if (id === null) return null;
  // masks of leaves (a masked text or smart object from Photoshop); groups get theirs in buildGroup
  if (n.kind !== "group") {
    if (n._mask && n._mask.length) addVectorMask(n._mask, n.name);
    if (n._matte) matteMask(n._matte, id, n.name);
  }
  var mode;
  if (n.kind === "group") mode = n.blendMode === "passThrough" ? undefined : n.blendMode || "normal"; // new groups are pass through
  else {
    mode = n._blend || n.blendMode;
    if (!mode || mode === "normal" || mode === "passThrough") mode = undefined;
  }
  psSetLayerProps({ name: n.name || n.kind, opacity: Math.round((n.opacity === undefined ? 1 : n.opacity) * 100), mode: mode });
  var fo = (n._fillOpacity === undefined ? 1 : n._fillOpacity) * (typeof n.fillOpacity === "number" ? n.fillOpacity : 1);
  if (fo < 0.999) {
    try {
      psSetFillOpacity(fo * 100);
    } catch (e1) {
      creativelinkWarn('"' + n.name + '": could not set the fill opacity (' + e1 + ")");
    }
  }
  if (n.effects && n.effects.length) applyEffects(n);
  B.count++;
  return id;
}

// ---- masks --------------------------------------------------------------------

// Vector mask on the targeted layer from subpaths (model units).
function addVectorMask(subpaths, name) {
  var p = addDomPath(subpaths);
  if (!p) return;
  try {
    var m = new ActionDescriptor();
    var r1 = new ActionReference();
    r1.putClass(cID("Path"));
    m.putReference(cID("null"), r1);
    var r2 = new ActionReference();
    r2.putEnumerated(cID("Path"), cID("Path"), sID("vectorMask"));
    m.putReference(cID("At  "), r2);
    var r3 = new ActionReference();
    r3.putEnumerated(cID("Path"), cID("Ordn"), cID("Trgt"));
    m.putReference(cID("Usng"), r3);
    executeAction(cID("Mk  "), m, DialogModes.NO);
  } catch (e) {
    creativelinkWarn('"' + name + '": could not add the vector mask (' + e + ")");
  } finally {
    p.remove();
  }
}

function hasVectorMask(id) {
  try {
    return psBool(psGetLayer(id), "hasVectorMask", false);
  } catch (e) {
    return false;
  }
}

// Layer mask on layer `id` from a matte (prepareMatte): a vector mask for a plain shape alpha matte when the layer
// has none yet; otherwise the matte is built as temporary layers above, merged, and turned into a pixel mask
// (alpha: its transparency; luma: its grey values via Apply Image), then deleted.
function matteMask(spec, id, name) {
  var nodes = spec.nodes;
  if (spec.type === "alpha" && !spec.inverted && nodes.length === 1 && nodes[0].kind === "shape" && !hasVectorMask(id)) {
    psSelectLayer(id);
    addVectorMask(nodes[0].subpaths, name);
    return;
  }
  saveUserSelection();
  var before = B.count;
  psSelectLayer(id);
  var ids = buildList(clone(nodes));
  B.count = before; // the temporary layers don't count
  if (!ids.length) {
    creativelinkWarn('"' + name + '": its matte could not be built; not masked');
    psSelectLayer(id);
    return;
  }
  var mid = ids[0];
  try {
    // one pixel layer: only pixel layers have a transparency channel to load (a shape layer's comes out empty)
    var kind = psGetLayer(mid).getInteger(sID("layerKind"));
    if (ids.length > 1 || kind === 7) {
      psSelectLayer(ids[0]);
      for (var i = 1; i < ids.length; i++) psSelectLayer(ids[i], true);
      executeAction(cID("Mrg2"), new ActionDescriptor(), DialogModes.NO);
      mid = psTargetLayerId();
    } else if (kind !== 1) {
      psSelectLayer(mid);
      var rd = new ActionDescriptor();
      rd.putReference(cID("null"), psTargetLayerRef());
      executeAction(sID("rasterizeLayer"), rd, DialogModes.NO);
      mid = psTargetLayerId();
    }
    psSelectLayer(id);
    if (spec.type === "luma") {
      makeLayerMask("HdAl");
      loadTransparency(mid);
      selectMaskChannel();
      var a = new ActionDescriptor();
      var w = new ActionDescriptor();
      var ar = new ActionReference();
      // a grey PNG from Photoshop's reader: its red channel is the mask exactly; anything else: its luminance
      ar.putEnumerated(cID("Chnl"), cID("Chnl"), cID(spec.grey ? "Rd  " : "RGB "));
      ar.putIdentifier(cID("Lyr "), mid);
      w.putReference(cID("T   "), ar);
      w.putEnumerated(cID("Clcl"), cID("Clcn"), cID("Nrml"));
      w.putBoolean(cID("PrsT"), false);
      a.putObject(cID("With"), cID("Clcl"), w);
      executeAction(cID("AppI"), a, DialogModes.NO);
      B.doc.selection.deselect();
      if (spec.inverted) executeAction(cID("Invr"), new ActionDescriptor(), DialogModes.NO);
    } else {
      loadTransparency(mid);
      var any = true;
      try {
        B.doc.selection.bounds;
      } catch (e3) {
        any = false; // an empty matte: "reveal/hide selection" would act on everything
      }
      if (any) makeLayerMask(spec.inverted ? "HdSl" : "RvlS");
      else makeLayerMask(spec.inverted ? "RvlA" : "HdAl");
    }
  } catch (e) {
    creativelinkWarn('"' + name + '": could not make the layer mask (' + e + ")");
  } finally {
    try {
      B.doc.selection.deselect();
    } catch (e1) {}
    try {
      psSelectLayer(mid);
      var del = new ActionDescriptor();
      del.putReference(cID("null"), psTargetLayerRef());
      executeAction(cID("Dlt "), del, DialogModes.NO);
    } catch (e2) {}
    psSelectLayer(id);
  }
}

function makeLayerMask(how) {
  var d = new ActionDescriptor();
  d.putClass(cID("Nw  "), cID("Chnl"));
  var r = new ActionReference();
  r.putEnumerated(cID("Chnl"), cID("Chnl"), cID("Msk "));
  d.putReference(cID("At  "), r);
  d.putEnumerated(cID("Usng"), cID("UsrM"), cID(how));
  executeAction(cID("Mk  "), d, DialogModes.NO);
}

function loadTransparency(layerId) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(cID("Chnl"), sID("selection"));
  d.putReference(cID("null"), r);
  var t = new ActionReference();
  t.putEnumerated(cID("Chnl"), cID("Chnl"), cID("Trsp"));
  t.putIdentifier(cID("Lyr "), layerId);
  d.putReference(cID("T   "), t);
  executeAction(cID("setd"), d, DialogModes.NO);
}

function selectMaskChannel() {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putEnumerated(cID("Chnl"), cID("Chnl"), cID("Msk "));
  d.putReference(cID("null"), r);
  d.putBoolean(cID("MkVs"), false);
  executeAction(cID("slct"), d, DialogModes.NO);
}

// ---- adjustment layers ----------------------------------------------------------------------------

function buildAdjustment(n) {
  var a = n.adjustment || {};
  var cls = {
    brightnessContrast: "brightnessEvent",
    hueSaturation: "hueSaturation",
    levels: "levels",
    exposure: "exposure",
    vibrance: "vibrance",
    colorBalance: "colorBalance",
    photoFilter: "photoFilter",
    channelMixer: "channelMixer",
    invert: "invert",
    posterize: "posterization",
    threshold: "thresholdClassEvent",
    selectiveColor: "selectiveColor",
  }[a.type];
  if (!cls) {
    creativelinkWarn('Skipped adjustment layer "' + n.name + '" (unknown type ' + a.type + ")");
    return null;
  }
  function num(v, dflt) {
    return typeof v === "number" && isFinite(v) ? v : dflt;
  }
  function ints(list, n0, dflt) {
    var l = new ActionList();
    for (var i = 0; i < n0; i++) l.putInteger(Math.round(num(list && list[i], dflt)));
    return l;
  }
  var t = new ActionDescriptor();
  if (a.type === "brightnessContrast") {
    t.putInteger(sID("brightness"), Math.round(num(a.brightness, 0)));
    t.putInteger(sID("center"), Math.round(num(a.contrast, 0)));
    t.putBoolean(sID("useLegacy"), !!a.legacy);
  } else if (a.type === "hueSaturation") {
    t.putBoolean(sID("colorize"), !!a.colorize);
    var hl = new ActionList();
    var h = new ActionDescriptor();
    h.putInteger(sID("hue"), Math.round(num(a.hue, 0)));
    h.putInteger(sID("saturation"), Math.round(num(a.saturation, 0)));
    h.putInteger(sID("lightness"), Math.round(num(a.lightness, 0)));
    hl.putObject(sID("hueSatAdjustmentV2"), h);
    t.putList(sID("adjustment"), hl);
  } else if (a.type === "levels") {
    var ll = new ActionList();
    var chans = [
      ["composite", a],
      ["red", a.red],
      ["green", a.green],
      ["blue", a.blue],
    ];
    for (var c = 0; c < chans.length; c++) {
      var v = chans[c][1];
      if (!v) continue;
      var e = new ActionDescriptor();
      var cr = new ActionReference();
      cr.putEnumerated(sID("channel"), sID("channel"), sID(chans[c][0] === "green" ? "grain" : chans[c][0]));
      e.putReference(sID("channel"), cr);
      var inp = new ActionList();
      inp.putInteger(Math.round(num(v.inputBlack, 0)));
      inp.putInteger(Math.round(num(v.inputWhite, 255)));
      e.putList(sID("input"), inp);
      e.putDouble(sID("gamma"), Math.max(0.1, Math.min(9.99, num(v.gamma, 1))));
      var outp = new ActionList();
      outp.putInteger(Math.round(num(v.outputBlack, 0)));
      outp.putInteger(Math.round(num(v.outputWhite, 255)));
      e.putList(sID("output"), outp);
      ll.putObject(sID("levelsAdjustment"), e);
    }
    t.putList(sID("adjustment"), ll);
  } else if (a.type === "exposure") {
    t.putDouble(sID("exposure"), num(a.exposure, 0));
    t.putDouble(sID("offset"), num(a.offset, 0));
    t.putDouble(sID("gammaCorrection"), num(a.gamma, 1));
  } else if (a.type === "vibrance") {
    t.putInteger(sID("vibrance"), Math.round(num(a.vibrance, 0)));
    t.putInteger(sID("saturation"), Math.round(num(a.saturation, 0)));
  } else if (a.type === "colorBalance") {
    t.putList(sID("shadowLevels"), ints(a.shadows, 3, 0));
    t.putList(sID("midtoneLevels"), ints(a.midtones, 3, 0));
    t.putList(sID("highlightLevels"), ints(a.highlights, 3, 0));
    t.putBoolean(sID("preserveLuminosity"), a.preserveLuminosity !== false);
  } else if (a.type === "photoFilter") {
    t.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(a.rgb || [236, 138, 0]));
    t.putInteger(sID("density"), Math.round(num(a.density, 25)));
    t.putBoolean(sID("preserveLuminosity"), a.preserveLuminosity !== false);
  } else if (a.type === "channelMixer") {
    t.putBoolean(sID("monochromatic"), !!a.monochrome);
    var rows = { red: [a.red, [100, 0, 0, 0]], grain: [a.green, [0, 100, 0, 0]], blue: [a.blue, [0, 0, 100, 0]] };
    if (a.monochrome) rows = { gray: [a.red, [40, 40, 20, 0]] };
    for (var key in rows) {
      var row = rows[key][0] || rows[key][1];
      var mx = new ActionDescriptor();
      mx.putUnitDouble(sID("red"), cID("#Prc"), num(row[0], 0));
      mx.putUnitDouble(sID("grain"), cID("#Prc"), num(row[1], 0));
      mx.putUnitDouble(sID("blue"), cID("#Prc"), num(row[2], 0));
      mx.putUnitDouble(sID("constant"), cID("#Prc"), num(row[3], 0));
      t.putObject(sID(key), sID("channelMatrix"), mx);
    }
  } else if (a.type === "posterize") t.putInteger(sID("levels"), Math.max(2, Math.min(255, Math.round(num(a.levels, 4)))));
  else if (a.type === "threshold") t.putInteger(sID("level"), Math.max(1, Math.min(255, Math.round(num(a.level, 128)))));
  else if (a.type === "selectiveColor") {
    t.putEnumerated(sID("method"), sID("correctionMethod"), sID(a.method === "absolute" ? "absolute" : "relative"));
    var ranges = { reds: "radius", yellows: "yellows", greens: "greens", cyans: "cyans", blues: "blues", magentas: "magentas", whites: "whites", neutrals: "neutrals", blacks: "blacks" };
    var cl = new ActionList();
    for (var rk in ranges) {
      var vals = a[rk];
      if (!vals) continue;
      var cc = new ActionDescriptor();
      cc.putEnumerated(sID("colors"), sID("colors"), sID(ranges[rk]));
      cc.putUnitDouble(sID("cyan"), cID("#Prc"), num(vals[0], 0));
      cc.putUnitDouble(sID("magenta"), cID("#Prc"), num(vals[1], 0));
      cc.putUnitDouble(sID("yellowColor"), cID("#Prc"), num(vals[2], 0));
      cc.putUnitDouble(sID("black"), cID("#Prc"), num(vals[3], 0));
      cl.putObject(sID("colorCorrection"), cc);
    }
    t.putList(sID("colorCorrection"), cl);
  }
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putClass(sID("adjustmentLayer"));
  d.putReference(cID("null"), r);
  var u = new ActionDescriptor();
  if (a.type === "invert") u.putClass(cID("Type"), sID(cls));
  else u.putObject(cID("Type"), sID(cls), t);
  d.putObject(cID("Usng"), sID("adjustmentLayer"), u);
  executeAction(cID("Mk  "), d, DialogModes.NO);
  var id = psTargetLayerId();
  if (n.mask && n.mask.length) addVectorMask(n.mask, n.name);
  return id;
}

// ---- layer styles -----------------------------------------------------------

// SCHEMA effect type -> Photoshop layerEffects key; types Photoshop can stack (several of a kind) use "<key>Multi".
var FX_KEYS = { dropShadow: "dropShadow", innerShadow: "innerShadow", outerGlow: "outerGlow", innerGlow: "innerGlow", bevel: "bevelEmboss", stroke: "frameFX", satin: "chromeFX", colorOverlay: "solidFill", gradientOverlay: "gradientFill" };
var FX_MULTI = { dropShadow: 1, innerShadow: 1, frameFX: 1, solidFill: 1, gradientFill: 1 };

function applyEffects(n) {
  var fx = new ActionDescriptor();
  fx.putUnitDouble(cID("Scl "), cID("#Prc"), 100);
  var groups = {},
    order = [];
  for (var i = 0; i < n.effects.length; i++) {
    var e = n.effects[i];
    var key = FX_KEYS[e.type];
    if (!key) {
      creativelinkWarn('"' + n.name + '": ' + e.type + " is not built in Photoshop");
      continue;
    }
    if (!groups[key]) {
      groups[key] = [];
      order.push(key);
    } else if (!FX_MULTI[key]) {
      creativelinkWarn('"' + n.name + '": only the first ' + e.type + " is kept");
      continue;
    }
    var desc = null;
    try {
      desc = effectDesc(e);
    } catch (err0) {
      creativelinkWarn('"' + n.name + '": ' + e.type + " skipped (" + err0 + ")");
    }
    if (desc) groups[key].push(desc);
  }
  var any = false;
  for (var k = 0; k < order.length; k++) {
    var list = groups[order[k]];
    if (!list.length) continue;
    any = true;
    if (list.length === 1) fx.putObject(sID(order[k]), sID(order[k]), list[0]);
    else {
      var l = new ActionList();
      for (var j = 0; j < list.length; j++) l.putObject(sID(order[k]), list[j]);
      fx.putList(sID(order[k] + "Multi"), l);
    }
  }
  if (!any) return;
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(cID("Prpr"), cID("Lefx"));
  r.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  d.putReference(cID("null"), r);
  d.putObject(cID("T   "), cID("Lefx"), fx);
  try {
    executeAction(cID("setd"), d, DialogModes.NO);
  } catch (err) {
    creativelinkWarn('"' + n.name + '": could not add layer style (' + err + ")");
  }
}

function fxBase(e, dfltBlend, dfltOpacity) {
  var s = new ActionDescriptor();
  s.putBoolean(sID("enabled"), true);
  s.putBoolean(sID("present"), true);
  s.putBoolean(sID("showInDialog"), true);
  s.putEnumerated(cID("Md  "), cID("BlnM"), sID(psBlendID(e.blendMode || dfltBlend)));
  s.putUnitDouble(cID("Opct"), cID("#Prc"), (typeof e.opacity === "number" ? e.opacity : dfltOpacity) * 100);
  return s;
}

function fxNum(v, dflt, lo, hi) {
  var x = typeof v === "number" && isFinite(v) ? v : dflt;
  return Math.max(lo, Math.min(hi, x));
}

// Layer bounds without effects of the targeted layer, in model units.
function targetBounds() {
  var r = new ActionReference();
  r.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  var d = executeActionGet(r);
  var b = d.getObjectValue(sID(d.hasKey(sID("boundsNoEffects")) ? "boundsNoEffects" : "bounds"));
  return [b.getUnitDoubleValue(sID("left")) / B.k, b.getUnitDoubleValue(sID("top")) / B.k, b.getUnitDoubleValue(sID("right")) / B.k, b.getUnitDoubleValue(sID("bottom")) / B.k];
}

function effectDesc(e) {
  if (e.type === "dropShadow" || e.type === "innerShadow") return shadowDesc(e);
  var s;
  if (e.type === "outerGlow" || e.type === "innerGlow") {
    s = fxBase(e, e.type === "outerGlow" ? "screen" : "screen", 0.75);
    if (e.gradient && e.gradient.type === "gradient" && e.gradient.stops) s.putObject(sID("gradient"), sID("gradientClassEvent"), gradStops(e.gradient.stops));
    else s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(e.rgb || [255, 255, 190]));
    s.putEnumerated(sID("glowTechnique"), sID("matteTechnique"), sID(e.technique === "precise" ? "preciseMatte" : "softMatte"));
    s.putUnitDouble(sID("chokeMatte"), cID("#Pxl"), fxNum(e.type === "outerGlow" ? e.spread : e.choke, 0, 0, 100));
    s.putUnitDouble(sID("blur"), cID("#Pxl"), fxNum(px(e.size || 0), 0, 0, 250));
    s.putUnitDouble(sID("noise"), cID("#Prc"), fxNum(e.noise, 0, 0, 100));
    s.putUnitDouble(sID("shadingNoise"), cID("#Prc"), fxNum(e.jitter, 0, 0, 100));
    s.putUnitDouble(sID("inputRange"), cID("#Prc"), fxNum(e.range, 50, 1, 100));
    s.putBoolean(sID("antiAlias"), false);
    if (e.type === "innerGlow") s.putEnumerated(sID("innerGlowSource"), sID("innerGlowSourceType"), sID(e.source === "center" ? "centerGlow" : "edgeGlow"));
    return s;
  }
  if (e.type === "bevel") {
    s = new ActionDescriptor();
    s.putBoolean(sID("enabled"), true);
    s.putBoolean(sID("present"), true);
    s.putBoolean(sID("showInDialog"), true);
    var styles = { innerBevel: 1, outerBevel: 1, emboss: 1, pillowEmboss: 1, strokeEmboss: 1 };
    var tech = { smooth: "softMatte", chiselHard: "preciseMatte", chiselSoft: "slopeLimitMatte" };
    s.putEnumerated(sID("bevelStyle"), sID("bevelEmbossStyle"), sID(styles[e.style] ? e.style : "innerBevel"));
    s.putEnumerated(sID("bevelTechnique"), sID("bevelTechnique"), sID(tech[e.technique] || "softMatte"));
    s.putUnitDouble(sID("strengthRatio"), cID("#Prc"), fxNum(e.depth, 100, 1, 1000));
    s.putEnumerated(sID("bevelDirection"), sID("bevelEmbossStampStyle"), sID(e.direction === "down" ? "stampOut" : "stampIn"));
    s.putUnitDouble(sID("blur"), cID("#Pxl"), fxNum(px(e.size || 0), 5, 0, 250));
    s.putUnitDouble(sID("softness"), cID("#Pxl"), fxNum(px(e.soften || 0), 0, 0, 16));
    s.putBoolean(sID("useGlobalAngle"), false);
    s.putUnitDouble(sID("localLightingAngle"), cID("#Ang"), fxNum(e.angle, 120, -360, 360));
    s.putUnitDouble(sID("localLightingAltitude"), cID("#Ang"), fxNum(e.altitude, 30, 0, 90));
    var hi = e.highlight || {},
      sh = e.shadow || {};
    s.putEnumerated(sID("highlightMode"), cID("BlnM"), sID(psBlendID(hi.blendMode || "screen")));
    s.putObject(sID("highlightColor"), cID("RGBC"), psRgbDesc(hi.rgb || [255, 255, 255]));
    s.putUnitDouble(sID("highlightOpacity"), cID("#Prc"), fxNum(hi.opacity, 0.75, 0, 1) * 100);
    s.putEnumerated(sID("shadowMode"), cID("BlnM"), sID(psBlendID(sh.blendMode || "multiply")));
    s.putObject(sID("shadowColor"), cID("RGBC"), psRgbDesc(sh.rgb || [0, 0, 0]));
    s.putUnitDouble(sID("shadowOpacity"), cID("#Prc"), fxNum(sh.opacity, 0.75, 0, 1) * 100);
    return s;
  }
  if (e.type === "stroke") {
    s = fxBase(e, "normal", 1);
    var pos = { outside: "outsetFrame", inside: "insetFrame", center: "centeredFrame" };
    s.putEnumerated(sID("style"), sID("frameStyle"), sID(pos[e.position] || "outsetFrame"));
    s.putUnitDouble(sID("size"), cID("#Pxl"), fxNum(px(e.size || 0), 1, 1, 250));
    if (e.paint && e.paint.type === "gradient") {
      s.putEnumerated(sID("paintType"), sID("frameFill"), sID("gradientFill"));
      putGradientGeometry(s, e.paint, null);
    } else {
      s.putEnumerated(sID("paintType"), sID("frameFill"), sID("solidColor"));
      s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(e.rgb || (e.paint && e.paint.rgb) || [0, 0, 0]));
    }
    return s;
  }
  if (e.type === "satin") {
    s = fxBase(e, "multiply", 0.5);
    s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(e.rgb || [0, 0, 0]));
    s.putBoolean(sID("antiAlias"), false);
    s.putBoolean(sID("invert"), e.invert !== false);
    s.putUnitDouble(sID("localLightingAngle"), cID("#Ang"), fxNum(e.angle, 19, -360, 360));
    s.putUnitDouble(sID("distance"), cID("#Pxl"), fxNum(px(e.distance || 0), 11, 1, 250));
    s.putUnitDouble(sID("blur"), cID("#Pxl"), fxNum(px(e.size || 0), 14, 0, 250));
    return s;
  }
  if (e.type === "colorOverlay") {
    s = fxBase(e, "normal", 1);
    s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(e.rgb || [255, 0, 0]));
    return s;
  }
  if (e.type === "gradientOverlay") {
    if (!e.paint || e.paint.type !== "gradient" || !e.paint.stops) return null;
    s = fxBase(e, "normal", 1);
    putGradientGeometry(s, e.paint, e);
    return s;
  }
  return null;
}

// Gradient of a Gradient Overlay or gradient Stroke style. With Photoshop's own style/angle/scale/offset (from
// Photoshop's reader) those are used; otherwise they come from the paint's start/end over the layer's bounds
// (text `fills`, other apps).
function putGradientGeometry(s, paint, e) {
  if (e && e.style) {
    var styles = { linear: 1, radial: 1, angle: 1, reflected: 1, diamond: 1 };
    s.putObject(sID("gradient"), sID("gradientClassEvent"), gradStops(paint.stops));
    s.putUnitDouble(cID("Angl"), cID("#Ang"), fxNum(e.angle, 90, -360, 360));
    s.putEnumerated(cID("Type"), sID("gradientType"), sID(styles[e.style] ? e.style : "linear"));
    s.putBoolean(sID("reverse"), !!e.reverse);
    s.putBoolean(sID("align"), e.align !== false);
    s.putUnitDouble(cID("Scl "), cID("#Prc"), fxNum(e.scale, 100, 10, 1000));
    var o = new ActionDescriptor();
    o.putUnitDouble(cID("Hrzn"), cID("#Prc"), (e.offset && e.offset[0]) || 0);
    o.putUnitDouble(cID("Vrtc"), cID("#Prc"), (e.offset && e.offset[1]) || 0);
    s.putObject(sID("offset"), cID("Pnt "), o);
    return;
  }
  var g = gradientDesc(paint, targetBounds());
  var keys = [cID("Angl"), cID("Type"), cID("Scl "), cID("Ofst"), cID("Grad"), cID("Dthr")];
  for (var i = 0; i < keys.length; i++) {
    if (!g.hasKey(keys[i])) continue;
    var t = g.getType(keys[i]);
    if (t === DescValueType.UNITDOUBLE) s.putUnitDouble(keys[i], g.getUnitDoubleType(keys[i]), g.getUnitDoubleValue(keys[i]));
    else if (t === DescValueType.ENUMERATEDTYPE) s.putEnumerated(keys[i], g.getEnumerationType(keys[i]), g.getEnumerationValue(keys[i]));
    else if (t === DescValueType.OBJECTTYPE) s.putObject(keys[i], g.getObjectType(keys[i]), g.getObjectValue(keys[i]));
    else if (t === DescValueType.BOOLEANTYPE) s.putBoolean(keys[i], g.getBoolean(keys[i]));
  }
  s.putBoolean(sID("align"), true);
}

// Offset (x, y) -> Photoshop light angle + distance; spread (px) -> spread/choke in percent of the size.
function shadowDesc(e) {
  var s = new ActionDescriptor();
  s.putBoolean(cID("enab"), true);
  s.putBoolean(sID("present"), true);
  s.putBoolean(sID("showInDialog"), true);
  s.putEnumerated(cID("Md  "), cID("BlnM"), sID(psBlendID(e.blendMode || "multiply")));
  s.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(e.rgb || [0, 0, 0]));
  s.putUnitDouble(cID("Opct"), cID("#Prc"), (typeof e.opacity === "number" ? e.opacity : 0.75) * 100);
  s.putBoolean(cID("uglg"), false);
  var dx = px(e.x || 0),
    dy = px(e.y || 0);
  var dist = Math.sqrt(dx * dx + dy * dy);
  s.putUnitDouble(cID("lagl"), cID("#Ang"), dist > 0.001 ? (Math.atan2(dy, -dx) * 180) / Math.PI : 90);
  s.putUnitDouble(cID("Dstn"), cID("#Pxl"), Math.min(30000, dist));
  var blur = Math.min(250, px(e.blur || 0));
  s.putUnitDouble(cID("Ckmt"), cID("#Pxl"), blur > 0 ? Math.max(0, Math.min(100, (px(e.spread || 0) / blur) * 100)) : 0);
  s.putUnitDouble(cID("blur"), cID("#Pxl"), blur);
  s.putUnitDouble(cID("Nose"), cID("#Prc"), fxNum(e.noise, 0, 0, 100));
  s.putBoolean(cID("AntA"), false);
  if (e.type === "dropShadow") s.putBoolean(sID("layerConceals"), true);
  return s;
}

// ---- groups -----------------------------------------------------------------

function buildGroup(n) {
  var kids = [];
  for (var c = 0; c < n.children.length; c++) if (n.children[c]._id) kids.push(n.children[c]._id);
  if (!kids.length) return null;
  psSelectLayer(kids[0]);
  for (var i = 1; i < kids.length; i++) psSelectLayer(kids[i], true);
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putClass(sID("layerSection"));
  d.putReference(cID("null"), r);
  d.putReference(cID("From"), psTargetLayerRef());
  executeAction(cID("Mk  "), d, DialogModes.NO);
  var gid = psTargetLayerId();
  if (n.mask && n.mask.length) addVectorMask(n.mask, n.name);
  if (n._matte) matteMask(n._matte, gid, n.name);
  return gid;
}

// ---- shapes -----------------------------------------------------------------

var OPS = null;
function shapeOp(op) {
  if (!OPS) OPS = { add: ShapeOperation.SHAPEADD, subtract: ShapeOperation.SHAPESUBTRACT, xor: ShapeOperation.SHAPEXOR, intersect: ShapeOperation.SHAPEINTERSECT };
  return OPS[op] || ShapeOperation.SHAPEADD;
}

function addDomPath(subpaths) {
  var infos = [];
  for (var s = 0; s < subpaths.length; s++) {
    var sp = subpaths[s];
    if (!sp.points || sp.points.length < 2) continue;
    var pts = [];
    for (var i = 0; i < sp.points.length; i++) {
      var p = sp.points[i];
      var info = new PathPointInfo();
      var smooth = isSmooth(p);
      info.kind = smooth ? PointKind.SMOOTHPOINT : PointKind.CORNERPOINT;
      info.anchor = [dom(p[0]), dom(p[1])];
      // Photoshop's DOM leftDirection is the outgoing handle (Illustrator's is incoming)
      info.leftDirection = [dom(p[4]), dom(p[5])];
      info.rightDirection = [dom(p[2]), dom(p[3])];
      pts.push(info);
    }
    var sub = new SubPathInfo();
    sub.closed = !!sp.closed;
    sub.operation = shapeOp(s === 0 ? "add" : sp.op);
    sub.entireSubPath = pts;
    infos.push(sub);
  }
  if (!infos.length) return null;
  return B.doc.pathItems.add("creativelink-temp-" + new Date().getTime(), infos);
}

function isSmooth(p) {
  var ax = p[2] - p[0],
    ay = p[3] - p[1],
    bx = p[4] - p[0],
    by = p[5] - p[1];
  var la = Math.sqrt(ax * ax + ay * ay),
    lb = Math.sqrt(bx * bx + by * by);
  if (la < 0.01 || lb < 0.01) return false;
  return Math.abs((ax * by - ay * bx) / (la * lb)) < 0.01 && ax * bx + ay * by < 0;
}

// The outline of a rect/ellipse hint (model units), rotated about the box centre; radii TL, TR, BR, BL.
function hintSubpath(h) {
  var K = 0.5522847498;
  var x = h.x,
    y = h.y,
    w = h.width,
    hh = h.height,
    pts;
  if (h.type === "ellipse") {
    var rx = w / 2,
      ry = hh / 2,
      cx0 = x + rx,
      cy0 = y + ry;
    pts = [
      [cx0, y, cx0 - K * rx, y, cx0 + K * rx, y],
      [x + w, cy0, x + w, cy0 - K * ry, x + w, cy0 + K * ry],
      [cx0, y + hh, cx0 + K * rx, y + hh, cx0 - K * rx, y + hh],
      [x, cy0, x, cy0 + K * ry, x, cy0 - K * ry],
    ];
  } else {
    var r = liveRadii(h);
    var tl = r[0],
      tr = r[1],
      br = r[2],
      bl = r[3];
    pts = [
      [x + tl, y, x + tl - K * tl, y, x + tl, y],
      [x + w - tr, y, x + w - tr, y, x + w - tr + K * tr, y],
      [x + w, y + tr, x + w, y + tr - K * tr, x + w, y + tr],
      [x + w, y + hh - br, x + w, y + hh - br, x + w, y + hh - br + K * br],
      [x + w - br, y + hh, x + w - br + K * br, y + hh, x + w - br, y + hh],
      [x + bl, y + hh, x + bl, y + hh, x + bl - K * bl, y + hh],
      [x, y + hh - bl, x, y + hh - bl + K * bl, x, y + hh - bl],
      [x, y + tl, x, y + tl, x, y + tl - K * tl],
    ];
  }
  var a = ((h.rotation || 0) * Math.PI) / 180,
    c = Math.cos(a),
    sn = Math.sin(a);
  var cx = x + w / 2,
    cy = y + hh / 2;
  for (var i = 0; i < pts.length; i++)
    for (var j = 0; j < 6; j += 2) {
      var dx = pts[i][j] - cx,
        dy = pts[i][j + 1] - cy;
      pts[i][j] = cx + dx * c - dy * sn;
      pts[i][j + 1] = cy + dx * sn + dy * c;
    }
  return { closed: true, op: "add", points: pts };
}

function liveRadii(h) {
  var r = h.radius;
  if (typeof r === "number") r = [r, r, r, r];
  if (!r || r.length !== 4) r = [0, 0, 0, 0];
  var lim = Math.min(h.width, h.height) / 2;
  var out = [];
  for (var i = 0; i < 4; i++) out.push(Math.max(0, Math.min(lim, typeof r[i] === "number" ? r[i] : 0)));
  return out;
}

// A rect/ellipse hint that matches the subpaths (bounds within about a unit), else null (SCHEMA shape `hint`).
function liveHint(n) {
  var h = n.hint;
  if (!h || (h.type !== "rect" && h.type !== "ellipse")) return null;
  if (!n.subpaths || n.subpaths.length !== 1 || !n.subpaths[0].closed) return null;
  if (!(h.width > 0 && h.height > 0)) return null;
  var hb = creativelinkPathBounds([hintSubpath(h)]),
    pb = creativelinkPathBounds(n.subpaths);
  var tol = Math.max(1, 0.01 * Math.max(h.width, h.height));
  for (var j = 0; j < 4; j++) if (Math.abs(hb[j] - pb[j]) > tol) return null;
  return h;
}

// After splitShape: at most one fill and one stroke; a fill with opacity/blend only when there's no stroke.
function buildShape(n) {
  var fill = (n.fills || [])[0] || null;
  var stroke = (n.strokes || [])[0] || null;
  if (fill && creativelinkPaintOpacity(fill) < 0.999) n._fillOpacity = creativelinkPaintOpacity(fill);
  if (fill && creativelinkPaintBlend(fill) !== "normal") n._blend = creativelinkPaintBlend(fill);
  var hint = liveHint(n);
  if (hint) {
    try {
      return buildLiveShape(n, hint, fill, stroke);
    } catch (e) {
      creativelinkWarn('"' + n.name + '": live ' + hint.type + " failed (" + e + "); built as a path");
    }
  }
  var path = addDomPath(n.subpaths);
  if (!path) return null;
  try {
    var bounds = creativelinkPathBounds(n.subpaths); // model units
    var m = new ActionDescriptor();
    var cr = new ActionReference();
    cr.putClass(sID("contentLayer"));
    m.putReference(cID("null"), cr);
    var using = new ActionDescriptor();
    using.putObject(cID("Type"), fill && fill.type === "gradient" ? sID("gradientLayer") : sID("solidColorLayer"), fillContent(fill, bounds));
    using.putObject(sID("strokeStyle"), sID("strokeStyle"), strokeDesc(stroke, !!fill, bounds));
    m.putObject(cID("Usng"), sID("contentLayer"), using);
    executeAction(cID("Mk  "), m, DialogModes.NO);
    return psTargetLayerId();
  } finally {
    path.remove();
  }
}

// A live rectangle (corner radii) or ellipse: Photoshop's own shape, rotated about its centre afterwards.
function buildLiveShape(n, h, fill, stroke) {
  var bounds = creativelinkPathBounds(n.subpaths);
  var s = new ActionDescriptor();
  s.putInteger(sID("unitValueQuadVersion"), 1);
  s.putUnitDouble(cID("Top "), cID("#Pxl"), px(h.y));
  s.putUnitDouble(cID("Left"), cID("#Pxl"), px(h.x));
  s.putUnitDouble(cID("Btom"), cID("#Pxl"), px(h.y + h.height));
  s.putUnitDouble(cID("Rght"), cID("#Pxl"), px(h.x + h.width));
  if (h.type === "rect") {
    var r = liveRadii(h);
    s.putUnitDouble(sID("topLeft"), cID("#Pxl"), px(r[0]));
    s.putUnitDouble(sID("topRight"), cID("#Pxl"), px(r[1]));
    s.putUnitDouble(sID("bottomRight"), cID("#Pxl"), px(r[2]));
    s.putUnitDouble(sID("bottomLeft"), cID("#Pxl"), px(r[3]));
  }
  var m = new ActionDescriptor();
  var cr = new ActionReference();
  cr.putClass(sID("contentLayer"));
  m.putReference(cID("null"), cr);
  var using = new ActionDescriptor();
  using.putObject(cID("Type"), fill && fill.type === "gradient" ? sID("gradientLayer") : sID("solidColorLayer"), fillContent(fill, bounds));
  using.putObject(cID("Shp "), sID(h.type === "ellipse" ? "ellipse" : "rectangle"), s);
  using.putObject(sID("strokeStyle"), sID("strokeStyle"), strokeDesc(stroke, !!fill, bounds));
  m.putObject(cID("Usng"), sID("contentLayer"), using);
  executeAction(cID("Mk  "), m, DialogModes.NO);
  var id = psTargetLayerId();
  if (h.rotation && Math.abs(h.rotation) > 0.01) {
    rotateTarget(h.rotation, px(h.x + h.width / 2), px(h.y + h.height / 2));
    // gradients are laid out on the layer's bounds: set them again for the rotated bounds
    if (fill && fill.type === "gradient") setContent(sID("gradientLayer"), fillContent(fill, bounds));
    if (stroke && stroke.paint && stroke.paint.type === "gradient") {
      var sd = new ActionDescriptor();
      sd.putObject(sID("strokeStyle"), sID("strokeStyle"), strokeDesc(stroke, !!fill, bounds));
      setContent(sID("contentLayer"), sd);
    }
  }
  return id;
}

function fillContent(fill, bounds) {
  if (fill && fill.type === "gradient") return gradientDesc(fill, bounds);
  var solid = new ActionDescriptor();
  solid.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(fill && fill.rgb ? fill.rgb : [0, 0, 0]));
  return solid;
}

function setContent(cls, desc) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putEnumerated(sID("contentLayer"), cID("Ordn"), cID("Trgt"));
  d.putReference(cID("null"), r);
  d.putObject(cID("T   "), cls, desc);
  executeAction(cID("setd"), d, DialogModes.NO);
}

function strokeDesc(stroke, fillEnabled, bounds) {
  var s = new ActionDescriptor();
  s.putInteger(sID("strokeStyleVersion"), 2);
  s.putBoolean(sID("strokeEnabled"), !!stroke);
  s.putBoolean(sID("fillEnabled"), fillEnabled);
  if (!stroke) return s;
  var caps = { butt: "strokeStyleButtCap", round: "strokeStyleRoundCap", square: "strokeStyleSquareCap" };
  var joins = { miter: "strokeStyleMiterJoin", round: "strokeStyleRoundJoin", bevel: "strokeStyleBevelJoin" };
  var aligns = { center: "strokeStyleAlignCenter", inside: "strokeStyleAlignInside", outside: "strokeStyleAlignOutside" };
  s.putUnitDouble(sID("strokeStyleLineWidth"), cID("#Pxl"), px(stroke.width));
  s.putEnumerated(sID("strokeStyleLineCapType"), sID("strokeStyleLineCapType"), sID(caps[stroke.cap] || caps.butt));
  s.putEnumerated(sID("strokeStyleLineJoinType"), sID("strokeStyleLineJoinType"), sID(joins[stroke.join] || joins.miter));
  s.putEnumerated(sID("strokeStyleLineAlignment"), sID("strokeStyleLineAlignment"), sID(aligns[stroke.align] || aligns.center));
  s.putDouble(sID("strokeStyleMiterLimit"), stroke.miterLimit || 4);
  s.putBoolean(sID("strokeStyleScaleLock"), false);
  s.putBoolean(sID("strokeStyleStrokeAdjust"), false);
  var dashes = new ActionList();
  if (stroke.dashes && stroke.dashes.length && stroke.width > 0) {
    // Photoshop dash lengths are multiples of the stroke width.
    for (var i = 0; i < stroke.dashes.length; i++) dashes.putUnitDouble(cID("#Nne"), stroke.dashes[i] / stroke.width);
    s.putUnitDouble(sID("strokeStyleLineDashOffset"), cID("#Pnt"), (stroke.dashOffset || 0) / stroke.width);
  }
  s.putList(sID("strokeStyleLineDashSet"), dashes);
  var paint = stroke.paint;
  s.putEnumerated(sID("strokeStyleBlendMode"), cID("BlnM"), sID(psBlendID(creativelinkPaintBlend(paint))));
  s.putUnitDouble(sID("strokeStyleOpacity"), cID("#Prc"), creativelinkPaintOpacity(paint) * 100);
  if (paint && paint.type === "gradient") s.putObject(sID("strokeStyleContent"), sID("gradientLayer"), gradientDesc(paint, bounds));
  else {
    var c = new ActionDescriptor();
    c.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(paint && paint.rgb ? paint.rgb : [0, 0, 0]));
    s.putObject(sID("strokeStyleContent"), sID("solidColorLayer"), c);
  }
  s.putDouble(sID("strokeStyleResolution"), B.res);
  return s;
}

// Map a start/end gradient vector onto Photoshop's angle/scale/offset (relative to layer bounds).
function gradientDesc(g, b) {
  var w = Math.max(0.001, b[2] - b[0]),
    h = Math.max(0.001, b[3] - b[1]);
  var cx = (b[0] + b[2]) / 2,
    cy = (b[1] + b[3]) / 2;
  var dx = g.end[0] - g.start[0],
    dy = g.end[1] - g.start[1];
  var dist = Math.sqrt(dx * dx + dy * dy);
  var theta = Math.atan2(dy, dx);
  var c = Math.abs(Math.cos(theta)),
    s = Math.abs(Math.sin(theta));
  var fit = Infinity;
  if (c > 1e-6) fit = w / c;
  if (s > 1e-6) fit = Math.min(fit, h / s);
  var radial = g.gradient === "radial";
  var scale = (dist / fit) * (radial ? 2 : 1);
  var center = radial ? g.start : [(g.start[0] + g.end[0]) / 2, (g.start[1] + g.end[1]) / 2];

  var d = new ActionDescriptor();
  d.putUnitDouble(cID("Angl"), cID("#Ang"), (-theta * 180) / Math.PI);
  d.putEnumerated(cID("Type"), cID("GrdT"), radial ? cID("Rdl ") : cID("Lnr "));
  d.putBoolean(cID("Dthr"), true);
  d.putBoolean(cID("Algn"), true);
  d.putUnitDouble(cID("Scl "), cID("#Prc"), Math.max(10, Math.min(1000, scale * 100)));
  var o = new ActionDescriptor();
  o.putUnitDouble(cID("Hrzn"), cID("#Prc"), ((center[0] - cx) / w) * 100);
  o.putUnitDouble(cID("Vrtc"), cID("#Prc"), ((center[1] - cy) / h) * 100);
  d.putObject(cID("Ofst"), cID("Pnt "), o);

  d.putObject(cID("Grad"), cID("Grdn"), gradStops(g.stops));
  return d;
}

// Photoshop gradient (custom stops) from SCHEMA stops.
function gradStops(stops) {
  var grad = new ActionDescriptor();
  grad.putString(cID("Nm  "), "CreativeLink");
  grad.putEnumerated(cID("GrdF"), cID("GrdF"), cID("CstS"));
  grad.putDouble(cID("Intr"), 4096);
  var colors = new ActionList(),
    alphas = new ActionList();
  for (var i = 0; i < stops.length; i++) {
    var st = stops[i];
    var cs = new ActionDescriptor();
    cs.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(st.rgb));
    cs.putEnumerated(cID("Type"), cID("Clry"), cID("UsrS"));
    cs.putInteger(cID("Lctn"), Math.round(st.at * 4096));
    cs.putInteger(cID("Mdpn"), Math.round((st.mid === undefined ? 0.5 : st.mid) * 100));
    colors.putObject(cID("Clrt"), cs);
    var ts = new ActionDescriptor();
    ts.putUnitDouble(cID("Opct"), cID("#Prc"), (st.opacity === undefined ? 1 : st.opacity) * 100);
    ts.putInteger(cID("Lctn"), Math.round(st.at * 4096));
    ts.putInteger(cID("Mdpn"), 50);
    alphas.putObject(cID("TrnS"), ts);
  }
  grad.putList(cID("Clrs"), colors);
  grad.putList(cID("Trns"), alphas);
  return grad;
}

// ---- text -------------------------------------------------------------------

function fontExists(name) {
  try {
    var f = app.fonts.getByName(name);
    return !!f && f.postScriptName === name;
  } catch (e) {
    return false;
  }
}

// PostScript name if installed, else family + style ("Inter" + "Semi Bold" -> "Inter-SemiBold"), else as is.
function resolveFont(run) {
  var key = run.font + "|" + run.family + "|" + run.style;
  if (B.fonts[key] !== undefined) return B.fonts[key];
  var name = run.font || "MyriadPro-Regular";
  if (creativelinkFontAxes(name)) {
    // A variable-font instance: Photoshop finds the family from the name's prefix and the axes come from
    // fontDesignAxes (checkAxes warns if that didn't work).
    B.fonts[key] = name;
    return name;
  }
  if (!fontExists(name)) {
    var alt = run.family ? run.family.replace(/\s+/g, "") + (run.style ? "-" + run.style.replace(/\s+/g, "") : "") : null;
    if (alt && fontExists(alt)) {
      creativelinkWarn("Font " + name + " is not installed in Photoshop; using " + alt);
      name = alt;
    } else creativelinkWarn("Font " + name + " is not installed in Photoshop");
  }
  B.fonts[key] = name;
  return name;
}

// Warns when a variable-font instance didn't come out as asked (no design vector sent, or a missing font).
function checkAxes(runs) {
  var want = [];
  for (var i = 0; i < runs.length; i++) if (creativelinkFontAxes(runs[i].font)) want.push(runs[i]);
  if (!want.length) return;
  var got = [];
  try {
    var ref = new ActionReference();
    ref.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
    var list = executeActionGet(ref).getObjectValue(sID("textKey")).getList(sID("textStyleRange"));
    for (var k = 0; k < list.count; k++) {
      var r = list.getObjectValue(k);
      got.push({ from: r.getInteger(sID("from")), font: r.getObjectValue(sID("textStyle")).getString(sID("fontPostScriptName")) });
    }
  } catch (e) {
    return;
  }
  for (var w = 0; w < want.length; w++) {
    var run = want[w],
      a = creativelinkFontAxes(run.font),
      ok = false;
    for (var g = 0; g < got.length; g++) {
      if (got[g].from > run.from) break;
      var b = creativelinkFontAxes(got[g].font);
      ok = !!b && got[g].font.split("_")[0] === run.font.split("_")[0];
      if (ok) for (var tag in a) if (a.hasOwnProperty(tag) && b.hasOwnProperty(tag) && Math.abs(a[tag] - b[tag]) > 0.01) ok = false;
    }
    if (!ok && !B.fonts["~axes " + run.font]) {
      B.fonts["~axes " + run.font] = true;
      creativelinkWarn("Photoshop couldn't set the variable font instance " + run.font + (run.axisVector ? " (is the font installed?)" : " (the source sent no design vector)") + ".");
    }
  }
}

function buildText(n) {
  var docW = B.doc.width.as("px"),
    docH = B.doc.height.as("px");
  var area = n.frame.type === "area";
  var ax = px(n.frame.x),
    ay = px(n.frame.y);
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putClass(cID("TxLr"));
  d.putReference(cID("null"), r);
  var t = new ActionDescriptor();
  t.putString(cID("Txt "), n.text);
  var click = new ActionDescriptor();
  click.putUnitDouble(cID("Hrzn"), cID("#Prc"), (ax / docW) * 100);
  click.putUnitDouble(cID("Vrtc"), cID("#Prc"), (ay / docH) * 100);
  t.putObject(cID("TxtC"), cID("Pnt "), click);

  // Photoshop type sizes are points at the document resolution.
  var ptScale = (B.k * 72) / B.res;
  var baselines = { superscript: "superScript", subscript: "subScript" };
  var ranges = new ActionList();
  for (var i = 0; i < n.runs.length; i++) {
    var run = n.runs[i];
    var range = new ActionDescriptor();
    range.putInteger(cID("From"), run.from);
    range.putInteger(cID("T   "), run.to);
    var st = new ActionDescriptor();
    st.putString(sID("fontPostScriptName"), resolveFont(run));
    if (run.axisVector && run.axisVector.length && creativelinkFontAxes(run.font)) {
      var axl = new ActionList();
      for (var av = 0; av < run.axisVector.length; av++) {
        var ad = new ActionDescriptor();
        ad.putDouble(sID("fontDesignAxesVectors"), run.axisVector[av]);
        axl.putObject(sID("fontDesignAxes"), ad);
      }
      st.putList(sID("fontDesignAxes"), axl);
    }
    st.putUnitDouble(cID("Sz  "), cID("#Pnt"), run.size * ptScale);
    st.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(run.rgb || [0, 0, 0]));
    st.putInteger(cID("Trck"), Math.round(run.tracking || 0));
    if (run.leading) {
      st.putBoolean(sID("autoLeading"), false);
      st.putUnitDouble(cID("Ldng"), cID("#Pnt"), run.leading * ptScale);
    } else st.putBoolean(sID("autoLeading"), true);
    if (run.baselineShift) st.putUnitDouble(cID("Bsln"), cID("#Pnt"), run.baselineShift * ptScale);
    if (run.hScale && run.hScale !== 100) st.putDouble(cID("HrzS"), run.hScale);
    if (run.vScale && run.vScale !== 100) st.putDouble(cID("VrtS"), run.vScale);
    if (run.caps === "allCaps" || run.caps === "smallCaps") st.putEnumerated(sID("fontCaps"), sID("fontCaps"), sID(run.caps));
    if (baselines[run.baseline]) st.putEnumerated(sID("baseline"), sID("baseline"), sID(baselines[run.baseline]));
    if (run.underline) st.putEnumerated(sID("underline"), sID("underline"), sID("underlineOnRightInVertical"));
    if (run.strike) st.putEnumerated(sID("strikethrough"), sID("strikethrough"), sID("xHeightStrikethroughOn"));
    if (run.kerning === "optical") st.putEnumerated(sID("autoKern"), sID("autoKern"), sID("opticalKern"));
    else if (run.kerning === "none") st.putEnumerated(sID("autoKern"), sID("autoKern"), sID("manual"));
    range.putObject(cID("TxtS"), cID("TxtS"), st);
    ranges.putObject(cID("Txtt"), range);
  }
  t.putList(cID("Txtt"), ranges);
  // manual kerning: one range per run (kerning after each of its characters)
  var kl = new ActionList(),
    anyKern = false;
  for (var kr = 0; kr < n.runs.length; kr++) {
    var kv = Math.round(n.runs[kr].kern || 0);
    if (!kv || n.runs[kr].to <= n.runs[kr].from) continue;
    var ke = new ActionDescriptor();
    ke.putInteger(cID("From"), n.runs[kr].from);
    ke.putInteger(cID("T   "), n.runs[kr].to);
    ke.putInteger(sID("kerning"), kv);
    kl.putObject(sID("kerningRange"), ke);
    anyKern = true;
  }
  if (anyKern) t.putList(sID("kerningRange"), kl);

  var paras = new ActionList();
  var pr = new ActionDescriptor();
  pr.putInteger(cID("From"), 0);
  pr.putInteger(cID("T   "), n.text.length + 1);
  var ps = new ActionDescriptor();
  ps.putEnumerated(cID("Algn"), cID("Alg "), sID(n.align || "left"));
  if (n.direction === "rtl") ps.putEnumerated(sID("directionType"), sID("directionType"), sID("dirRightToLeft"));
  pr.putObject(sID("paragraphStyle"), sID("paragraphStyle"), ps);
  paras.putObject(sID("paragraphStyleRange"), pr);
  t.putList(sID("paragraphStyleRange"), paras);

  d.putObject(cID("Usng"), cID("TxLr"), t);
  executeAction(cID("Mk  "), d, DialogModes.NO);
  var id = psTargetLayerId();
  checkAxes(n.runs);

  if (area) {
    var ti = B.doc.activeLayer.textItem;
    ti.kind = TextType.PARAGRAPHTEXT;
    setBoxSize(ti, id, px(n.frame.width), px(n.frame.height));
    ti.position = [new UnitValue(ax, "px"), new UnitValue(ay, "px")];
  }
  // point text turns about its anchor, area text about the centre of its box
  if (n.rotation && Math.abs(n.rotation) > 0.01) {
    if (area) rotateTarget(n.rotation, ax + px(n.frame.width) / 2, ay + px(n.frame.height) / 2);
    else rotateTarget(n.rotation, ax, ay);
  }
  return id;
}

// Paragraph box size in px. The DOM takes textItem.width/height in points at the document resolution even when
// given px (a 480 px box at 300 ppi comes out 2000 px wide), so measure the stored box and correct.
function setBoxSize(ti, id, wpx, hpx) {
  ti.width = new UnitValue(wpx, "px");
  ti.height = new UnitValue(hpx, "px");
  try {
    var bb = psGetLayer(id).getObjectValue(sID("textKey")).getList(sID("textShape")).getObjectValue(0).getObjectValue(sID("bounds"));
    var w = bb.getUnitDoubleValue(sID("right")) - bb.getUnitDoubleValue(sID("left")),
      h = bb.getUnitDoubleValue(sID("bottom")) - bb.getUnitDoubleValue(sID("top"));
    var wantW = (wpx * 72) / B.res,
      wantH = (hpx * 72) / B.res; // the stored box is in points
    if (w > 0 && h > 0 && (Math.abs(w - wantW) > 0.05 || Math.abs(h - wantH) > 0.05)) {
      ti.width = new UnitValue((wpx * wantW) / w, "px");
      ti.height = new UnitValue((hpx * wantH) / h, "px");
    }
  } catch (e) {}
}

function rotateTarget(angle, x, y) {
  var d = new ActionDescriptor();
  d.putReference(cID("null"), psTargetLayerRef());
  d.putEnumerated(cID("FTcs"), cID("QCSt"), cID("Qcsi"));
  d.putObject(cID("Pstn"), cID("Pnt "), psPoint(x, y));
  d.putUnitDouble(cID("Angl"), cID("#Ang"), angle);
  executeAction(cID("Trnf"), d, DialogModes.NO);
}

// ---- images -----------------------------------------------------------------

function buildImage(n) {
  var f = new File(n.file);
  if (!f.exists) throw new Error("missing image " + n.file);
  var d = new ActionDescriptor();
  d.putPath(cID("null"), f);
  d.putEnumerated(cID("FTcs"), cID("QCSt"), cID("Qcsa"));
  var o = new ActionDescriptor();
  o.putUnitDouble(cID("Hrzn"), cID("#Pxl"), 0);
  o.putUnitDouble(cID("Vrtc"), cID("#Pxl"), 0);
  d.putObject(cID("Ofst"), cID("Ofst"), o);
  executeAction(cID("Plc "), d, DialogModes.NO);
  var layer = B.doc.activeLayer;
  var b = layer.bounds;
  var w = b[2].as("px") - b[0].as("px"),
    h = b[3].as("px") - b[1].as("px");
  var tw = px(n.width),
    th = px(n.height);
  if (w > 0 && h > 0 && (Math.abs(w - tw) > 0.5 || Math.abs(h - th) > 0.5)) {
    layer.resize((tw / w) * 100, (th / h) * 100, AnchorPosition.TOPLEFT);
    b = layer.bounds;
  }
  layer.translate(new UnitValue(px(n.x) - b[0].as("px"), "px"), new UnitValue(px(n.y) - b[1].as("px"), "px"));
  // the box is unrotated; rotation is about its centre (clockwise positive, as in Photoshop)
  if (n.rotation && Math.abs(n.rotation) > 0.01) rotateTarget(n.rotation, px(n.x + n.width / 2), px(n.y + n.height / 2));
  return psTargetLayerId();
}
