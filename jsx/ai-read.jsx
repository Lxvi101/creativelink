// Reads Illustrator content into a creativelink/2 document (see SCHEMA.md). `args.what` picks the kind:
// layers (default), artboard, guides, swatches, file. Illustrator has no timeline, so no sequence.
// Coordinates: points (x scaleFactor), y-down, relative to the top-left of the artboard under the selection.

var R = {}; // run state

function X(x) {
  return (x - R.left) * R.sf;
}
function Y(y) {
  return (R.top - y) * R.sf;
}

function main(args) {
  if (app.documents.length === 0) return creativelinkError("NO_DOCUMENT", "Open an Illustrator document first.");
  var what = args.what || "layers";
  var doc = app.activeDocument;
  var prevCoords = app.coordinateSystem;
  var prevInteraction = app.userInteractionLevel;
  app.coordinateSystem = CoordinateSystem.DOCUMENTCOORDINATESYSTEM;
  app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
  try {
    if (what === "layers") return readLayers(doc, args);
    if (what === "artboard") return readArtboardOnly(doc, args);
    if (what === "guides") return readGuides(doc, args);
    if (what === "swatches") return readSwatches(doc, args);
    if (what === "file") return readFile(doc, args);
    return creativelinkError("UNSUPPORTED", "Illustrator can't send " + what + ".");
  } finally {
    app.coordinateSystem = prevCoords;
    app.userInteractionLevel = prevInteraction;
  }
}

function envelope(kind, args, docName, artboard) {
  return { format: "creativelink/2", kind: kind, source: "illustrator", unit: "pt", mode: args.mode || "physical", document: docName, artboard: artboard };
}

// Sets the coordinate origin to the artboard and returns the SCHEMA Artboard record.
function useArtboard(doc, ab, args) {
  var rect = ab.artboardRect;
  R = {
    doc: doc,
    left: rect[0],
    top: rect[1],
    right: rect[2],
    bottom: rect[3],
    sf: doc.scaleFactor || 1,
    rasterAll: !!args.raster,
    rasterScale: args.rasterScale || 1,
    textOnPath: args.textOnPath !== false,
    mattes: creativelinkTargetCan(args, "mattes"),
    liveBooleans: creativelinkTargetCan(args, "liveBooleans"),
    flatten: !!args.flatten,
    expandDepth: 0,
    expandLayerName: null,
    tmpDir: args.tmpDir,
    imageCount: 0,
    pending: [],
  };
  return { name: ab.name, width: (rect[2] - rect[0]) * R.sf, height: (rect[1] - rect[3]) * R.sf, background: null };
}

function activeArtboard(doc) {
  return doc.artboards[doc.artboards.getActiveArtboardIndex()];
}

// The artboard under the selection, or the active one.
function contextArtboard(doc) {
  var items = selectionItems(doc);
  return items.length ? pickArtboard(doc, items) : activeArtboard(doc);
}

// ---- kinds ------------------------------------------------------------------

function readLayers(doc, args) {
  var items = selectionItems(doc);
  if (!items.length) return creativelinkError("NO_SELECTION", "Select something in Illustrator first.");
  // capture plain values first: raster export opens/closes a scratch document
  var artboard = useArtboard(doc, pickArtboard(doc, items), args);
  var docName = doc.name;
  var nodes = [];
  var activeLayer = doc.activeLayer;
  try {
    if (R.rasterAll && R.flatten) {
      var flat = flattenNode(items, docName);
      if (flat) nodes.push(flat);
    } else {
      // Illustrator lists the selection front-to-back; CreativeLink stores back-to-front.
      for (var i = items.length - 1; i >= 0; i--) {
        var n = readItem(items[i]);
        if (n) nodes.push(n);
      }
    }
    // Raster exports open and close a scratch document, which invalidates some DOM objects (text paths, artboards),
    // so they run after everything else has been read.
    for (var e = 0; e < R.pending.length; e++) exportPng(R.pending[e], R.rasterScale * R.sf);
  } finally {
    removeExpandLayer();
    try {
      doc.activeLayer = activeLayer;
    } catch (e1) {}
  }
  try {
    doc.selection = items;
  } catch (e2) {}
  var out = envelope("layers", args, docName, artboard);
  out.nodes = nodes;
  return out;
}

function readArtboardOnly(doc, args) {
  var artboard = useArtboard(doc, contextArtboard(doc), args);
  return envelope("artboard", args, doc.name, artboard);
}

function readGuides(doc, args) {
  var artboard = useArtboard(doc, contextArtboard(doc), args);
  var guides = [],
    nodes = [];
  var paths = doc.pathItems;
  for (var i = 0; i < paths.length; i++) {
    var p = paths[i];
    if (!p.guides || p.hidden) continue;
    var pp = p.pathPoints;
    if (pp.length < 2) continue;
    var a = pp[0].anchor,
      b = pp[pp.length - 1].anchor;
    var minX = Math.min(a[0], b[0]),
      maxX = Math.max(a[0], b[0]),
      minY = Math.min(a[1], b[1]),
      maxY = Math.max(a[1], b[1]);
    // straight guides that cross this artboard
    if (pp.length === 2 && !p.closed && Math.abs(a[1] - b[1]) < 0.01 && straight(pp)) {
      if (a[1] <= R.top && a[1] >= R.bottom && maxX >= R.left && minX <= R.right) guides.push({ orientation: "horizontal", position: Y(a[1]) });
    } else if (pp.length === 2 && !p.closed && Math.abs(a[0] - b[0]) < 0.01 && straight(pp)) {
      if (a[0] >= R.left && a[0] <= R.right && maxY >= R.bottom && minY <= R.top) guides.push({ orientation: "vertical", position: X(a[0]) });
    } else {
      // any other guide object (rectangle, ellipse, diagonal or curved path) that touches this artboard
      var gb = p.geometricBounds;
      if (gb[2] < R.left || gb[0] > R.right || gb[1] < R.bottom || gb[3] > R.top) continue;
      var node = { kind: "shape", name: p.name || layerName(p) || "Guide", opacity: 1, blendMode: "normal", guide: true, subpaths: readSubpaths([p], p), fills: [], strokes: [] };
      if (!node.subpaths.length) continue;
      var hint = creativelinkDetectHint(node.subpaths[0]);
      if (hint) node.hint = hint;
      nodes.push(node);
    }
  }
  if (!guides.length && !nodes.length) return creativelinkError("NO_SELECTION", "No guides on this artboard.");
  var out = envelope("guides", args, doc.name, artboard);
  out.guides = guides;
  if (nodes.length) out.nodes = nodes;
  return out;
}

// A two-point path whose handles sit on its anchors.
function straight(pp) {
  for (var i = 0; i < pp.length; i++) {
    var p = pp[i];
    if (Math.abs(p.leftDirection[0] - p.anchor[0]) + Math.abs(p.leftDirection[1] - p.anchor[1]) > 0.01) return false;
    if (Math.abs(p.rightDirection[0] - p.anchor[0]) + Math.abs(p.rightDirection[1] - p.anchor[1]) > 0.01) return false;
  }
  return true;
}

// Name fallback: the containing layer's name, unless it is a default "Layer N".
function layerName(item) {
  try {
    var n = item.layer.name;
    if (/^Layer\s\d+/.test(n) || n === "Isolation Mode") return "";
    return n;
  } catch (e) {
    return "";
  }
}

// Selected swatches in the Swatches panel, or every colour swatch when none is selected.
function readSwatches(doc, args) {
  var artboard = useArtboard(doc, activeArtboard(doc), args);
  var list = [];
  try {
    list = aiToArray(doc.swatches.getSelected());
  } catch (e) {}
  if (!list.length) list = aiToArray(doc.swatches);
  var swatches = [];
  for (var i = 0; i < list.length; i++) {
    var sw = list[i],
      c = sw.color;
    if (!c) continue;
    var t = c.typename;
    if (t === "NoColor" || t === "GradientColor" || t === "PatternColor") continue;
    if (t === "SpotColor" && c.spot.colorType == ColorModel.REGISTRATION) continue;
    var rgb = aiRgb(c);
    if (rgb) swatches.push({ name: sw.name, rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])] });
  }
  if (!swatches.length) return creativelinkError("NO_SELECTION", "Select some colour swatches in Illustrator first.");
  var out = envelope("swatches", args, doc.name, artboard);
  out.swatches = swatches;
  return out;
}

function readFile(doc, args) {
  var artboard = useArtboard(doc, contextArtboard(doc), args);
  var f = null;
  try {
    if (doc.path && String(doc.path) !== "") f = doc.fullName;
  } catch (e) {}
  if (!f || !f.exists) return creativelinkError("UNSAVED", "Save the Illustrator document first.");
  if (!doc.saved) creativelinkWarn("The document has unsaved changes; sending the last saved version");
  var ext = (/\.([^.]+)$/.exec(f.name) || [0, "ai"])[1].toLowerCase();
  var out = envelope("file", args, doc.name, artboard);
  out.path = f.fsName;
  out.fileType = ext === "pdf" ? "pdf" : "ai";
  return out;
}

// ---- selection --------------------------------------------------------------

function selectionItems(doc) {
  var sel = doc.selection;
  if (!sel) return [];
  if (sel.typename === "TextRange") return aiToArray(sel.story.textFrames);
  var out = [];
  for (var i = 0; i < sel.length; i++) {
    var it = sel[i];
    if (it.typename === "TextRange") continue;
    if (it.guides) continue;
    out.push(it);
  }
  return out;
}

function pickArtboard(doc, items) {
  var b = null;
  for (var i = 0; i < items.length; i++) {
    var v = items[i].visibleBounds;
    if (!b) b = [v[0], v[1], v[2], v[3]];
    else {
      b[0] = Math.min(b[0], v[0]);
      b[1] = Math.max(b[1], v[1]);
      b[2] = Math.max(b[2], v[2]);
      b[3] = Math.min(b[3], v[3]);
    }
  }
  var cx = (b[0] + b[2]) / 2,
    cy = (b[1] + b[3]) / 2;
  for (var a = 0; a < doc.artboards.length; a++) {
    var r = doc.artboards[a].artboardRect;
    if (cx >= r[0] && cx <= r[2] && cy <= r[1] && cy >= r[3]) return doc.artboards[a];
  }
  return activeArtboard(doc);
}

// ---- nodes ------------------------------------------------------------------

function baseNode(item, kind) {
  return {
    kind: kind,
    name: item.name || "",
    opacity: item.opacity / 100,
    blendMode: aiBlendName(item.blendingMode),
  };
}

function readItem(item) {
  if (item.hidden) return null;
  if (R.rasterAll) return rasterNode(item);
  var t = item.typename;
  if (t === "GroupItem") return groupNode(item);
  if (t === "PathItem") {
    if (item.guides) return null;
    return shapeNode(item, [item], item);
  }
  if (t === "CompoundPathItem") {
    if (item.pathItems.length < 1) return expandNode(item); // e.g. a compound of groups: no scriptable paths
    return shapeNode(item, aiToArray(item.pathItems), item.pathItems[0]);
  }
  if (t === "TextFrame") {
    var tn = null;
    try {
      tn = textNode(item);
    } catch (e) {
      creativelinkWarn('Text "' + (item.name || item.contents.substr(0, 20)) + '" read as image (' + e + ")");
    }
    return tn || rasterNode(item);
  }
  if (t === "PlacedItem" || t === "RasterItem") return imageNode(item);
  // symbols, plugin art (blends, envelopes, Live Paint, compound shapes, live effects on plugin art) and repeats
  // have no scriptable geometry: expand a copy and read that
  if (t === "SymbolItem" || t === "PluginItem" || /RepeatItem$/.test(t)) return expandNode(item);
  // MeshItem, GraphItem, LegacyTextItem, ...
  return rasterNode(item);
}

// ---- auto-expand --------------------------------------------------------------

// Such items are expanded on a copy on a
// scratch layer, so nothing in the document changes: SymbolItem.breakLink(), then Object > Expand
// Appearance and the type-specific Expand commands (blends, envelopes, Live Paint). Object > Expand ("Expand3")
// is avoided: it can open a dialog, which stalls Illustrator in the background. The copies stay until every raster
// export has run, then the layer is removed. Whatever can't be expanded is rasterized.
var AI_EXPAND_COMMANDS = ["Path Blend Expand", "Expand Envelope", "Expand Planet X"];

function expandLayer() {
  var doc = R.doc;
  if (R.expandLayerName) {
    try {
      return doc.layers.getByName(R.expandLayerName);
    } catch (e) {}
  }
  var layer = doc.layers.add();
  R.expandLayerName = "CreativeLink expand " + new Date().getTime();
  layer.name = R.expandLayerName;
  return layer;
}

function removeExpandLayer() {
  if (!R.expandLayerName) return;
  try {
    app.activeDocument.layers.getByName(R.expandLayerName).remove();
  } catch (e) {
    try {
      R.doc.layers.getByName(R.expandLayerName).remove();
    } catch (e2) {}
  }
  R.expandLayerName = null;
}

function newItems(layer, before) {
  var out = [];
  for (var i = 0; i < layer.pageItems.length - before; i++) out.push(layer.pageItems[i]);
  return out;
}

function unexpanded(items, typename) {
  if (typename === "GroupItem") return false;
  for (var i = 0; i < items.length; i++) if (items[i].typename === typename) return true;
  return false;
}

function expandNode(item, asGroup) {
  if (R.expandDepth >= 4) return rasterNode(item);
  var t = item.typename,
    layer,
    before,
    made;
  try {
    layer = expandLayer();
    before = layer.pageItems.length;
    var dup = item.duplicate(layer, ElementPlacement.PLACEATBEGINNING);
    try {
      dup.hidden = false;
      dup.locked = false;
    } catch (e0) {}
    if (t === "SymbolItem") {
      // breakLink() leaves the symbol's art selected but parented to an internal symbol layer (Illustrator 31):
      // move it onto the scratch layer so it is cleaned up with it
      R.doc.selection = null;
      dup.breakLink();
      var art = aiToArray(R.doc.selection);
      for (var s = art.length - 1; s >= 0; s--) art[s].move(layer, ElementPlacement.PLACEATBEGINNING);
      R.doc.selection = null;
    } else {
      R.doc.selection = null;
      R.doc.selection = [dup];
      app.executeMenuCommand("expandStyle");
      for (var c = 0; c < AI_EXPAND_COMMANDS.length; c++) {
        made = newItems(layer, before);
        if (!unexpanded(made, t)) break;
        R.doc.selection = null;
        R.doc.selection = made;
        app.executeMenuCommand(AI_EXPAND_COMMANDS[c]);
      }
      R.doc.selection = null;
    }
    made = newItems(layer, before);
  } catch (e) {
    made = null;
  }
  if (!made || !made.length || unexpanded(made, t)) {
    if (made) for (var k = 0; k < made.length; k++) made[k].remove();
    return rasterNode(item);
  }
  R.expandDepth++;
  var kids = [];
  try {
    for (var i = made.length - 1; i >= 0; i--) {
      var n = readItem(made[i]);
      if (n) kids.push(n);
    }
  } finally {
    R.expandDepth--;
  }
  if (!kids.length) return null;
  var name = item.name;
  if (!name && t === "SymbolItem") {
    try {
      name = item.symbol.name;
    } catch (e1) {}
  }
  if (kids.length === 1) {
    if (name) kids[0].name = name;
    else if (asGroup && kids[0].kind === "group") kids[0].name = "Group";
    return kids[0];
  }
  return { kind: "group", name: name || t.replace("Item", ""), opacity: 1, blendMode: "passThrough", children: kids };
}

// A group's own appearance (a Live Pathfinder effect, a drop shadow…) shows in its visible bounds, which then
// differ from the union of its children's. Such groups are expanded like plugin art.
function groupHasAppearance(g) {
  var u = null;
  var kids = g.pageItems;
  for (var i = 0; i < kids.length; i++) {
    var c = kids[i];
    try {
      if (c.hidden || c.guides) continue;
    } catch (e) {}
    var b = c.visibleBounds;
    if (!u) u = [b[0], b[1], b[2], b[3]];
    else u = [Math.min(u[0], b[0]), Math.max(u[1], b[1]), Math.max(u[2], b[2]), Math.min(u[3], b[3])];
  }
  if (!u) return false;
  var v = g.visibleBounds;
  for (var k = 0; k < 4; k++) if (Math.abs(v[k] - u[k]) > 0.5) return true;
  return false;
}

// A live boolean built by CreativeLink (a group with a Pathfinder effect, tagged in its note by ai-build.jsx): the
// flattened result from an expanded copy as `subpaths`, painted like its first operand, plus `boolean` with the
// operands for targets that keep booleans live.
function booleanNode(g, op, base) {
  var subs = expandedSubpaths(g);
  if (!subs || !subs.length) return null;
  var operands = [];
  var kids = aiToArray(g.pageItems);
  R.expandDepth++;
  try {
    for (var i = kids.length - 1; i >= 0; i--) {
      var o = readItem(kids[i]);
      if (o) operands.push(o);
    }
  } finally {
    R.expandDepth--;
  }
  if (!operands.length || operands[0].kind !== "shape") return null;
  var node = { kind: "shape", name: g.name || "Boolean", opacity: base.opacity, blendMode: base.blendMode === "passThrough" ? "normal" : base.blendMode, subpaths: subs, fills: operands[0].fills, strokes: operands[0].strokes };
  if (R.liveBooleans) node["boolean"] = { op: op, operands: operands };
  return node;
}

// Subpaths of an item after Object > Expand Appearance on a copy (the copy stays on the expand layer).
function expandedSubpaths(item) {
  try {
    var layer = expandLayer();
    var before = layer.pageItems.length;
    var dup = item.duplicate(layer, ElementPlacement.PLACEATBEGINNING);
    R.doc.selection = null;
    R.doc.selection = [dup];
    app.executeMenuCommand("expandStyle");
    R.doc.selection = null;
    var made = newItems(layer, before),
      subs = [];
    var collect = function (it) {
      var s = null;
      if (it.typename === "PathItem") s = readSubpaths([it], it);
      else if (it.typename === "CompoundPathItem" && it.pathItems.length) s = readSubpaths(aiToArray(it.pathItems), it.pathItems[0]);
      else if (it.typename === "GroupItem") for (var k = 0; k < it.pageItems.length; k++) collect(it.pageItems[k]);
      if (s) for (var q = 0; q < s.length; q++) subs.push(s[q]);
    };
    for (var i = made.length - 1; i >= 0; i--) collect(made[i]);
    return subs;
  } catch (e) {
    return null;
  }
}

// ---- images -------------------------------------------------------------------

// Placed (linked) files and rasters. Pixels are always rendered to a PNG `file`; a linked file is also sent as
// `source`. A rotated linked image is sent unrotated with `rotation`, so the original file can replace the render.
function imageNode(item) {
  var f = null;
  try {
    if (item.typename === "PlacedItem" || !item.embedded) f = item.file;
  } catch (e) {}
  if (!f || !f.exists) return rasterNode(item);
  var src = { file: f.fsName, type: ((/\.([^.\/]+)$/.exec(f.name) || [0, ""])[1] || "").toLowerCase() };
  var base = File.decode(f.name).replace(/\.[^.]+$/, "");
  var tfm = aiImageTransform(item);
  var bb = null;
  try {
    bb = item.boundingBox;
  } catch (e2) {}
  if (!tfm || !bb || Math.abs(tfm.rotation) < 0.01) {
    var n = rasterNode(item);
    if (n) {
      n.source = src;
      if (!item.name) n.name = base;
    }
    return n;
  }
  var gb = item.geometricBounds;
  var cx = (gb[0] + gb[2]) / 2,
    cy = (gb[1] + gb[3]) / 2;
  var w = Math.abs(bb[2] - bb[0]) * tfm.sx,
    h = Math.abs(bb[1] - bb[3]) * tfm.sy;
  if (w <= 0 || h <= 0) return rasterNode(item);
  var file = R.tmpDir + "/ai-" + ++R.imageCount + ".png";
  R.pending.push({ item: item, file: file, unrotate: tfm.rotation });
  return {
    kind: "image",
    name: item.name || base,
    opacity: 1,
    blendMode: aiBlendName(item.blendingMode),
    file: file,
    x: X(cx) - (w * R.sf) / 2,
    y: Y(cy) - (h * R.sf) / 2,
    width: w * R.sf,
    height: h * R.sf,
    rotation: tfm.rotation,
    source: src,
  };
}

// ---- groups -----------------------------------------------------------------

function groupNode(g) {
  var node = baseNode(g, "group");
  // A group with normal blending that doesn't isolate is Photoshop's pass through.
  if (node.blendMode === "normal") {
    var iso = false;
    try {
      iso = g.isIsolated;
    } catch (e) {}
    if (!iso) node.blendMode = "passThrough";
  }
  var vb = g.visibleBounds; // read before children: raster export may disturb DOM state
  var note = "";
  try {
    note = g.note || "";
  } catch (e0) {}
  var bm = /^creativelink:boolean (add|subtract|intersect|xor)$/.exec(note);
  if (bm && !g.clipped) {
    var bn = booleanNode(g, bm[1], node);
    if (bn) return bn;
  }
  if (!g.clipped && R.expandDepth === 0 && groupHasAppearance(g)) return expandNode(g, true);
  var clipItem = null,
    clipKind = null,
    bottom = null;
  if (g.clipped) {
    var clip = findClip(g);
    clipItem = clip.item;
    clipKind = clip.kind;
    if (clipKind === "text") {
      var gt = gradientTextNode(g, clipItem, node);
      if (gt) return gt;
    }
    if (clipKind === "path" || clipKind === "compound") {
      var paths = clipKind === "path" ? [clipItem] : aiToArray(clipItem.pathItems);
      var styleItem = clipKind === "path" ? clipItem : clipItem.pathItems[0];
      node.mask = readSubpaths(paths, styleItem);
      // a painted clipping path is drawn too: send it as the bottom child as well
      if (styleItem.filled || (styleItem.stroked && styleItem.strokeWidth > 0)) bottom = shapeNode(clipItem, paths, styleItem);
    } else if (clipKind) {
      var m = matteFor(clipItem, clipKind);
      if (m.matte) node.matte = m.matte;
      if (m.mask) node.mask = m.mask;
      if (m.bottom) bottom = m.bottom;
    } else creativelinkWarn('"' + (node.name || "Group") + '": its clipping mask could not be found; sent unclipped');
  }
  var kids = aiToArray(g.pageItems);
  node.children = [];
  if (bottom) node.children.push(bottom);
  for (var k = kids.length - 1; k >= 0; k--) {
    if (kids[k] === clipItem) continue;
    var n = readItem(kids[k]);
    if (n) node.children.push(n);
  }
  if (!node.children.length && !(node.matte && node.matte.visible)) return null;
  if (!node.mask && !node.matte) {
    var merged = creativelinkMergeStack(node); // "<name>_fill N" stacks built by CreativeLink
    if (merged) return merged;
  }
  if (node.name.charAt(0) === "_" && !node.matte) return compNode(node, vb);
  node.name = node.name || "Group";
  return node;
}

// The clipping path of a clip group: a path or compound path flagged `clipping`, a group
// whose paths clip (Object > Clipping Mask > Make with a group on top), or else top-most text, which has no flag.
function findClip(g) {
  var items = g.pageItems;
  for (var i = 0; i < items.length; i++) {
    var c = items[i],
      t = c.typename;
    if (t === "PathItem" && c.clipping) return { item: c, kind: "path" };
    if (t === "CompoundPathItem" && c.pathItems.length && c.pathItems[0].clipping) return { item: c, kind: "compound" };
    if (t === "GroupItem" && !c.clipped && groupClips(c)) return { item: c, kind: "group" };
  }
  if (items.length && items[0].typename === "TextFrame") return { item: items[0], kind: "text" };
  return { item: null, kind: null };
}

// Group.pathItems / compoundPathItems are unreliable inside clip groups (Illustrator 31 lists compound
// subpaths as pathItems and no compoundPathItems there), so these walk pageItems by type.
function eachPath(g, fn, skipClipGroups) {
  var items = g.pageItems;
  for (var i = 0; i < items.length; i++) {
    var c = items[i];
    if (c.typename === "PathItem") fn(c, [c]);
    else if (c.typename === "CompoundPathItem" && c.pathItems.length) fn(c.pathItems[0], aiToArray(c.pathItems));
    else if (c.typename === "GroupItem" && !(skipClipGroups && c.clipped)) eachPath(c, fn, skipClipGroups);
  }
}

// A group used as a clipping path: its own paths clip (nested clip groups have clipping paths of their own).
function groupClips(g) {
  var clips = false;
  eachPath(
    g,
    function (styleItem) {
      if (styleItem.clipping) clips = true;
    },
    true
  );
  return clips;
}

// Text or a group as clipping path -> group `matte` (alpha; `visible` when the clipping art is painted). For
// targets without mattes, the nearest vector clip: the text's outlines or the group's paths as `mask`, plus the
// painted art as the bottom child.
function matteFor(clipItem, kind) {
  var visible = kind === "text" ? textPainted(clipItem) : groupPainted(clipItem);
  var art = kind === "text" ? readItem(clipItem) : groupNode(clipItem);
  if (!art) return {};
  if (R.mattes) {
    if (!visible) paintMatte(art);
    return { matte: { node: art, type: "alpha", inverted: false, visible: visible } };
  }
  var mask = kind === "text" ? outlineSubpaths(clipItem) : groupSubpaths(clipItem);
  if (!mask || !mask.length) {
    creativelinkWarn('"' + (clipItem.name || kind) + '": this clipping mask can\'t be sent to the target; sent unclipped');
    return {};
  }
  return { mask: mask, bottom: visible ? art : null };
}

function textPainted(tf) {
  try {
    var ca = tf.textRange.characterAttributes;
    if (ca.fillColor && ca.fillColor.typename !== "NoColor") return true;
    return !!(ca.strokeColor && ca.strokeColor.typename !== "NoColor" && ca.strokeWeight > 0);
  } catch (e) {
    return false;
  }
}

function groupPainted(g) {
  var painted = false;
  eachPath(g, function (p) {
    if (p.filled || (p.stroked && p.strokeWidth > 0)) painted = true;
  });
  if (painted) return true;
  for (var k = 0; k < g.pageItems.length; k++) if (g.pageItems[k].typename === "TextFrame" && textPainted(g.pageItems[k])) return true;
  return false;
}

// An unpainted clipping path still covers its area: give matte shapes without paint a white fill so an alpha
// track matte isn't empty.
function paintMatte(n) {
  if (n.kind === "shape" && !n.fills.length && !n.strokes.length) n.fills = [{ type: "solid", rgb: [255, 255, 255], opacity: 1, blendMode: "normal" }];
  if (n.children) for (var i = 0; i < n.children.length; i++) paintMatte(n.children[i]);
}

function groupSubpaths(g) {
  var subs = [];
  eachPath(g, function (styleItem, paths) {
    var r = readSubpaths(paths, styleItem);
    for (var k = 0; k < r.length; k++) subs.push(r[k]);
  });
  return subs;
}

// The glyph outlines of a text frame (a copy is outlined and removed).
function outlineSubpaths(tf) {
  var dup = null,
    og = null;
  try {
    // outlined inside a clip group, glyphs with holes come out as groups of clipping paths: outline a copy on
    // the scratch layer instead
    dup = tf.duplicate(expandLayer(), ElementPlacement.PLACEATBEGINNING);
    og = dup.createOutline();
    // a clipping text's glyphs with holes come out as plain groups of paths: read each such group as one shape
    var subs = [];
    var glyphs = og.pageItems;
    for (var i = 0; i < glyphs.length; i++) {
      var gl = glyphs[i],
        r = null;
      if (gl.typename === "GroupItem" && gl.pathItems.length === gl.pageItems.length && gl.pathItems.length) r = readSubpaths(aiToArray(gl.pathItems), gl.pathItems[0]);
      else if (gl.typename === "PathItem") r = readSubpaths([gl], gl);
      else if (gl.typename === "CompoundPathItem" && gl.pathItems.length) r = readSubpaths(aiToArray(gl.pathItems), gl.pathItems[0]);
      else if (gl.typename === "GroupItem") r = groupSubpaths(gl);
      if (r) for (var k = 0; k < r.length; k++) subs.push(r[k]);
    }
    og.remove();
    return subs;
  } catch (e) {
    try {
      if (og) og.remove();
      else if (dup) dup.remove();
    } catch (e2) {}
    return null;
  }
}

// CreativeLink's gradient text (ai-build.jsx gradientText): a clip group of live text over one gradient rectangle named
// "<name> gradient fill" reads back as the text with `fills`.
function gradientTextNode(g, tf, groupInfo) {
  var items = g.pageItems;
  if (items.length !== 2) return null;
  var rect = items[0] === tf ? items[1] : items[0];
  if (rect.typename !== "PathItem" || !/ gradient fill$/.test(rect.name) || !rect.filled || rect.fillColor.typename !== "GradientColor") return null;
  var paint = readGradient(rect.fillColor);
  if (!paint || paint.type !== "gradient") return null;
  var n = null;
  try {
    n = textNode(tf);
  } catch (e) {}
  if (!n) return null;
  n.fills = [paint];
  var first = paint.stops[0].rgb;
  for (var i = 0; i < n.runs.length; i++) n.runs[i].rgb = [first[0], first[1], first[2]];
  n.name = g.name || n.name;
  n.opacity = groupInfo.opacity * n.opacity;
  if (n.blendMode === "normal" && groupInfo.blendMode !== "passThrough") n.blendMode = groupInfo.blendMode;
  return n;
}

// a group named "_..." is a comp. The box is its rectangular clip, or its bounds.
function compNode(node, vb) {
  var box = null;
  if (node.mask) {
    box = creativelinkAxisRect(node.mask);
    if (!box) return node; // non-rectangular clip: keep a masked group
  } else box = { x: X(vb[0]), y: Y(vb[1]), width: (vb[2] - vb[0]) * R.sf, height: (vb[1] - vb[3]) * R.sf };
  var kids = node.children;
  for (var i = 0; i < kids.length; i++) creativelinkTranslateNode(kids[i], -box.x, -box.y);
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
    children: kids,
  });
}

// ---- shapes -----------------------------------------------------------------

function readSubpaths(paths, styleItem) {
  var subs = [];
  for (var i = 0; i < paths.length; i++) {
    var pp = paths[i].pathPoints;
    if (!pp.length) continue;
    var pts = [];
    for (var j = 0; j < pp.length; j++) {
      var p = pp[j];
      pts.push([X(p.anchor[0]), Y(p.anchor[1]), X(p.leftDirection[0]), Y(p.leftDirection[1]), X(p.rightDirection[0]), Y(p.rightDirection[1])]);
    }
    subs.push({ closed: paths[i].closed, points: pts, area: creativelinkSignedArea(pts) });
  }
  if (subs.length > 1) {
    subs.sort(function (a, b) {
      return Math.abs(b.area) - Math.abs(a.area);
    });
    var evenodd = false;
    try {
      evenodd = styleItem.evenodd;
    } catch (e) {}
    var refSign = subs[0].area >= 0;
    for (var s = 0; s < subs.length; s++) {
      if (s === 0 || !subs[s].closed) subs[s].op = "add";
      else if (evenodd) subs[s].op = "xor";
      else if ((subs[s].area >= 0) === refSign) subs[s].op = "add";
      else subs[s].op = "subtract";
    }
  } else if (subs.length) subs[0].op = "add";
  for (var q = 0; q < subs.length; q++) delete subs[q].area;
  return subs;
}

function shapeNode(item, paths, styleItem) {
  var node = baseNode(item, "shape");
  node.name = node.name || "Path";
  node.subpaths = readSubpaths(paths, styleItem);
  if (!node.subpaths.length) return null;
  node.fills = [];
  node.strokes = [];
  if (styleItem.filled) {
    var fill = readPaint(styleItem.fillColor);
    if (fill && fill.type === "unsupported") return rasterNode(item);
    if (fill) node.fills.push(fill);
  }
  if (styleItem.stroked && styleItem.strokeWidth > 0) {
    var paint = readPaint(styleItem.strokeColor);
    if (paint && paint.type === "unsupported") return rasterNode(item);
    if (paint) {
      var dashes = [];
      for (var d = 0; d < styleItem.strokeDashes.length; d++) dashes.push(styleItem.strokeDashes[d] * R.sf);
      node.strokes.push({
        paint: paint,
        width: styleItem.strokeWidth * R.sf,
        cap: capName(styleItem.strokeCap),
        join: joinName(styleItem.strokeJoin),
        miterLimit: styleItem.strokeMiterLimit,
        dashes: dashes,
        dashOffset: (styleItem.strokeDashOffset || 0) * R.sf,
        align: "center",
      });
    }
  }
  if (node.subpaths.length === 1) {
    var hint = creativelinkDetectHint(node.subpaths[0]);
    if (hint) node.hint = hint;
  }
  return node;
}

// (ExtendScript mis-evaluates chained ternaries, so these use plain ifs.)
function capName(c) {
  if (c == StrokeCap.ROUNDENDCAP) return "round";
  if (c == StrokeCap.PROJECTINGENDCAP) return "square";
  return "butt";
}

function joinName(j) {
  if (j == StrokeJoin.ROUNDENDJOIN) return "round";
  if (j == StrokeJoin.BEVELENDJOIN) return "bevel";
  return "miter";
}

// Illustrator's DOM exposes one basic fill and stroke and no per-paint opacity, so paints are opaque/normal.
function readPaint(c) {
  if (!c || c.typename === "NoColor") return null;
  if (c.typename === "GradientColor") return readGradient(c);
  if (c.typename === "PatternColor") return { type: "unsupported" };
  var rgb = aiRgb(c);
  return rgb ? { type: "solid", rgb: rgb, opacity: 1, blendMode: "normal" } : { type: "unsupported" };
}

function readGradient(gc) {
  var g = gc.gradient;
  if (g.type != GradientType.LINEAR && g.type != GradientType.RADIAL) return { type: "unsupported" };
  var stops = [];
  for (var i = 0; i < g.gradientStops.length; i++) {
    var s = g.gradientStops[i];
    var op = 100;
    try {
      op = s.opacity;
    } catch (e) {}
    stops.push({ at: s.rampPoint / 100, mid: s.midPoint / 100, rgb: aiRgb(s.color) || [0, 0, 0], opacity: op / 100 });
  }
  var v = aiGradientVector(gc);
  return {
    type: "gradient",
    gradient: g.type == GradientType.RADIAL ? "radial" : "linear",
    start: [X(v[0][0]), Y(v[0][1])],
    end: [X(v[1][0]), Y(v[1][1])],
    stops: stops,
    opacity: 1,
    blendMode: "normal",
  };
}

// ---- text -------------------------------------------------------------------

function textNode(tf) {
  if (tf.kind == TextType.PATHTEXT) return R.textOnPath ? pathTextNode(tf) : null; // null -> raster fallback
  if (!tf.contents) return null;
  var m = tf.matrix;
  var sx = Math.sqrt(m.mValueA * m.mValueA + m.mValueB * m.mValueB);
  var sy = Math.sqrt(m.mValueC * m.mValueC + m.mValueD * m.mValueD);
  var skew = Math.abs(m.mValueA * m.mValueC + m.mValueB * m.mValueD);
  if (Math.abs(sx - sy) > 0.01 || skew > 0.01) return null; // non-uniform scale/skew -> raster
  var scale = sx * R.sf;
  var node = baseNode(tf, "text");
  node.text = tf.contents;
  node.rotation = (-Math.atan2(m.mValueB, m.mValueA) * 180) / Math.PI;
  R.textGradient = null;
  node.runs = readRuns(tf, scale);
  node.align = readAlign(tf.textRange.paragraphAttributes.justification);
  textExtras(tf, node);
  if (tf.kind == TextType.AREATEXT) {
    node.frame = areaFrame(tf, node.rotation);
  } else {
    node.frame = { type: "point", x: X(tf.anchor[0]), y: Y(tf.anchor[1]) };
  }
  if (!node.name) node.name = node.text.substr(0, 40).replace(/[\r\n\u0003]+/g, " ");
  return node;
}

// Text on a path. Illustrator flips path text by reversing the path, so the path already runs in reading
// direction. startTValue/endTValue are segment index + bezier t (verified on Illustrator 31).
function pathTextNode(tf) {
  if (!tf.contents) return null;
  var tp = tf.textPath;
  var sub = readSubpaths([tp], tp)[0];
  if (!sub) return null;
  sub.op = "add";
  var node = baseNode(tf, "text");
  node.text = tf.contents;
  node.rotation = 0;
  R.textGradient = null;
  node.runs = readRuns(tf, R.sf);
  node.align = readAlign(tf.textRange.paragraphAttributes.justification);
  textExtras(tf, node);
  var L = creativelinkPathLength(sub);
  var start = creativelinkLengthAtT(sub, tf.startTValue || 0);
  var end = creativelinkLengthAtT(sub, tf.endTValue);
  // Illustrator stops the end bracket just short of the last point (T = n - 0.01)
  if (end > L - 0.02 * L / Math.max(1, creativelinkSegmentCount(sub))) end = L;
  node.frame = { type: "path", path: sub, start: start, end: end };
  if (!node.name) node.name = node.text.substr(0, 40).replace(/[\r\n\u0003]+/g, " ");
  return node;
}

// Paragraph direction and a gradient glyph fill (read by charStyle into R.textGradient).
function textExtras(tf, node) {
  try {
    if (String(tf.textRange.paragraphAttributes.paragraphDirection).indexOf("RIGHT_TO_LEFT") >= 0) node.direction = "rtl";
  } catch (e) {}
  if (!R.textGradient) return;
  var paint = readGradient(R.textGradient);
  R.textGradient = null;
  if (!paint || paint.type !== "gradient") return;
  // a gradient applied without a vector (length 0) spans the text frame from left to right
  if (Math.abs(paint.end[0] - paint.start[0]) + Math.abs(paint.end[1] - paint.start[1]) < 0.01) {
    var gb = tf.geometricBounds;
    paint.start = [X(gb[0]), Y((gb[1] + gb[3]) / 2)];
    paint.end = [X(gb[2]), Y((gb[1] + gb[3]) / 2)];
  }
  node.fills = [paint];
}

// Unrotated text box: the text path's anchors turned back by the frame rotation about their centre.
// (TextPath has no geometricBounds in Illustrator 2027.)
function areaFrame(tf, rotation) {
  var pp = tf.textPath.pathPoints;
  var pts = [],
    cx = 0,
    cy = 0,
    i;
  for (i = 0; i < pp.length; i++) {
    var p = [X(pp[i].anchor[0]), Y(pp[i].anchor[1])];
    pts.push(p);
    cx += p[0] / pp.length;
    cy += p[1] / pp.length;
  }
  var a = (-rotation * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  for (i = 0; i < pts.length; i++) {
    var dx = pts[i][0] - cx,
      dy = pts[i][1] - cy;
    var x = cx + dx * c - dy * s,
      y = cy + dx * s + dy * c;
    b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
  }
  var w = b[2] - b[0],
    h = b[3] - b[1];
  return { type: "area", x: (b[0] + b[2]) / 2 - w / 2, y: (b[1] + b[3]) / 2 - h / 2, width: w, height: h };
}

function capsName(c) {
  if (c == FontCapsOption.ALLCAPS) return "allCaps";
  if (c == FontCapsOption.SMALLCAPS || c == FontCapsOption.ALLSMALLCAPS) return "smallCaps";
  return "normal";
}

function baselineName(b) {
  if (b == FontBaselineOption.SUPERSCRIPT) return "superscript";
  if (b == FontBaselineOption.SUBSCRIPT) return "subscript";
  return "normal";
}

function charStyle(ca, scale) {
  var font = "MyriadPro-Regular",
    family = "Myriad Pro",
    style = "Regular";
  var axes = null,
    vector = null;
  try {
    var tf = ca.textFont;
    font = tf.name;
    family = tf.family;
    style = tf.style;
    axes = creativelinkFontAxes(font);
    if (axes) vector = aiAxisVector(tf);
  } catch (e) {}
  var st = {
    font: font,
    family: family,
    style: style,
    size: ca.size * scale,
    rgb: aiRgb(ca.fillColor) || [0, 0, 0],
    opacity: 1,
    tracking: ca.tracking,
    leading: ca.autoLeading ? null : ca.leading * scale,
    baselineShift: ca.baselineShift * scale,
    hScale: ca.horizontalScale,
    vScale: ca.verticalScale,
    caps: "normal",
    baseline: "normal",
    underline: false,
    strike: false,
  };
  if (axes) st.axes = axes;
  if (vector) st.axisVector = vector;
  try {
    st.caps = capsName(ca.capitalization);
    st.baseline = baselineName(ca.baselinePosition);
    st.underline = !!ca.underline;
    st.strike = !!ca.strikeThrough;
  } catch (e2) {}
  // gradient glyph fill: the run keeps the first stop's colour; textNode sends the gradient as `fills`
  try {
    var fc = ca.fillColor;
    if (fc && fc.typename === "GradientColor") {
      if (!R.textGradient) R.textGradient = fc;
      var s0 = fc.gradient.gradientStops[0];
      st.rgb = aiRgb(s0.color) || [0, 0, 0];
    }
  } catch (e3) {}
  try {
    var km = kerningName(ca.kerningMethod);
    if (km !== "metrics") st.kerning = km;
  } catch (e4) {}
  // character stroke (Illustrator draws it centred over the fill)
  try {
    var sc = ca.strokeColor;
    if (sc && sc.typename !== "NoColor" && ca.strokeWeight > 0) {
      var srgb = sc.typename === "GradientColor" ? aiRgb(sc.gradient.gradientStops[0].color) : aiRgb(sc);
      if (srgb) st.stroke = { rgb: srgb, opacity: 1, width: ca.strokeWeight * scale, overFill: true };
    }
  } catch (e5) {}
  return st;
}

function kerningName(k) {
  if (k == AutoKernType.OPTICAL) return "optical";
  if (k == AutoKernType.NOAUTOKERN) return "none";
  return "metrics"; // AUTO, METRICSROMANONLY
}

// Manual kerning after character i: Illustrator stores it on the next character (characters[i + 1].kerning, the
// space before it), and throws when only auto kerning applies there.
function kernAfter(chars, i) {
  if (i + 1 >= chars.length) return 0;
  try {
    return chars[i + 1].kerning || 0;
  } catch (e) {
    return 0;
  }
}

function readRuns(tf, scale) {
  var chars = tf.characters;
  var total = tf.contents.length;
  var first = charStyle(tf.textRange.characterAttributes, scale);
  if (chars.length !== total || total > 4000) {
    first.from = 0;
    first.to = total;
    return [first];
  }
  var runs = [];
  var prevKey = null;
  for (var i = 0; i < chars.length; i++) {
    var st = charStyle(chars[i].characterAttributes, scale);
    var kern = kernAfter(chars, i);
    if (kern) st.kern = kern;
    var key = LJSON.stringify(st);
    if (key === prevKey) runs[runs.length - 1].to = i + 1;
    else {
      st.from = i;
      st.to = i + 1;
      runs.push(st);
      prevKey = key;
    }
  }
  return runs;
}

function readAlign(j) {
  if (j == Justification.CENTER) return "center";
  if (j == Justification.RIGHT) return "right";
  if (j == Justification.FULLJUSTIFY) return "justifyAll";
  if (j == Justification.FULLJUSTIFYLASTLINELEFT) return "justifyLeft";
  if (j == Justification.FULLJUSTIFYLASTLINECENTER) return "justifyCenter";
  if (j == Justification.FULLJUSTIFYLASTLINERIGHT) return "justifyRight";
  return "left";
}

// ---- raster fallback --------------------------------------------------------

// Pixels include the item's opacity and live effects, so the node gets opacity 1 and no effects.
function rasterNode(item) {
  var vb = item.visibleBounds;
  var w = vb[2] - vb[0],
    h = vb[1] - vb[3];
  if (w <= 0 || h <= 0) return null;
  var name = item.name || item.typename.replace("Item", "");
  var blend = aiBlendName(item.blendingMode);
  var file = R.tmpDir + "/ai-" + ++R.imageCount + ".png";
  R.pending.push({ item: item, file: file });
  return {
    kind: "image",
    name: name,
    opacity: 1,
    blendMode: blend,
    file: file,
    x: X(vb[0]),
    y: Y(vb[1]),
    width: w * R.sf,
    height: h * R.sf,
    rotation: 0,
  };
}

// args.flatten (with raster): the whole selection as one image.
function flattenNode(items, docName) {
  var b = null;
  for (var i = 0; i < items.length; i++) {
    if (items[i].hidden) continue;
    var v = items[i].visibleBounds;
    if (!b) b = [v[0], v[1], v[2], v[3]];
    else b = [Math.min(b[0], v[0]), Math.max(b[1], v[1]), Math.max(b[2], v[2]), Math.min(b[3], v[3])];
  }
  if (!b || b[2] - b[0] <= 0 || b[1] - b[3] <= 0) return null;
  var file = R.tmpDir + "/ai-" + ++R.imageCount + ".png";
  R.pending.push({ items: items, file: file });
  var name = items.length === 1 ? items[0].name || items[0].typename.replace("Item", "") : docName.replace(/\.[^.]+$/, "");
  return { kind: "image", name: name, opacity: 1, blendMode: "normal", file: file, x: X(b[0]), y: Y(b[1]), width: (b[2] - b[0]) * R.sf, height: (b[1] - b[3]) * R.sf, rotation: 0 };
}

// Duplicate the item(s) into a scratch document and export just that artwork. job: { item | items, file,
// unrotate }: `unrotate` turns the copy back by the item's rotation first (rotated linked images).
function exportPng(job, scale) {
  var src = R.doc;
  var list = job.items || [job.item];
  var tmp = app.documents.add(DocumentColorSpace.RGB, 100, 100);
  try {
    var b = null;
    // the list is front to back; each copy goes to the bottom, so the stacking is kept
    for (var i = 0; i < list.length; i++) {
      if (job.items && list[i].hidden) continue;
      var dup = list[i].duplicate(tmp.layers[0], ElementPlacement.PLACEATEND);
      dup.hidden = false;
      if (job.unrotate) dup.rotate(job.unrotate);
      var v = dup.visibleBounds;
      if (!b) b = [v[0], v[1], v[2], v[3]];
      else b = [Math.min(b[0], v[0]), Math.max(b[1], v[1]), Math.max(b[2], v[2]), Math.min(b[3], v[3])];
    }
    if (!b) return;
    tmp.artboards[0].artboardRect = b;
    var o = new ExportOptionsPNG24();
    o.antiAliasing = true;
    o.transparency = true;
    o.artBoardClipping = true;
    o.horizontalScale = o.verticalScale = Math.min(776, Math.max(1, scale * 100));
    tmp.exportFile(new File(job.file), ExportType.PNG24, o);
  } finally {
    tmp.close(SaveOptions.DONOTSAVECHANGES);
    src.activate();
  }
}
