// Builds a creativelink/2 document (see SCHEMA.md; creativelink/1 is upgraded on load) in Illustrator.
// Dispatches on doc.kind: layers and sequence -> artwork on the active artboard, artboard -> a new artboard
// right of the others, guides, swatches, file -> placed and embedded.

var A = {}; // build state

function X(x) {
  return A.left + x / A.sf;
}
function Y(y) {
  return A.top - y / A.sf;
}
function L(v) {
  return v / A.sf;
}

function main(args) {
  var data = creativelinkUpgradeDoc(LJSON.parse(creativelinkRead(args.input)));
  var kind = data.kind || "layers";
  var ab0 = data.artboard || { width: 1000, height: 1000 };
  var created = false;
  var doc;
  if (app.documents.length) doc = app.activeDocument;
  else {
    doc = app.documents.add(DocumentColorSpace.RGB, Math.max(1, ab0.width), Math.max(1, ab0.height));
    created = true;
  }
  var prevCoords = app.coordinateSystem;
  var prevInteraction = app.userInteractionLevel;
  app.coordinateSystem = CoordinateSystem.DOCUMENTCOORDINATESYSTEM;
  app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
  try {
    if (kind === "artboard") return buildArtboard(doc, data, created);
    useActiveArtboard(doc);
    if (kind === "guides") return buildGuides(doc, data);
    if (kind === "swatches") return buildSwatches(doc, data);
    if (kind === "file") return buildFile(doc, data);
    if (kind === "layers" || kind === "sequence") return buildLayers(doc, data);
    return creativelinkError("UNSUPPORTED", "Illustrator can't build " + kind + ".");
  } finally {
    app.coordinateSystem = prevCoords;
    app.userInteractionLevel = prevInteraction;
  }
}

function useActiveArtboard(doc) {
  var rect = doc.artboards[doc.artboards.getActiveArtboardIndex()].artboardRect;
  A = { doc: doc, left: rect[0], top: rect[1], right: rect[2], bottom: rect[3], sf: doc.scaleFactor || 1, count: 0, missingFonts: {} };
}

function targetLayer(doc, source) {
  var layer = doc.activeLayer;
  if (layer.locked || !layer.visible) {
    layer = doc.layers.add();
    layer.name = "From " + creativelinkAppName(source);
  }
  return layer;
}

// ---- kinds ------------------------------------------------------------------

function buildLayers(doc, data) {
  var layer = targetLayer(doc, data.source);
  var created = [];
  // Illustrator can't script arrowheads: they become shapes grouped with the line.
  var nodes = creativelinkExpandArrowsIn(data.nodes || []);
  for (var i = 0; i < nodes.length; i++) {
    var item = buildNode(nodes[i], layer);
    if (item) created.push(item);
  }
  try {
    doc.selection = null;
    doc.selection = created;
  } catch (e) {}
  app.redraw();
  return { created: A.count, document: doc.name };
}

// New artboard right of the right-most one (matching row spacing), with a unique name, then activated.
function buildArtboard(doc, data, createdDoc) {
  var ab = data.artboard;
  var sf = doc.scaleFactor || 1;
  var w = Math.max(1, ab.width / sf),
    h = Math.max(1, ab.height / sf);
  var target;
  if (createdDoc) target = doc.artboards[0];
  else {
    var abs = doc.artboards;
    var right = null,
      second = null;
    for (var i = 0; i < abs.length; i++) {
      var r = abs[i].artboardRect;
      if (!right || r[2] > right[2]) {
        second = right;
        right = r;
      } else if (!second || r[2] > second[2]) second = r;
    }
    var gap = 100;
    if (second && Math.abs(second[1] - right[1]) < 10) {
      var g = right[0] - second[2];
      if (g > 0 && g < gap) gap = g;
    }
    var left = right[2] + gap,
      top = right[1];
    try {
      target = abs.add([left, top, left + w, top - h]);
    } catch (e) {
      return creativelinkError("SCRIPT_ERROR", "Illustrator refused to add another artboard (" + e + ").");
    }
  }
  target.name = uniqueArtboardName(doc, ab.name || "Artboard", target);
  var idx = 0;
  for (var k = 0; k < doc.artboards.length; k++) if (doc.artboards[k].name === target.name) idx = k;
  doc.artboards.setActiveArtboardIndex(idx);
  var rect = target.artboardRect;
  if (ab.background && ab.background.type) {
    useActiveArtboard(doc);
    var layer = targetLayer(doc, data.source);
    var bgNode = { kind: "shape", name: target.name + " background", opacity: 1, blendMode: "normal", subpaths: [creativelinkRectSubpath(0, 0, ab.width, ab.height)], fills: [ab.background], strokes: [] };
    var bg = buildNode(bgNode, layer);
    if (bg) bg.move(layer, ElementPlacement.PLACEATEND);
  }
  try {
    doc.views[0].centerPoint = [(rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2];
  } catch (e2) {}
  if (ab.frameRate) creativelinkWarn("Illustrator artboards have no frame rate or duration");
  return { created: 1, document: doc.name, artboard: target.name };
}

function uniqueArtboardName(doc, name, self) {
  var taken = false,
    max = 0;
  for (var i = 0; i < doc.artboards.length; i++) {
    var ab = doc.artboards[i];
    if (ab === self) continue;
    var n = ab.name;
    if (n === name) taken = true;
    if (n.indexOf(name + " ") === 0) {
      var k = parseInt(n.substr(name.length + 1), 10);
      if (!isNaN(k) && k > max) max = k;
    }
  }
  if (!taken) return name;
  return name + " " + Math.max(2, max + 1);
}

function buildGuides(doc, data) {
  var guides = data.guides || [];
  var layer = targetLayer(doc, data.source);
  var created = [];
  for (var i = 0; i < guides.length; i++) {
    var g = guides[i];
    var p = layer.pathItems.add();
    if (g.orientation === "horizontal") p.setEntirePath([[A.left, Y(g.position)], [A.right, Y(g.position)]]);
    else p.setEntirePath([[X(g.position), A.top], [X(g.position), A.bottom]]);
    p.filled = false;
    p.stroked = false;
    p.guides = true;
    created.push(p);
  }
  buildGuideNodes(data.nodes || [], layer, created);
  return { created: created.length, document: doc.name };
}

function buildSwatches(doc, data) {
  var list = data.swatches || [];
  var n = 0;
  var group = null;
  try {
    group = doc.swatchGroups.add();
    group.name = "From " + creativelinkAppName(data.source);
  } catch (e) {}
  for (var i = 0; i < list.length; i++) {
    try {
      var sw = doc.swatches.add();
      sw.name = list[i].name || "CreativeLink " + (i + 1);
      sw.color = aiRgbColor(list[i].rgb);
      if (group) group.addSwatch(sw);
      n++;
    } catch (e2) {
      creativelinkWarn('Swatch "' + list[i].name + '": ' + e2);
    }
  }
  return { created: n, document: doc.name };
}

function buildFile(doc, data) {
  var f = new File(data.path);
  if (!f.exists) return creativelinkError("SCRIPT_ERROR", "File not found: " + data.path);
  var layer = targetLayer(doc, data.source);
  var pi = layer.placedItems.add();
  pi.file = f;
  pi.position = [A.left, A.top];
  var before = layer.pageItems.length;
  var item = pi;
  try {
    pi.embed();
    item = layer.pageItems[0];
  } catch (e) {
    creativelinkWarn("Placed " + f.name + " linked (Illustrator could not embed it: " + e + ")");
  }
  try {
    doc.selection = null;
    doc.selection = [item];
  } catch (e2) {}
  return { created: 1, document: doc.name };
}

// ---- nodes ------------------------------------------------------------------

function buildNode(n, container) {
  var item = null;
  n._opacity = 1; // extra opacity folded in from a single paint
  n._blend = null;
  try {
    if (n.kind === "group") item = buildGroup(n, container);
    else if (n.kind === "comp") return buildNode(creativelinkCompAsGroup(n), container);
    else if (n.kind === "shape") item = buildShape(n, container);
    else if (n.kind === "text") item = buildText(n, container);
    else if (n.kind === "image") item = buildImage(n, container);
    else if (n.kind === "sequence") item = buildImage(firstFrame(n), container);
    else if (n.kind === "adjustment") {
      creativelinkWarn('Adjustment layer "' + n.name + '" skipped: Illustrator has no adjustment layers');
      return null;
    } else {
      creativelinkWarn('Skipped "' + n.name + '": Illustrator can\'t build ' + n.kind + " nodes");
      return null;
    }
  } catch (e) {
    creativelinkWarn("Skipped " + n.kind + ' "' + n.name + '": ' + e + (e.line ? " (line " + e.line + ")" : ""));
    return null;
  }
  if (!item) return null;
  if (n.name) item.name = n.name;
  var op = (n.opacity === undefined ? 1 : n.opacity) * n._opacity;
  if (op < 1) item.opacity = op * 100;
  var blend = n._blend || n.blendMode;
  if (blend && blend !== "normal" && blend !== "passThrough") item.blendingMode = aiBlendFor(blend);
  if (n.effects && n.effects.length) applyEffects(item, n);
  A.count++;
  return item;
}

function firstFrame(n) {
  var files = n.files || [];
  if (files.length > 1) creativelinkWarn('"' + n.name + '": Illustrator gets the first of ' + files.length + " frames");
  return { kind: "image", name: n.name, file: files[0], x: n.x, y: n.y, width: n.width, height: n.height, rotation: 0 };
}

// Effects become live effects: drop shadow -> "Adobe Drop Shadow", outer/inner glow ->
// "Adobe Outer/Inner Glow", and inner shadow -> an edge Inner Glow. Inner effects go first, then glows, then drop shadows. Anything else is skipped with a warning.
var AI_EFFECT_ORDER = ["innerShadow", "innerGlow", "outerGlow", "dropShadow"];
function applyEffects(item, n) {
  var fx = n.effects;
  for (var pass = 0; pass < AI_EFFECT_ORDER.length; pass++) {
    for (var i = 0; i < fx.length; i++) {
      var e = fx[i];
      if (!e || e.type !== AI_EFFECT_ORDER[pass] || e.visible === false) continue;
      try {
        item.applyEffect(effectXml(e, n));
      } catch (err) {
        creativelinkWarn('"' + n.name + '": could not apply ' + e.type + " (" + err + ")");
      }
    }
  }
  for (var k = 0; k < fx.length; k++) {
    if (fx[k] && fx[k].visible !== false && creativelinkIndexOf(AI_EFFECT_ORDER, fx[k].type) < 0) creativelinkWarn('"' + n.name + '": ' + fx[k].type + " has no Illustrator equivalent; skipped");
  }
}

function effectXml(e, n) {
  if (e.type === "dropShadow") return aiDropShadowXml(e, A.sf);
  if (e.type === "innerShadow") {
    creativelinkWarn('"' + n.name + '": inner shadow approximated by an Inner Glow from the edges (Illustrator has no inner shadow; offset ignored)');
    return aiGlowXml(true, { rgb: e.rgb || [0, 0, 0], opacity: e.opacity, blendMode: e.blendMode || "multiply" }, e.blur || 0, 1, A.sf);
  }
  var g = e;
  if (e.gradient && e.gradient.stops && e.gradient.stops.length) {
    creativelinkWarn('"' + n.name + '": gradient ' + e.type + " uses its first colour in Illustrator");
    g = { rgb: e.gradient.stops[0].rgb, opacity: e.opacity, blendMode: e.blendMode };
  }
  if (e.type === "outerGlow") return aiGlowXml(false, g, e.size || 0, 0, A.sf);
  return aiGlowXml(true, g, e.size || 0, e.source === "center" ? 0 : 1, A.sf); // innerGlow
}

// ---- groups -----------------------------------------------------------------

function buildGroup(n, container) {
  var g = container.groupItems.add();
  var kids = n.children || [];
  for (var i = 0; i < kids.length; i++) buildNode(kids[i], g);
  var matte = n.matte && n.matte.node ? n.matte : null;
  if (matte && matte.visible) buildMatteArt(matte.node, g);
  if (g.pageItems.length === 0) {
    g.remove();
    return null;
  }
  if (matte) applyMatte(g, matte, n.name || "Group");
  var outer = g;
  if (n.mask && n.mask.length) {
    // a clip group has one clipping path: with both a matte and a mask, the mask clips an outer group
    if (g.clipped) {
      outer = container.groupItems.add();
      g.move(outer, ElementPlacement.PLACEATBEGINNING);
      g.name = (n.name || "Group") + " matte";
    }
    clipWithPaths(outer, n.mask);
  }
  // Photoshop's normal groups isolate their children's blending; pass-through groups don't.
  if (n.blendMode === "normal") {
    try {
      outer.isIsolated = true;
    } catch (e) {}
  }
  return outer;
}

// Top-most vector clip from subpaths. `clipped = true` only accepts a single path on top ("The top item in the
// group must be a path item", Illustrator 31), so a compound clip goes through Object > Clipping Mask > Make.
function clipWithPaths(g, subpaths) {
  var clip = makeGeometry(subpaths, g);
  if (clip.typename === "PathItem") {
    clip.clipping = true;
    g.clipped = true;
  } else if (!makeMask(g)) throw new Error("Illustrator refused the compound clipping path");
  return clip;
}

function cloneNode(n) {
  return LJSON.parse(LJSON.stringify(n));
}

// The matte's own artwork (matte.visible), drawn below the group's children.
function buildMatteArt(node, g) {
  var art = buildNode(cloneNode(node), g);
  if (art) art.move(g, ElementPlacement.PLACEATEND);
}

// Group `matte` -> clip group (SCHEMA). Shapes clip through the DOM; text and groups need Object > Clipping Mask >
// Make ("makeMask"), because `clipped = true` only accepts a path on top. Illustrator can't script opacity masks,
// so luma mattes clip by alpha, inverted mattes work only for shapes (an even-odd hole in a cover rectangle), and
// image mattes can't clip at all.
function applyMatte(g, m, name) {
  var node = m.node;
  if (node.kind === "comp") node = creativelinkCompAsGroup(node);
  if (node.kind === "image" || node.kind === "sequence") {
    creativelinkWarn('"' + name + '": Illustrator can\'t clip with an image matte; built unclipped');
    return;
  }
  if (m.type === "luma") creativelinkWarn('"' + name + '": luma matte built as an alpha clipping mask (Illustrator scripts can\'t make opacity masks)');
  if (node.kind === "shape" && node.subpaths && node.subpaths.length) {
    var subs = node.subpaths;
    if (m.inverted) {
      var vb = g.visibleBounds,
        pad = 10;
      var x0 = (vb[0] - A.left) * A.sf - pad,
        y0 = (A.top - vb[1]) * A.sf - pad;
      var b = creativelinkPathBounds(subs);
      var x1 = Math.max((vb[2] - A.left) * A.sf, b[2]) + pad,
        y1 = Math.max((A.top - vb[3]) * A.sf, b[3]) + pad;
      x0 = Math.min(x0, b[0] - pad);
      y0 = Math.min(y0, b[1] - pad);
      var inv = [creativelinkRectSubpath(x0, y0, x1 - x0, y1 - y0)];
      for (var i = 0; i < subs.length; i++) inv.push({ closed: true, op: "xor", points: subs[i].points });
      subs = inv;
    }
    var clip = clipWithPaths(g, subs);
    clip.name = (node.name || name) + " matte";
    return;
  }
  if (m.inverted) {
    creativelinkWarn('"' + name + '": Illustrator can only invert shape mattes; built unclipped');
    return;
  }
  if (g.pageItems.length < 1) return;
  var clipItem = buildNode(cloneNode(node), g); // on top
  if (!clipItem) return;
  if (!makeMask(g)) {
    creativelinkWarn('"' + name + '": Illustrator refused the ' + node.kind + " clipping mask; built unclipped");
    try {
      clipItem.remove();
    } catch (e) {}
  }
}

// Object > Clipping Mask > Make on all of g's items: Illustrator turns g itself into the clip group, with the
// top-most item (text, a compound path or a group) as the clipping path (verified on Illustrator 31).
function makeMask(g) {
  if (g.pageItems.length < 2) return false;
  try {
    A.doc.selection = null;
    A.doc.selection = aiToArray(g.pageItems);
    app.executeMenuCommand("makeMask");
  } catch (e) {
    return false;
  }
  try {
    A.doc.selection = null;
  } catch (e2) {}
  return !!g.clipped;
}

// ---- shapes -----------------------------------------------------------------

function makeGeometry(subpaths, container) {
  var subs = [];
  for (var i = 0; i < subpaths.length; i++) if (subpaths[i].points && subpaths[i].points.length) subs.push(subpaths[i]);
  if (!subs.length) throw new Error("empty path");
  for (var q = 1; q < subs.length; q++) if (subs[q].op === "intersect") return pathfinderGeometry(subs, q, container);
  // Photoshop combines subpaths with operations; Illustrator uses winding.
  // subtract -> opposite direction under non-zero; xor -> even-odd.
  var evenodd = false;
  for (var x = 1; x < subs.length; x++) if (subs[x].op === "xor") evenodd = true;
  if (!evenodd && subs.length > 1) {
    var ref = creativelinkSignedArea(subs[0].points) >= 0;
    for (var s = 1; s < subs.length; s++) {
      var same = (creativelinkSignedArea(subs[s].points) >= 0) === ref;
      var wantSame = subs[s].op !== "subtract";
      if (same !== wantSame) subs[s] = creativelinkReverseSubpath(subs[s]);
    }
  }
  if (subs.length === 1) {
    var p = container.pathItems.add();
    setPath(p, subs[0], false);
    return p;
  }
  var cp = container.compoundPathItems.add();
  // pathItems.add() inserts at the front; add in reverse so order is preserved
  for (var k = subs.length - 1; k >= 0; k--) setPath(cp.pathItems.add(), subs[k], evenodd);
  return cp;
}

// Winding can express add, subtract and xor but not intersect. From the first `intersect` subpath on, each run of
// subpaths with the same op is combined with everything below it by a Pathfinder effect (Effect > Pathfinder >
// Intersect/Add/Subtract/Exclude on a group, then Object > Expand Appearance)
//. The result is one path or compound path.
var AI_PATHFINDER = { add: "Live Pathfinder Add", subtract: "Live Pathfinder Subtract", intersect: "Live Pathfinder Intersect", xor: "Live Pathfinder Exclude" };
function pathfinderGeometry(subs, cut, container) {
  var acc = makeGeometry(subs.slice(0, cut), container);
  var i = cut;
  while (i < subs.length) {
    var op = AI_PATHFINDER[subs[i].op] ? subs[i].op : "add";
    var items = [acc];
    while (i < subs.length && (AI_PATHFINDER[subs[i].op] ? subs[i].op : "add") === op) {
      items.push(makeGeometry([{ closed: subs[i].closed, op: "add", points: subs[i].points }], container));
      i++;
    }
    acc = pathfinder(items, op, container);
    if (!acc) throw new Error("the shape's " + op + " is empty");
  }
  return acc;
}

// Runs a Pathfinder effect on items (back to front) grouped in container, expands it, and returns the resulting
// path or compound path in the group's place (null when nothing is left).
function pathfinder(items, op, container) {
  var g = container.groupItems.add();
  for (var k = 0; k < items.length; k++) {
    items[k].move(g, ElementPlacement.PLACEATBEGINNING);
    var targets = styleTargets(items[k]);
    for (var t = 0; t < targets.length; t++) {
      targets[t].filled = true;
      targets[t].fillColor = aiRgbColor([0, 0, 0]);
      targets[t].stroked = false;
    }
  }
  A.doc.selection = null;
  A.doc.selection = [g];
  app.executeMenuCommand(AI_PATHFINDER[op]);
  app.executeMenuCommand("expandStyle");
  var sel = A.doc.selection;
  var res = sel && sel.length ? sel[0] : g;
  A.doc.selection = null;
  return collapseToGeometry(res);
}

// An expanded result (a group of paths and compound paths, or a single item) -> one PathItem or CompoundPathItem
// at the same place in the stacking order.
function collapseToGeometry(res) {
  if (res.typename === "PathItem" || res.typename === "CompoundPathItem") return res;
  var parts = [];
  (function collect(it) {
    if (it.typename === "PathItem" || it.typename === "CompoundPathItem") parts.push(it);
    else if (it.typename === "GroupItem") for (var i = 0; i < it.pageItems.length; i++) collect(it.pageItems[i]);
  })(res);
  if (!parts.length) {
    res.remove();
    return null;
  }
  var out;
  if (parts.length === 1) {
    out = parts[0];
    out.move(res, ElementPlacement.PLACEBEFORE);
  } else {
    out = res.parent.compoundPathItems.add();
    out.move(res, ElementPlacement.PLACEBEFORE);
    for (var p = 0; p < parts.length; p++) {
      if (parts[p].typename === "PathItem") parts[p].move(out, ElementPlacement.PLACEATEND);
      else {
        var sub = aiToArray(parts[p].pathItems);
        for (var s = 0; s < sub.length; s++) sub[s].move(out, ElementPlacement.PLACEATEND);
      }
    }
  }
  res.remove();
  return out;
}

function setPath(p, sp, evenodd) {
  var anchors = [];
  for (var i = 0; i < sp.points.length; i++) anchors.push([X(sp.points[i][0]), Y(sp.points[i][1])]);
  p.setEntirePath(anchors);
  for (var j = 0; j < sp.points.length; j++) {
    var q = sp.points[j];
    var pp = p.pathPoints[j];
    pp.pointType = isSmooth(q) ? PointType.SMOOTH : PointType.CORNER;
    pp.leftDirection = [X(q[2]), Y(q[3])];
    pp.rightDirection = [X(q[4]), Y(q[5])];
  }
  p.closed = !!sp.closed;
  if (evenodd) p.evenodd = true;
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

function styleTargets(item) {
  if (item.typename === "CompoundPathItem") return aiToArray(item.pathItems);
  return [item];
}

function plain(p) {
  return creativelinkPaintOpacity(p) >= 0.999 && creativelinkPaintBlend(p) === "normal";
}

// Illustrator's DOM allows one fill and one stroke per item and no per-paint opacity or blend. Anything more
// becomes a stack group of single-paint duplicates. A lone paint folds into the item.
function needsStack(n, fills, strokes) {
  if (fills.length > 1 || strokes.length > 1) return true;
  var f = fills[0],
    s = strokes[0] ? strokes[0].paint : null;
  if (f && s) {
    if (f.type === "gradient" && s.type === "gradient") return true; // one gradient transform per item
    return !plain(f) || !plain(s);
  }
  var only = f || s;
  if (!only || plain(only)) return false;
  if (creativelinkPaintBlend(only) === "normal") {
    n._opacity = creativelinkPaintOpacity(only);
    return false;
  }
  if (!n.blendMode || n.blendMode === "normal") {
    n._opacity = creativelinkPaintOpacity(only);
    n._blend = creativelinkPaintBlend(only);
    return false;
  }
  return true;
}

function buildShape(n, container) {
  var fills = n.fills || [],
    strokes = n.strokes || [];
  if (!needsStack(n, fills, strokes)) {
    if (n["boolean"] && n["boolean"].operands && n["boolean"].operands.length > 1) {
      var live = liveBoolean(n, container, fills[0], strokes[0]);
      if (live) return live;
    }
    var item = makeGeometry(n.subpaths, container);
    stylePiece(item, fills[0], strokes[0], n.name);
    return item;
  }
  var g = container.groupItems.add();
  // the geometry is built once (a Pathfinder intersect is slow) and duplicated for each paint
  var geo = makeGeometry(n.subpaths, g);
  var i;
  for (i = 0; i < fills.length; i++) {
    var fp = geo.duplicate(g, ElementPlacement.PLACEATBEGINNING);
    stylePiece(fp, fills[i], null, n.name);
    pieceProps(fp, n.name + "_fill " + (i + 1), fills[i]);
  }
  for (i = 0; i < strokes.length; i++) {
    var sp = geo.duplicate(g, ElementPlacement.PLACEATBEGINNING);
    stylePiece(sp, null, strokes[i], n.name);
    pieceProps(sp, n.name + "_stroke " + (i + 1), strokes[i].paint);
  }
  if (g.pageItems.length === 1) {
    geo.move(g, ElementPlacement.PLACEBEFORE);
    g.remove();
    return geo;
  }
  geo.remove();
  return g;
}

// Shape `boolean` -> a live Pathfinder effect on a group of the operands (Effect > Pathfinder, Illustrator's
// scriptable live boolean). Every operand gets the shape's paint so the result is painted the same whichever
// operand Illustrator takes its paint from. Nested booleans become nested groups. Falls back to the flattened
// subpaths (null) when the live result's bounds don't match them.
function liveBoolean(n, container, fill, stroke) {
  var g = null;
  try {
    g = liveBooleanGroup(n["boolean"], container, fill, stroke, n.name);
    if (!g) return null;
    var want = creativelinkPathBounds(n.subpaths),
      vb = g.visibleBounds;
    var pad = stroke ? L(stroke.width) / 2 + 1 : 1;
    var got = [(vb[0] - A.left) * A.sf, (A.top - vb[1]) * A.sf, (vb[2] - A.left) * A.sf, (A.top - vb[3]) * A.sf];
    for (var k = 0; k < 4; k++)
      if (Math.abs(got[k] - want[k]) > pad * A.sf + 1) throw new Error("live result doesn't match the flattened shape");
    return g;
  } catch (e) {
    if (g) {
      try {
        g.remove();
      } catch (e2) {}
    }
    creativelinkWarn('"' + n.name + '": built from its flattened path, not as a live boolean (' + e.message + ")");
    return null;
  }
}

function liveBooleanGroup(b, container, fill, stroke, name) {
  var cmd = AI_PATHFINDER[b.op];
  if (!cmd) throw new Error("unknown boolean op " + b.op);
  var g = container.groupItems.add();
  g.name = name;
  for (var i = 0; i < b.operands.length; i++) {
    var o = b.operands[i];
    var piece = null;
    if (o.kind === "shape" && o["boolean"] && o["boolean"].operands && o["boolean"].operands.length > 1) piece = liveBooleanGroup(o["boolean"], g, fill, stroke, o.name || name);
    else if (o.kind === "shape" && o.subpaths && o.subpaths.length) {
      piece = makeGeometry(o.subpaths, g);
      stylePiece(piece, fill, stroke, name);
    } else throw new Error("operand " + (o.name || i) + " is not a shape");
    if (o.name) piece.name = o.name;
  }
  A.doc.selection = null;
  A.doc.selection = [g];
  app.executeMenuCommand(cmd);
  A.doc.selection = null;
  // scripts can't see live effects: the note lets ai-read.jsx send this group back as a `boolean`
  g.note = "creativelink:boolean " + b.op;
  return g;
}

function pieceProps(item, name, paint) {
  item.name = name;
  var op = creativelinkPaintOpacity(paint);
  if (op < 1) item.opacity = op * 100;
  var b = creativelinkPaintBlend(paint);
  if (b !== "normal") item.blendingMode = aiBlendFor(b);
}

function stylePiece(item, fill, stroke, name) {
  var targets = styleTargets(item);
  var fillColor = fill ? toAiPaint(fill) : null;
  var strokeColor = stroke ? toAiPaint(stroke.paint) : null;
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (fillColor) {
      t.filled = true;
      t.fillColor = fillColor;
    } else t.filled = false;
    if (strokeColor) {
      var st = stroke;
      t.stroked = true;
      t.strokeColor = strokeColor;
      t.strokeWidth = L(st.width);
      t.strokeCap = aiCap(st.cap);
      t.strokeJoin = aiJoin(st.join);
      if (st.miterLimit) t.strokeMiterLimit = Math.max(1, st.miterLimit);
      if (st.dashes && st.dashes.length) {
        var d = [];
        for (var k = 0; k < st.dashes.length; k++) d.push(L(st.dashes[k]));
        t.strokeDashes = d;
        if (st.dashOffset) t.strokeDashOffset = L(st.dashOffset);
      }
    } else t.stroked = false;
  }
  if (fill && fill.type === "gradient" && fillColor) applyGradientVector(item, fill, false);
  else if (stroke && stroke.paint && stroke.paint.type === "gradient" && strokeColor) applyGradientVector(item, stroke.paint, true);
  if (stroke && stroke.align && stroke.align !== "center") creativelinkWarn('"' + name + '": Illustrator scripting cannot set stroke alignment; using center');
}

function aiCap(c) {
  if (c === "round") return StrokeCap.ROUNDENDCAP;
  if (c === "square") return StrokeCap.PROJECTINGENDCAP;
  return StrokeCap.BUTTENDCAP;
}

function aiJoin(j) {
  if (j === "round") return StrokeJoin.ROUNDENDJOIN;
  if (j === "bevel") return StrokeJoin.BEVELENDJOIN;
  return StrokeJoin.MITERENDJOIN;
}

function toAiPaint(p) {
  if (!p) return null;
  if (p.type === "solid") return aiRgbColor(p.rgb);
  if (p.type === "gradient") return makeGradient(p);
  return null;
}

function makeGradient(p) {
  var g = A.doc.gradients.add();
  g.name = "CreativeLink " + new Date().getTime() + Math.floor(Math.random() * 1000);
  g.type = p.gradient === "radial" ? GradientType.RADIAL : GradientType.LINEAR;
  var stops = p.stops;
  while (g.gradientStops.length < stops.length) g.gradientStops.add();
  for (var i = 0; i < stops.length; i++) {
    var gs = g.gradientStops[i];
    gs.rampPoint = Math.max(0, Math.min(100, stops[i].at * 100));
    gs.midPoint = Math.max(13, Math.min(87, (stops[i].mid === undefined ? 0.5 : stops[i].mid) * 100));
    gs.color = aiRgbColor(stops[i].rgb);
    try {
      gs.opacity = (stops[i].opacity === undefined ? 1 : stops[i].opacity) * 100;
    } catch (e) {}
  }
  var gc = new GradientColor();
  gc.gradient = g;
  return gc;
}

// Illustrator ignores origin/angle/length assigned through GradientColor, and only the first
// gradient-only transform per object takes effect. So: measure the current gradient vector and apply
// one similarity transform (gradient flag only, about the document origin) that maps it onto the source.
function applyGradientVector(item, p, isStroke) {
  var probe = item.typename === "CompoundPathItem" ? item.pathItems[0] : item;
  var s1 = [X(p.start[0]), Y(p.start[1])],
    e1 = [X(p.end[0]), Y(p.end[1])];
  try {
    var v = aiGradientVector(isStroke ? probe.strokeColor : probe.fillColor),
      s0 = v[0],
      e0 = v[1];
    var len0 = Math.sqrt(Math.pow(e0[0] - s0[0], 2) + Math.pow(e0[1] - s0[1], 2));
    var len1 = Math.sqrt(Math.pow(e1[0] - s1[0], 2) + Math.pow(e1[1] - s1[1], 2));
    if (len0 < 0.001 || len1 < 0.001) return;
    var th = Math.atan2(e1[1] - s1[1], e1[0] - s1[0]) - Math.atan2(e0[1] - s0[1], e0[0] - s0[0]);
    var k = len1 / len0;
    var m = app.getIdentityMatrix();
    m.mValueA = k * Math.cos(th);
    m.mValueB = k * Math.sin(th);
    m.mValueC = -m.mValueB;
    m.mValueD = m.mValueA;
    m.mValueTX = s1[0] - (m.mValueA * s0[0] + m.mValueC * s0[1]);
    m.mValueTY = s1[1] - (m.mValueB * s0[0] + m.mValueD * s0[1]);
    // transform(matrix, positions, fillPatterns, fillGradients, strokePattern, lineWidths, about)
    if (isStroke) item.transform(m, false, false, false, true, 1, Transformation.DOCUMENTORIGIN);
    else item.transform(m, false, false, true, false, 1, Transformation.DOCUMENTORIGIN);
  } catch (e) {
    creativelinkWarn("Could not position gradient: " + e);
  }
}

// ---- text -------------------------------------------------------------------

function buildText(n, container) {
  var tf;
  if (n.frame.type === "path") tf = pathText(n, container);
  else if (n.frame.type === "area") {
    var box = container.pathItems.rectangle(Y(n.frame.y), X(n.frame.x), L(n.frame.width), L(n.frame.height));
    tf = container.textFrames.areaText(box);
  } else tf = container.textFrames.pointText([X(n.frame.x), Y(n.frame.y)]);
  tf.contents = n.text;
  var runs = n.runs || [];
  if (runs.length) {
    applyStyle(tf.textRange.characterAttributes, runs[0]);
    if (runs.length > 1) {
      var map = charIndexMap(n.text, tf.characters.length);
      for (var r = 1; r < runs.length; r++) {
        for (var c = runs[r].from; c < runs[r].to; c++) {
          var idx = map[c];
          if (idx === undefined || idx < 0 || idx >= tf.characters.length) continue;
          applyStyle(tf.characters[idx].characterAttributes, runs[r]);
        }
      }
    }
  }
  applyKerns(tf, n.text, runs);
  tf.textRange.paragraphAttributes.justification = aiJustification(n.align);
  if (n.direction === "rtl") {
    try {
      tf.textRange.paragraphAttributes.paragraphDirection = ParagraphDirectionType.RIGHT_TO_LEFT_DIRECTION;
    } catch (e) {
      creativelinkWarn('"' + n.name + '": could not set right-to-left direction (' + e + ")");
    }
  }
  // point text turns about its anchor, area text about the centre of its box
  if (n.frame.type !== "path" && n.rotation && Math.abs(n.rotation) > 0.01) {
    if (n.frame.type === "point") {
      var before = tf.anchor;
      tf.rotate(-n.rotation);
      var after = tf.anchor;
      tf.translate(before[0] - after[0], before[1] - after[1]);
    } else tf.rotate(-n.rotation);
  }
  var gf = n.fills && n.fills.length ? n.fills[n.fills.length - 1] : null;
  if (gf && gf.type === "gradient") return gradientText(n, tf, container, gf);
  return tf;
}

// Manual kerning: SCHEMA `kern` is the space after a character; Illustrator's characters[i].kerning is the space
// before character i (verified on Illustrator 31), so a run's kern goes on the following characters.
function applyKerns(tf, text, runs) {
  var map = null;
  for (var r = 0; r < runs.length; r++) {
    var k = runs[r].kern;
    if (!k) continue;
    if (!map) map = charIndexMap(text, tf.characters.length);
    for (var c = runs[r].from; c < runs[r].to; c++) {
      var idx = map[c];
      if (idx === undefined || idx < 0 || idx + 1 >= tf.characters.length) continue;
      try {
        tf.characters[idx + 1].kerning = Math.round(k);
      } catch (e) {}
    }
  }
}

// Gradient text fills set by script render black in Illustrator 31 (a GradientColor character fill is stored
// but drawn black, whatever its origin and length). So the live text clips a gradient rectangle instead: a
// clip group with the text as clipping path in After Effects with a text matte. The reader
// turns this pattern back into text `fills`.
var AI_TEXT_GRADIENT_SUFFIX = " gradient fill";
function gradientText(n, tf, container, paint) {
  var g = container.groupItems.add();
  tf.move(g, ElementPlacement.PLACEATBEGINNING);
  tf.name = n.name || "Text";
  var vb = tf.visibleBounds,
    pad = 2;
  var rect = g.pathItems.rectangle(vb[1] + pad, vb[0] - pad, vb[2] - vb[0] + 2 * pad, vb[1] - vb[3] + 2 * pad);
  rect.move(g, ElementPlacement.PLACEATEND);
  rect.name = (n.name || "Text") + AI_TEXT_GRADIENT_SUFFIX;
  stylePiece(rect, paint, null, n.name);
  if (!makeMask(g)) {
    creativelinkWarn('"' + n.name + '": gradient text fill could not be built; using the first stop colour');
    rect.remove();
    tf.move(g, ElementPlacement.PLACEBEFORE);
    g.remove();
    return tf;
  }
  return g;
}

// Source character index -> Illustrator character index (Illustrator may not count line breaks).
function charIndexMap(text, aiCount) {
  var map = [];
  if (aiCount === text.length) {
    for (var i = 0; i < text.length; i++) map.push(i);
    return map;
  }
  var k = 0;
  for (var j = 0; j < text.length; j++) {
    var ch = text.charAt(j);
    if (ch === "\r" || ch === "\n" || ch === "\u0003") map.push(-1);
    else map.push(k++);
  }
  return map;
}

// PostScript name first; then family + style ("Inter" + "Semi Bold" -> "Inter-SemiBold"), then the family.
// Path type on a new path: the brackets go from distances along the path to Illustrator's T values
// (segment index + bezier t). Illustrator keeps the end bracket just short of the last point.
function pathText(n, container) {
  var sp = n.frame.path;
  if (!sp || !sp.points || sp.points.length < 2) throw new Error("text path has fewer than 2 points");
  var p = container.pathItems.add();
  setPath(p, sp, false);
  p.filled = false;
  p.stroked = false;
  var len = creativelinkPathLength(sp);
  var segs = creativelinkSegmentCount(sp);
  var s = typeof n.frame.start === "number" ? n.frame.start : 0;
  var e = typeof n.frame.end === "number" ? n.frame.end : len;
  var t0 = s > 0 ? creativelinkTAtLength(sp, s).T : 0;
  var t1 = e < len - 1e-6 ? creativelinkTAtLength(sp, e).T : segs;
  return container.textFrames.pathText(p, Math.max(0, Math.min(t0, segs - 0.01)), Math.max(0.01, Math.min(t1, segs - 0.01)));
}

// Variable-font instances (generated names such as "Inter_650.000wght_0ital") can't be set by script:
// use the family's named instance nearest to the requested design vector.
function nearestInstance(run) {
  var axes = creativelinkFontAxes(run.font);
  if (!axes) return null;
  var prefix = run.font.split("_")[0];
  if (!A.instances) A.instances = {};
  var list = A.instances[prefix];
  if (!list) {
    list = [];
    var fonts = app.textFonts;
    for (var i = 0; i < fonts.length; i++) {
      var f = fonts[i];
      if (f.name.indexOf(prefix + "-") === 0 || (run.family && f.family === run.family)) list.push(f);
    }
    A.instances[prefix] = list;
  }
  var want = run.axisVector,
    italic = axes.ital === 1 || /italic/i.test(prefix);
  var styles = typeof axes.wght === "number" ? creativelinkWeightStyles(axes.wght) : [];
  var best = null,
    bestD = Infinity;
  for (var k = 0; k < list.length; k++) {
    var d = 0,
      v = aiAxisVector(list[k]);
    if (want && v && v.length === want.length) for (var j = 0; j < v.length; j++) d += Math.abs(v[j] - want[j]);
    else d = creativelinkIndexOf(styles, String(list[k].style).replace(/\s*Italic$/i, "")) >= 0 ? 0 : 1000;
    if (/italic/i.test(list[k].style) !== italic) d += 0.5;
    if (list[k].name.indexOf(prefix + "-") !== 0) d += 0.25;
    if (d < bestD) {
      bestD = d;
      best = list[k];
    }
  }
  return best;
}

function findFont(run) {
  var names = [];
  if (run.font && creativelinkFontAxes(run.font)) {
    var inst = nearestInstance(run);
    if (inst) {
      var key = "~axes " + run.font;
      if (!A.missingFonts[key]) {
        creativelinkWarn("Illustrator scripts can't set variable font axes; " + run.font + " became the nearest named style, " + inst.name + ".");
        A.missingFonts[key] = true;
      }
      return inst;
    }
  }
  if (run.font) names.push(run.font);
  if (run.family) {
    var fam = run.family.replace(/\s+/g, "");
    if (run.style) names.push(fam + "-" + run.style.replace(/\s+/g, ""));
    names.push(fam);
  }
  for (var i = 0; i < names.length; i++) {
    try {
      return app.textFonts.getByName(names[i]);
    } catch (e) {}
  }
  return null;
}

function applyStyle(ca, run) {
  if (run.font || run.family) {
    var key = run.font || run.family;
    var font = A.missingFonts[key] ? null : findFont(run);
    if (font) {
      ca.textFont = font;
      if (run.font && font.name !== run.font && !creativelinkFontAxes(run.font) && !A.missingFonts["~" + key]) {
        creativelinkWarn("Font " + run.font + " is not installed in Illustrator; using " + font.name);
        A.missingFonts["~" + key] = true;
      }
    } else if (!A.missingFonts[key]) {
      creativelinkWarn("Font " + key + " is not installed in Illustrator");
      A.missingFonts[key] = true;
    }
  }
  if (run.size) ca.size = Math.max(0.1, L(run.size));
  if (run.rgb) ca.fillColor = aiRgbColor(run.rgb);
  ca.tracking = Math.round(run.tracking || 0);
  if (run.leading) {
    ca.autoLeading = false;
    ca.leading = L(run.leading);
  } else ca.autoLeading = true;
  if (run.baselineShift) ca.baselineShift = L(run.baselineShift);
  if (run.hScale) ca.horizontalScale = run.hScale;
  if (run.vScale) ca.verticalScale = run.vScale;
  try {
    if (run.caps === "allCaps") ca.capitalization = FontCapsOption.ALLCAPS;
    else if (run.caps === "smallCaps") ca.capitalization = FontCapsOption.SMALLCAPS;
    else if (run.caps) ca.capitalization = FontCapsOption.NORMALCAPS;
    if (run.baseline === "superscript") ca.baselinePosition = FontBaselineOption.SUPERSCRIPT;
    else if (run.baseline === "subscript") ca.baselinePosition = FontBaselineOption.SUBSCRIPT;
    else if (run.baseline) ca.baselinePosition = FontBaselineOption.NORMALBASELINE;
    if (run.underline !== undefined) ca.underline = !!run.underline;
    if (run.strike !== undefined) ca.strikeThrough = !!run.strike;
  } catch (e) {}
  try {
    ca.kerningMethod = aiKerningMethod(run.kerning);
  } catch (e2) {}
  // character stroke: Illustrator draws it centred, over the fill; it has no per-character stroke opacity
  try {
    if (run.stroke && run.stroke.rgb && run.stroke.width > 0) {
      ca.strokeColor = aiRgbColor(run.stroke.rgb);
      ca.strokeWeight = L(run.stroke.width);
      if (run.stroke.overFill === false && !A.warnedOverFill) {
        creativelinkWarn("Illustrator scripts can't put a text stroke below the fill; it is drawn over the fill");
        A.warnedOverFill = true;
      }
    } else ca.strokeColor = new NoColor();
  } catch (e3) {}
}

function aiKerningMethod(k) {
  if (k === "optical") return AutoKernType.OPTICAL;
  if (k === "none") return AutoKernType.NOAUTOKERN;
  return AutoKernType.AUTO;
}

function aiJustification(a) {
  if (a === "center") return Justification.CENTER;
  if (a === "right") return Justification.RIGHT;
  if (a === "justifyAll") return Justification.FULLJUSTIFY;
  if (a === "justifyLeft") return Justification.FULLJUSTIFYLASTLINELEFT;
  if (a === "justifyCenter") return Justification.FULLJUSTIFYLASTLINECENTER;
  if (a === "justifyRight") return Justification.FULLJUSTIFYLASTLINERIGHT;
  return Justification.LEFT;
}

// ---- images -----------------------------------------------------------------

function buildImage(n, container) {
  if (n.fit && n.fit.mode && n.fit.imageWidth > 0 && n.fit.imageHeight > 0) return buildFittedImage(n, container);
  var f = new File(n.file);
  if (!f.exists) throw new Error("missing image " + n.file);
  var pi = container.placedItems.add();
  pi.file = f;
  pi.width = L(n.width);
  pi.height = L(n.height);
  pi.position = [X(n.x), Y(n.y)];
  // temp files are deleted after the transfer, so embed the pixels
  var before = container.pageItems.length;
  pi.embed();
  var embedded = container.pageItems[0];
  if (container.pageItems.length !== before || !embedded) return null;
  if (n.rotation && Math.abs(n.rotation) > 0.01) embedded.rotate(-n.rotation); // about its centre
  return embedded;
}

// Places and embeds an image file at a box (model units), unrotated. Returns the embedded raster.
function placeImage(file, box, container) {
  var pi = container.placedItems.add();
  pi.file = file;
  pi.width = L(box.width);
  pi.height = L(box.height);
  pi.position = [X(box.x), Y(box.y)];
  var before = container.pageItems.length;
  pi.embed();
  var embedded = container.pageItems[0];
  if (container.pageItems.length !== before || !embedded) return null;
  return embedded;
}

// Image `fit` (normally only sent to Ae and Figma): the original image scaled per mode inside a clip group the
// size of the frame, then turned about the frame centre.
function buildFittedImage(n, container) {
  var f = new File(n.file);
  if (!f.exists) throw new Error("missing image " + n.file);
  var fit = n.fit,
    iw = fit.imageWidth,
    ih = fit.imageHeight;
  var fx = n.x,
    fy = n.y,
    fw = n.width,
    fh = n.height;
  var boxes = [];
  var mode = fit.mode;
  if (mode === "fill" || mode === "fit") {
    var s = mode === "fill" ? Math.max(fw / iw, fh / ih) : Math.min(fw / iw, fh / ih);
    boxes.push({ x: fx + (fw - iw * s) / 2, y: fy + (fh - ih * s) / 2, width: iw * s, height: ih * s });
  } else if (mode === "tile") {
    var tw = iw * (fit.scale || 1),
      th = ih * (fit.scale || 1);
    var cols = Math.ceil(fw / tw),
      rows = Math.ceil(fh / th);
    if (cols * rows > 400) {
      creativelinkWarn('"' + n.name + '": too many tiles (' + cols * rows + "); the image fills the frame instead");
      var s2 = Math.max(fw / iw, fh / ih);
      boxes.push({ x: fx + (fw - iw * s2) / 2, y: fy + (fh - ih * s2) / 2, width: iw * s2, height: ih * s2 });
    } else for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) boxes.push({ x: fx + c * tw, y: fy + r * th, width: tw, height: th });
  } else if (mode === "crop" && fit.transform && fit.transform.length === 2) {
    // Figma imageTransform maps the frame's unit square to the image's: image = T * frame. Its inverse puts the
    // image's unit square in frame units (rotation in T is not supported: only its scale and offset are used).
    var T = fit.transform,
      a = T[0][0],
      e = T[1][1];
    if (Math.abs(T[0][1]) > 1e-6 || Math.abs(T[1][0]) > 1e-6) creativelinkWarn('"' + n.name + '": rotated image crops are approximated in Illustrator');
    if (Math.abs(a) < 1e-9 || Math.abs(e) < 1e-9) throw new Error("degenerate crop transform");
    var u0 = -T[0][2] / a,
      v0 = -T[1][2] / e;
    boxes.push({ x: fx + u0 * fw, y: fy + v0 * fh, width: fw / a, height: fh / e });
  } else boxes.push({ x: fx, y: fy, width: fw, height: fh }); // stretch (and unknown modes)
  var g = container.groupItems.add();
  for (var i = 0; i < boxes.length; i++) placeImage(f, boxes[i], g);
  if (!g.pageItems.length) {
    g.remove();
    return null;
  }
  var clip = clipWithPaths(g, [creativelinkRectSubpath(fx, fy, fw, fh)]);
  clip.name = (n.name || "Image") + " frame";
  if (n.rotation && Math.abs(n.rotation) > 0.01) {
    // rotate, then move the frame's centre (the centre of its rotated bounds) back where it was
    var cx = X(fx + fw / 2),
      cy = Y(fy + fh / 2);
    g.rotate(-n.rotation);
    var cb = clip.geometricBounds;
    g.translate(cx - (cb[0] + cb[2]) / 2, cy - (cb[1] + cb[3]) / 2);
  }
  return g;
}

// Guide objects that aren't straight lines (SCHEMA guides `nodes`): each subpath becomes a path guide.
function buildGuideNodes(nodes, layer, created) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.kind === "comp") n = creativelinkCompAsGroup(n);
    if (n.kind === "group") {
      buildGuideNodes(n.children || [], layer, created);
      continue;
    }
    var subs = null;
    if (n.kind === "shape") subs = n.subpaths;
    else if (n.kind === "text" && n.frame && n.frame.type === "path") subs = [n.frame.path];
    if (!subs || !subs.length) {
      creativelinkWarn('Guide "' + n.name + '" skipped: only paths can become guides');
      continue;
    }
    for (var s = 0; s < subs.length; s++) {
      if (!subs[s] || !subs[s].points || subs[s].points.length < 2) continue;
      var p = layer.pathItems.add();
      setPath(p, subs[s], false);
      p.filled = false;
      p.stroked = false;
      p.guides = true;
      if (n.name) p.name = n.name;
      created.push(p);
    }
  }
}
