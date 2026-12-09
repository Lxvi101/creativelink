// Builds a CreativeLink document (see SCHEMA.md) as native After Effects layers.
// Model unit = 1 px and the artboard's top-left is the comp's top-left.
//   shapes   -> shape layers (native Rectangle/Ellipse from `hint`, Merge Paths for subpath ops)
//   text     -> text layers (a run per characterRange), images/sequences -> footage layers
//   groups   -> args.groupMode: "merge" (default) one shape layer per top-level group, frames
//               dissolved; "split" a null per group with the children parented to it; "single" every vector
//               node in one shape layer. Group masks become alpha track mattes
//   comp     -> precomp; a Figma component becomes one shared precomp with its text in Essential Graphics.
//               Gradient colours go in through a generated .ffx preset (see jsx/lib/ae.jsx).
//   args.update -> restyle the selected text layers and shape properties instead
//   adjustment -> a comp-sized adjustment layer with the matching effect; group `matte` -> a track matte
//   layer styles -> Layer Styles menu commands on the selected layers of the comp in the viewer, applied
//               after the build (like gradient presets), then set by match name.
// One undo group; the new layers end up selected; nothing is saved.

var B = {}; // build state

function main(args) {
  var doc = LJSON.parse(creativelinkRead(args.input));
  upgradeDoc(doc);
  if (!app.project) app.newProject();
  var mode = "merge"; // the default
  if (args.groupMode === "split" || args.groupMode === "single") mode = args.groupMode;
  B = {
    args: args,
    doc: doc,
    count: 0,
    created: [], // every layer made in the target comp, for selection
    footage: {},
    groupMode: mode,
    placeholders: args.placeholders !== false,
    tmpDir: args.tmpDir || Folder.temp.fsName,
    warned: {},
    viewerComp: null,
  };
  rememberSettings(args);
  var kind = doc.kind || "layers";
  app.beginUndoGroup(args.update ? "CreativeLink: update properties" : "CreativeLink: from " + sourceLabel(doc.source));
  try {
    if (args.update) return runUpdate(doc);
    if (kind === "artboard") return buildArtboard(doc);
    if (kind === "guides") return buildGuides(doc);
    if (kind === "swatches") return buildSwatches(doc);
    if (kind === "file") return buildFile(doc);
    if (kind === "sequence" || kind === "layers") return buildLayers(doc);
    return creativelinkError("UNSUPPORTED", "After Effects can't build a " + kind + " document.");
  } finally {
    app.endUndoGroup();
  }
}

// The group tools (jsx/ae-tools.jsx) fall back to the last builder settings they saw.
function rememberSettings(args) {
  try {
    if (typeof args.collapse === "boolean") app.settings.saveSetting("CreativeLink", "collapse", args.collapse ? "1" : "0");
  } catch (e) {}
}

function sourceLabel(s) {
  if (s === "illustrator") return "Illustrator";
  if (s === "photoshop") return "Photoshop";
  if (s === "figma") return "Figma";
  if (s === "aftereffects") return "After Effects";
  return "CreativeLink";
}

// Some After Effects errors can't be turned into a string with `+`; read their parts one by one.
function errorText(e) {
  var msg = "";
  try {
    msg = e && e.message !== undefined ? String(e.message) : String(e);
  } catch (x) {
    msg = "unknown error";
  }
  var line = null;
  try {
    line = typeof e.line === "number" ? e.line : null;
  } catch (x2) {}
  return msg + (line ? " (line " + line + ")" : "");
}

function warnOnce(key, msg) {
  if (B.warned[key]) return;
  B.warned[key] = true;
  creativelinkWarn(msg);
}

// creativelink/1 -> creativelink/2: `fill`/`stroke` become one-element arrays.
function upgradeDoc(doc) {
  function walk(nodes) {
    if (!nodes) return;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (!n.fills) n.fills = n.fill ? [n.fill] : [];
      if (!n.strokes) n.strokes = n.stroke ? [n.stroke] : [];
      if (n.children) walk(n.children);
    }
  }
  walk(doc.nodes);
  if (!doc.artboard) doc.artboard = { name: "CreativeLink", width: 1920, height: 1080 };
  return doc;
}

// ---- comps ---------------------------------------------------------------------------

function uniqueCompName(base) {
  var names = {};
  for (var i = 1; i <= app.project.numItems; i++) names[app.project.item(i).name] = true;
  if (!names[base]) return base;
  for (var n = 2; n < 10000; n++) if (!names[base + " " + n]) return base + " " + n;
  return base;
}

function solidOf(paint) {
  if (!paint) return null;
  if (paint.type === "solid") return paint.rgb;
  if (paint.type === "gradient" && paint.stops && paint.stops.length) return paint.stops[0].rgb;
  return null;
}

function newComp(ab, name) {
  var w = Math.round(aeClamp(ab.width || 1920, 4, 30000)),
    h = Math.round(aeClamp(ab.height || 1080, 4, 30000));
  var fps = ab.frameRate > 0 ? ab.frameRate : 30;
  var dur = ab.duration > 0 ? ab.duration : 10;
  var comp = app.project.items.addComp(uniqueCompName(name || ab.name || "CreativeLink"), w, h, 1, dur, fps);
  var bg = solidOf(ab.background);
  if (bg) comp.bgColor = aeColor(bg);
  return comp;
}

function targetComp(doc) {
  var comp = aeActiveComp();
  if (comp) return comp;
  comp = newComp(doc.artboard);
  comp.openInViewer();
  return comp;
}

function buildArtboard(doc) {
  var comp = newComp(doc.artboard);
  comp.openInViewer();
  return { created: 1, document: comp.name };
}

// Straight guides become comp guides. Guide `nodes` (Illustrator rectangle or path guides, SCHEMA "guides") become
// guide layers stroked in Ae's guide colour; a degenerate straight one becomes a comp guide.
function buildGuides(doc) {
  var comp = targetComp(doc);
  B.comp = comp;
  B.placeholders = false;
  var n = 0;
  var guides = doc.guides || [];
  for (var i = 0; i < guides.length; i++) {
    var g = guides[i];
    if (typeof g.position !== "number") continue;
    try {
      comp.addGuide(g.orientation === "vertical" ? 1 : 0, g.position);
      n++;
    } catch (e) {
      creativelinkWarn("Guide at " + g.position + " failed: " + errorText(e));
    }
  }
  var shapes = [];
  collectGuideShapes(doc.nodes || [], shapes);
  if (shapes.length) {
    var rgb = guideColour();
    aeDeselectAll(comp);
    for (var k = 0; k < shapes.length; k++) {
      var sh = shapes[k];
      var line = straightGuide(sh);
      if (line) {
        if (line.position < 0) continue;
        try {
          comp.addGuide(line.orientation === "vertical" ? 1 : 0, line.position);
          n++;
        } catch (e2) {}
        continue;
      }
      var node = { kind: "shape", name: sh.name || "Guide", opacity: 1, blendMode: "normal", subpaths: sh.subpaths, hint: sh.hint, fills: [], strokes: [{ paint: { type: "solid", rgb: rgb, opacity: 1 }, width: 0.5, cap: "round", join: "round" }] };
      try {
        var made = buildShapeLayer(node, { comp: comp, opacity: 1, matte: null, top: false });
        if (made && made.length) {
          made[0].guideLayer = true;
          aeSetNote(made[0], "guide", {});
          n++;
        }
      } catch (e3) {
        creativelinkWarn('Guide "' + (sh.name || "") + '" failed: ' + errorText(e3));
      }
    }
    for (var s = 0; s < B.created.length; s++) {
      try {
        B.created[s].selected = true;
      } catch (e4) {}
    }
  }
  return { created: n, document: comp.name };
}

function collectGuideShapes(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var nd = nodes[i];
    if (!nd) continue;
    if (nd.kind === "shape" && nd.subpaths && nd.subpaths.length) out.push(nd);
    else if (nd.children) collectGuideShapes(nd.children, out);
  }
}

// A guide that is just a horizontal or vertical line (thinner than 0.1) -> { orientation, position }.
function straightGuide(sh) {
  var b = creativelinkPathBounds(sh.subpaths);
  if (!isFinite(b[0])) return null;
  if (b[3] - b[1] < 0.1 && b[2] - b[0] >= 0.1) return { orientation: "horizontal", position: (b[1] + b[3]) / 2 };
  if (b[2] - b[0] < 0.1 && b[3] - b[1] >= 0.1) return { orientation: "vertical", position: (b[0] + b[2]) / 2 };
  return null;
}

// Ae's guide colour preference ("0xAARRGGBB", measured on Ae 27), else its default cyan.
function guideColour() {
  try {
    var v = String(app.preferences.getPrefAsString("Main Pref Section v2", "Pref_GUIDE_COLOR", PREFType.PREF_Type_MACHINE_INDEPENDENT));
    var m = /^(?:0x)?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v.replace(/\u0000/g, ""));
    if (m) return [parseInt(m[2], 16), parseInt(m[3], 16), parseInt(m[4], 16)];
  } catch (e) {}
  return [32, 224, 255];
}

// Swatches: one guide shape layer "CreativeLink swatches" with a named 100 px square per colour.
function buildSwatches(doc) {
  var comp = targetComp(doc);
  B.comp = comp;
  var sw = doc.swatches || [];
  if (!sw.length) return { created: 0, document: comp.name };
  var layer = comp.layers.addShape();
  layer.name = "CreativeLink swatches";
  layer.guideLayer = true;
  var size = 100,
    pad = 4,
    perCol = Math.max(1, Math.floor((comp.height - pad) / (size + pad)));
  aeSet(layer.property("ADBE Transform Group"), "ADBE Position", [pad + size / 2, pad + size / 2]);
  var root = layer.property("ADBE Root Vectors Group");
  for (var i = 0; i < sw.length; i++) {
    var g = root.addProperty("ADBE Vector Group");
    g.name = sw[i].name || "Swatch " + (i + 1);
    removeMaterials(g);
    var c = g.property("ADBE Vectors Group");
    var r = c.addProperty("ADBE Vector Shape - Rect");
    r.property("ADBE Vector Rect Size").setValue([size, size]);
    var f = c.addProperty("ADBE Vector Graphic - Fill");
    f.property("ADBE Vector Fill Color").setValue(aeColor(swatchRgb(sw[i])));
    var col = Math.floor(i / perCol),
      row = i % perCol;
    aeSet(g.property("ADBE Vector Transform Group"), "ADBE Vector Position", [col * (size + pad), row * (size + pad)]);
  }
  aeDeselectAll(comp);
  layer.selected = true;
  return { created: 1, document: comp.name };
}

function swatchRgb(sw) {
  if (sw.rgb) return sw.rgb;
  return solidOf(sw.paint || sw.fill) || [0, 0, 0];
}

// Kind "file": the .ai/.psd comes in as a comp of cropped layers; in a comp it is then taken
// apart like the Decomp tool (its layers in place under a group null), keeping the imported comp, with
// vector layers collapsed so they stay sharp at any scale.
function buildFile(doc) {
  var f = new File(doc.path);
  if (!f.exists) return creativelinkError("SCRIPT_ERROR", "File not found: " + doc.path);
  var comp = aeActiveComp();
  var io = new ImportOptions(f);
  var as = null;
  try {
    if (io.canImportAs(ImportAsType.COMP_CROPPED_LAYERS)) as = ImportAsType.COMP_CROPPED_LAYERS;
    else if (io.canImportAs(ImportAsType.COMP)) as = ImportAsType.COMP;
  } catch (e) {}
  if (as !== null) io.importAs = as;
  var item = app.project.importFile(io);
  try {
    item.parentFolder = aeFolder("CreativeLink");
  } catch (e2) {}
  if (item instanceof CompItem) {
    for (var i = 1; i <= item.numLayers; i++) {
      try {
        if (item.layer(i).canSetCollapseTransformation) item.layer(i).collapseTransformation = true;
      } catch (e3) {}
    }
  }
  if (!comp) {
    if (item instanceof CompItem) item.openInViewer();
    return { created: 1, document: item.name };
  }
  var above = null;
  var sel = comp.selectedLayers;
  for (var s = 0; s < sel.length; s++) if (!above || sel[s].index < above.index) above = sel[s];
  var layer = comp.layers.add(item);
  if (above) {
    try {
      layer.moveBefore(above);
    } catch (e4) {}
  }
  var made = [layer];
  if (item instanceof CompItem && item.numLayers) {
    var res = aeDecompose(layer, { preserveSource: true, warn: creativelinkWarn });
    if (res) made = res.layers;
  }
  try {
    comp.openInViewer();
  } catch (e5) {}
  aeDeselectAll(comp);
  for (var m = 0; m < made.length; m++) {
    try {
      made[m].selected = true;
    } catch (e6) {}
  }
  return { created: made.length, document: comp.name };
}

// ---- UPDATE (args.update) ------------------------------------------------------------------------
// Restyles what is selected in the comp from the document's first leaf (depth first, back to front): selected
// text layers get its text and styles (if it is text), and every selected shape property (or every property
// under a selected group) whose match name maps gets the leaf's value: fill/stroke colour, opacity and width,
// gradient type, points and colours, path, rectangle/ellipse/polystar size, layer rotation, position and
// opacity. Values go in at the current time when the property is keyframed. Geometry is converted into the
// property's own space (layer, parents and shape groups), unwhich assumed no rotation, scale
// or parenting. A gradient stroke uses the leaf's stroke paint.

function firstLeaf(nodes) {
  for (var i = 0; nodes && i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.kind === "group" || n.kind === "comp") {
      var c = firstLeaf(n.children);
      if (c) return c;
      continue;
    }
    return n;
  }
  return null;
}

function propKey(L, path) {
  return L.index + ":" + path.join(".");
}

// Selected leaf properties: selected leaves, plus every leaf under a selected group that has no selected leaf
// below it.
function selectedLeaves(comp) {
  var sel = comp.selectedProperties;
  var leaves = [],
    groups = [],
    seen = {};
  for (var i = 0; i < sel.length; i++) {
    var p = sel[i];
    var L = p.propertyGroup(p.propertyDepth);
    var rec = { layer: L, path: aePropPath(p), prop: p };
    if (p.propertyType === PropertyType.PROPERTY) leaves.push(rec);
    else groups.push(rec);
  }
  var out = [];
  function add(rec) {
    var k = propKey(rec.layer, rec.path);
    if (seen[k]) return;
    seen[k] = true;
    out.push({ layer: rec.layer, path: rec.path });
  }
  for (var a = 0; a < leaves.length; a++) add(leaves[a]);
  // After Effects reports the ancestors of a selected property as selected too: a group with anything selected
  // below it only frames that selection
  var all = leaves.concat(groups);
  for (var g = 0; g < groups.length; g++) {
    var gk = propKey(groups[g].layer, groups[g].path) + ".";
    var framed = false;
    for (var b = 0; b < all.length; b++) if (propKey(all[b].layer, all[b].path).indexOf(gk) === 0) framed = true;
    if (framed) continue;
    walkLeaves(groups[g].prop, groups[g].layer, add);
  }
  return out;
}

function walkLeaves(group, L, add) {
  for (var i = 1; i <= group.numProperties; i++) {
    var p = group.property(i);
    if (p.propertyType === PropertyType.PROPERTY) add({ layer: L, path: aePropPath(p) });
    else walkLeaves(p, L, add);
  }
}

function firstPaint(list, type) {
  for (var i = 0; list && i < list.length; i++) if (list[i] && list[i].type === type) return list[i];
  return null;
}

// The leaf's centre (shapes, images, area text) or anchor (point and path text), in comp space.
function leafPoint(n) {
  if (n.kind === "text" && n.frame) {
    if (n.frame.type === "area") return [n.frame.x + n.frame.width / 2, n.frame.y + n.frame.height / 2];
    if (n.frame.type === "path" && n.frame.path && n.frame.path.points.length) return [n.frame.path.points[0][0], n.frame.path.points[0][1]];
    return [n.frame.x || 0, n.frame.y || 0];
  }
  if (n.kind === "shape") return shapeCentre(n, n.hint && (n.hint.type === "rect" || n.hint.type === "ellipse") ? n.hint : null);
  if (typeof n.x === "number") return [n.x + (n.width || 0) / 2, n.y + (n.height || 0) / 2];
  return null;
}

function leafRotation(n) {
  if (n.kind === "shape") return n.hint && n.hint.rotation ? n.hint.rotation : 0;
  return n.rotation || 0;
}

// Width/height of the leaf's box (the hint's unrotated box, else its path bounds).
function leafSize(n) {
  if (n.kind === "shape" && n.hint) return [n.hint.width, n.hint.height];
  var b = nodeBounds(n);
  return b ? [b[2] - b[0], b[3] - b[1]] : null;
}

function runUpdate(doc) {
  var comp = aeActiveComp();
  if (!comp) return creativelinkError("NO_DOCUMENT", "Open a composition in After Effects first.");
  B.comp = comp;
  scaleToComp(doc, comp);
  var leaf = firstLeaf(doc.nodes || []);
  if (!leaf) return creativelinkError("NO_SELECTION", "The transfer has nothing to update from.");
  var texts = [];
  var layers = comp.selectedLayers;
  for (var i = 0; i < layers.length; i++) if (layers[i] instanceof TextLayer) texts.push(layers[i]);
  var props = selectedLeaves(comp);
  if (!texts.length && !props.length) return creativelinkError("NO_SELECTION", "Select text layers or shape properties in After Effects to update.");
  // the selection, to restore after gradient presets (they select what they write)
  var keepLayers = [];
  for (var k = 0; k < layers.length; k++) keepLayers.push(layers[k]);
  var keepProps = [];
  var sp = comp.selectedProperties;
  for (var q = 0; q < sp.length; q++) keepProps.push({ layer: sp[q].propertyGroup(sp[q].propertyDepth), path: aePropPath(sp[q]) });
  var updated = 0;
  var doneText = {};
  if (leaf.kind === "text") {
    for (var t = 0; t < texts.length; t++) {
      try {
        restyleText(texts[t], leaf, comp);
        doneText[texts[t].index] = true;
        updated++;
      } catch (e) {
        creativelinkWarn('Couldn\'t update "' + texts[t].name + '": ' + errorText(e));
      }
    }
  } else if (texts.length) warnOnce("updtext", "The source isn't text, so the selected text layers were left as they are.");
  for (var j = 0; j < props.length; j++) {
    var rec = props[j];
    try {
      var p = aeResolvePath(rec.layer, rec.path);
      if (p.matchName === "ADBE Text Document") {
        if (leaf.kind !== "text" || doneText[rec.layer.index]) continue;
        restyleText(rec.layer, leaf, comp);
        doneText[rec.layer.index] = true;
        updated++;
        continue;
      }
      if (updateProperty(rec.layer, rec.path, p, leaf, comp)) updated++;
    } catch (e2) {
      creativelinkWarn('Couldn\'t update a property of "' + rec.layer.name + '": ' + errorText(e2));
    }
  }
  if (PENDING_GRADIENTS.length) applyPendingGradients();
  try {
    comp.openInViewer();
  } catch (e3) {}
  aeDeselectAll(comp);
  for (var s = 0; s < keepLayers.length; s++) {
    try {
      keepLayers[s].selected = true;
    } catch (e4) {}
  }
  for (var r = 0; r < keepProps.length; r++) {
    try {
      aeResolvePath(keepProps[r].layer, keepProps[r].path).selected = true;
    } catch (e5) {}
  }
  if (!updated) creativelinkWarn("None of the selected properties can take a value from the source.");
  return { created: 0, updated: updated, document: comp.name };
}

// A text layer gets the text node's content and styles; its transform (and box size) stay.
function restyleText(L, n, comp) {
  var text = String(n.text || "");
  if (!text.length) text = " ";
  var runs = n.runs && n.runs.length ? n.runs : [{ from: 0, to: text.length, size: 24, rgb: [0, 0, 0] }];
  var prop = L.property("ADBE Text Properties").property("ADBE Text Document");
  var td = prop.value;
  var mixed = fillTextDocument(td, n, text, runs);
  if (prop.numKeys > 0) prop.setValueAtTime(comp.time, td);
  else prop.setValue(td);
  rememberSubstitutes(L, prop, text, mixed ? runs : [{ from: 0, to: text.length, font: runs[0].font, family: runs[0].family, style: runs[0].style, _substitute: runs[0]._substitute }]);
  if (gradientFills(n)) warnOnce("updgrad", "Gradient text fills can't be updated onto an existing text layer; used the runs' colours.");
}

function setAt(p, v, comp) {
  if (p.numKeys > 0) p.setValueAtTime(comp.time, v);
  else p.setValue(v);
}

// Writes one property from the leaf; false when its match name doesn't map (or the leaf has no such value).
function updateProperty(L, path, p, n, comp) {
  var mn = p.matchName;
  var t = comp.time;
  var fills = n.fills || [];
  var strokes = n.strokes || [];
  var st0 = strokes.length ? strokes[0] : null;
  var solidFill = firstPaint(fills, "solid");
  var gradFill = firstPaint(fills, "gradient");
  if (!solidFill && n.kind === "text" && n.runs && n.runs.length) solidFill = { type: "solid", rgb: n.runs[0].rgb || [0, 0, 0], opacity: 1 };
  if (!solidFill && gradFill && gradFill.stops && gradFill.stops.length) solidFill = { type: "solid", rgb: gradFill.stops[0].rgb, opacity: gradFill.opacity };
  var strokePaint = st0 ? st0.paint || { type: "solid", rgb: [0, 0, 0] } : null;
  var parentMn = p.parentProperty ? p.parentProperty.matchName : "";
  var isStroke = parentMn === "ADBE Vector Graphic - G-Stroke" || parentMn === "ADBE Vector Graphic - Stroke";
  // scale of the property's space (stroke widths, sizes)
  function space() {
    return aePropertySpace(p, t);
  }
  function local(pt) {
    var inv = aeMatInvert(space());
    return inv ? aeMatApply(inv, pt[0], pt[1]) : pt;
  }
  function spaceScale() {
    var sc = aeMatInfo(space()).scale;
    return sc > 1e-9 ? sc : 1;
  }
  if (mn === "ADBE Vector Fill Color") {
    if (!solidFill) return false;
    var c = aeColor(solidFill.rgb);
    setAt(p, [c[0], c[1], c[2], 1], comp);
    return true;
  }
  if (mn === "ADBE Vector Fill Opacity") {
    var fp = parentMn === "ADBE Vector Graphic - G-Fill" ? gradFill || solidFill : solidFill || gradFill;
    if (!fp) return false;
    setAt(p, paintOpacity(fp), comp);
    return true;
  }
  if (mn === "ADBE Vector Stroke Color") {
    if (!strokePaint || strokePaint.type !== "solid") return false;
    var sc = aeColor(strokePaint.rgb);
    setAt(p, [sc[0], sc[1], sc[2], 1], comp);
    return true;
  }
  if (mn === "ADBE Vector Stroke Opacity") {
    if (!strokePaint) return false;
    setAt(p, paintOpacity(strokePaint), comp);
    return true;
  }
  if (mn === "ADBE Vector Stroke Width") {
    if (!st0) return false;
    setAt(p, Math.max(0, st0.width || 0) / spaceScale(), comp);
    return true;
  }
  if (mn === "ADBE Vector Grad Colors" || mn === "ADBE Vector Grad Start Pt" || mn === "ADBE Vector Grad End Pt" || mn === "ADBE Vector Grad Type") {
    var gp = isStroke ? (strokePaint && strokePaint.type === "gradient" ? strokePaint : null) : gradFill;
    if (!gp) return false;
    if (mn === "ADBE Vector Grad Colors") {
      if (!gp.stops || !gp.stops.length) return false;
      PENDING_GRADIENTS.push({ layer: L, path: path, stops: gp.stops, direct: true });
      return true;
    }
    if (mn === "ADBE Vector Grad Type") {
      setAt(p, gp.gradient === "radial" ? 2 : 1, comp);
      return true;
    }
    var pt = mn === "ADBE Vector Grad Start Pt" ? gp.start : gp.end;
    if (!pt) return false;
    setAt(p, local(pt), comp);
    return true;
  }
  if (mn === "ADBE Vector Shape") {
    if (n.kind !== "shape" || !n.subpaths || !n.subpaths.length) return false;
    var inv = aeMatInvert(space());
    if (!inv) return false;
    setAt(p, makeShape(n.subpaths[0], inv), comp);
    return true;
  }
  if (mn === "ADBE Vector Rect Size" || mn === "ADBE Vector Ellipse Size") {
    var sz = leafSize(n);
    if (!sz) return false;
    var k = spaceScale();
    setAt(p, [sz[0] / k, sz[1] / k], comp);
    return true;
  }
  if (mn === "ADBE Vector Rect Roundness") {
    if (!n.hint || n.hint.type !== "rect") return false;
    setAt(p, (n.hint.radius && n.hint.radius.length ? n.hint.radius[0] : 0) / spaceScale(), comp);
    return true;
  }
  if (mn === "ADBE Vector Star Points" || mn === "ADBE Vector Star Outer Radius" || mn === "ADBE Vector Star Inner Radius") {
    var h = n.hint;
    if (!h || (h.type !== "polygon" && h.type !== "star")) return false;
    var R = Math.max(h.width, h.height) / 2 / spaceScale();
    if (mn === "ADBE Vector Star Points") setAt(p, Math.round(h.points), comp);
    else if (mn === "ADBE Vector Star Outer Radius") setAt(p, R, comp);
    else {
      if (h.type !== "star") return false;
      setAt(p, R * (typeof h.innerRatio === "number" ? h.innerRatio : 0.382), comp);
    }
    return true;
  }
  if (mn === "ADBE Rotate Z") {
    setAt(p, leafRotation(n), comp);
    return true;
  }
  if (mn === "ADBE Opacity" && parentMn === "ADBE Transform Group") {
    setAt(p, nodeOpacity(n) * 100, comp);
    return true;
  }
  if (mn === "ADBE Position" || mn === "ADBE Position_0" || mn === "ADBE Position_1") {
    var c0 = leafPoint(n);
    if (!c0) return false;
    // position is in the parent's space
    if (L.parent) {
      var pinv = aeMatInvert(aeLayerMatrix(L.parent, t));
      if (pinv) c0 = aeMatApply(pinv, c0[0], c0[1]);
    }
    if (mn === "ADBE Position") {
      if (p.dimensionsSeparated) return false;
      var cur = p.valueAtTime(t, false);
      setAt(p, cur.length > 2 ? [c0[0], c0[1], cur[2]] : c0, comp);
    } else setAt(p, mn === "ADBE Position_0" ? c0[0] : c0[1], comp);
    return true;
  }
  return false;
}

// ---- layers ------------------------------------------------------------------------------

function buildLayers(doc) {
  var comp = targetComp(doc);
  B.comp = comp;
  scaleToComp(doc, comp);
  // new layers go directly above the topmost selected layer (or on top)
  var above = null;
  var sel = comp.selectedLayers;
  for (var i = 0; i < sel.length; i++) if (!above || sel[i].index < above.index) above = sel[i];
  var nodes = doc.nodes || [];
  var ctx = { comp: comp, opacity: 1, matte: null, top: true, name: (nodes.length === 1 && nodes[0] && nodes[0].name) || doc.artboard.name || "CreativeLink" };
  var fast = beginFastBuild();
  try {
    buildList(doc.nodes || [], ctx);
    // applyPreset needs the target comp in the viewer, so the stand-in goes before the gradients;
    // rendering stays off until they're done.
    endStandIn(fast, comp);
    applyPendingStyles();
    applyPendingGradients();
  } finally {
    endFastBuild(fast, comp);
  }
  if (above && above.index > 1) {
    var mine = [];
    for (var j = 0; j < B.created.length; j++) if (B.created[j].containingComp === comp) mine.push(B.created[j]);
    mine.sort(function (a, b) {
      return a.index - b.index;
    });
    for (var k = 0; k < mine.length; k++) {
      try {
        if (mine[k].index > above.index) continue;
        mine[k].moveBefore(above);
      } catch (e) {}
    }
  }
  try {
    comp.openInViewer();
  } catch (e2) {}
  aeDeselectAll(comp);
  for (var s = 0; s < B.created.length; s++) {
    try {
      if (B.created[s].containingComp === comp) B.created[s].selected = true;
    } catch (e3) {}
  }
  return { created: B.count, document: comp.name };
}

// ---- scale to comp width (args.scaleToComp) -----------------------------------------------------
// The artboard is scaled to the comp's width and centred vertically: every coordinate maps through
// [s, 0, 0, s, 0, (compHeight - artboardHeight * s) / 2], and every length (stroke widths, font sizes, effect
// sizes, corner radii) scales by s. Tracking and kerning are relative to the font size and stay.
function scaleToComp(doc, comp) {
  var ab = doc.artboard || {};
  if (!B.args.scaleToComp || !(ab.width > 0)) return;
  var s = comp.width / ab.width;
  var dy = (comp.height - (ab.height || 0) * s) / 2;
  if (Math.abs(s - 1) < 1e-9 && Math.abs(dy) < 1e-9) return;
  scaleNodes(doc.nodes || [], [s, 0, 0, s, 0, dy], s);
}

function scalePt(M, p) {
  return aeMatApply(M, p[0], p[1]);
}

function scaleSubpaths(sps, M) {
  if (!sps) return;
  for (var i = 0; i < sps.length; i++) {
    var pts = (sps[i] && sps[i].points) || [];
    for (var j = 0; j < pts.length; j++) {
      var p = pts[j];
      var a = aeMatApply(M, p[0], p[1]),
        b = aeMatApply(M, p[2], p[3]),
        c = aeMatApply(M, p[4], p[5]);
      pts[j] = [a[0], a[1], b[0], b[1], c[0], c[1]];
    }
  }
}

function scalePaint(p, M) {
  if (p && p.type === "gradient") {
    if (p.start) p.start = scalePt(M, p.start);
    if (p.end) p.end = scalePt(M, p.end);
  }
}

function scaleBox(o, M, s) {
  var p = scalePt(M, [o.x || 0, o.y || 0]);
  o.x = p[0];
  o.y = p[1];
  if (typeof o.width === "number") o.width *= s;
  if (typeof o.height === "number") o.height *= s;
}

function scaleNodes(nodes, M, s) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    var k, keys;
    if (n.effects) {
      for (k = 0; k < n.effects.length; k++) {
        var e = n.effects[k];
        if (!e) continue;
        keys = ["x", "y", "blur", "radius", "size", "distance", "soften"];
        if (e.type === "dropShadow" || e.type === "innerShadow") keys.push("spread");
        for (var q = 0; q < keys.length; q++) if (typeof e[keys[q]] === "number") e[keys[q]] *= s;
      }
    }
    if (n.mask) scaleSubpaths(n.mask, M);
    if (n.matte && n.matte.node) scaleNodes([n.matte.node], M, s);
    if (n.kind === "shape") {
      scaleSubpaths(n.subpaths, M);
      if (n.hint) {
        scaleBox(n.hint, M, s);
        if (n.hint.radius instanceof Array) for (k = 0; k < n.hint.radius.length; k++) n.hint.radius[k] *= s;
        else if (typeof n.hint.radius === "number") n.hint.radius *= s;
      }
      for (k = 0; n.fills && k < n.fills.length; k++) scalePaint(n.fills[k], M);
      for (k = 0; n.strokes && k < n.strokes.length; k++) {
        var st = n.strokes[k];
        if (!st) continue;
        scalePaint(st.paint, M);
        if (typeof st.width === "number") st.width *= s;
        if (typeof st.dashOffset === "number") st.dashOffset *= s;
        if (st.dashes) for (var d = 0; d < st.dashes.length; d++) st.dashes[d] *= s;
      }
      if (n.boolean && n.boolean.operands) scaleNodes(n.boolean.operands, M, s);
    } else if (n.kind === "text") {
      var f = n.frame;
      if (f && f.type === "path" && f.path) {
        scaleSubpaths([f.path], M);
        if (typeof f.start === "number") f.start *= s;
        if (typeof f.end === "number") f.end *= s;
      } else if (f) scaleBox(f, M, s);
      for (k = 0; n.runs && k < n.runs.length; k++) {
        var r = n.runs[k];
        if (typeof r.size === "number") r.size *= s;
        if (typeof r.leading === "number") r.leading *= s;
        if (typeof r.baselineShift === "number") r.baselineShift *= s;
        if (r.stroke && typeof r.stroke.width === "number") r.stroke.width *= s;
      }
      for (k = 0; n.fills && k < n.fills.length; k++) scalePaint(n.fills[k], M);
    } else if (n.kind === "image" || n.kind === "sequence") {
      scaleBox(n, M, s);
      if (n.fit && typeof n.fit.scale === "number") n.fit.scale *= s;
    } else if (n.kind === "comp") {
      scaleBox(n, M, s);
      // children are in the comp's own coordinates: scale only
      var L = [s, 0, 0, s, 0, 0];
      scaleNodes(n.children || [], L, s);
      scalePaint(n.background, L);
    } else if (n.kind === "group") {
      scaleNodes(n.children || [], M, s);
    }
  }
}

// After Effects redraws the comp in the viewer after every scripted change, which dominates build
// time. While building, an empty stand-in comp takes the viewer and rendering is switched off
// (app.disableRendering is undocumented but present through Ae 27). Nothing in the build may rely on
// the active comp meanwhile: it is the stand-in. args.standIn === false skips this (for timing).
function beginFastBuild() {
  var st = { comp: null, rendering: false };
  if (B.args.standIn === false) return st;
  try {
    st.comp = app.project.items.addComp("CreativeLink: building...", 64, 64, 1, 1, 1);
    st.comp.openInViewer();
    B.viewerComp = st.comp;
  } catch (e) {
    st.comp = null;
  }
  try {
    if ("disableRendering" in app) {
      app.disableRendering = true;
      st.rendering = true;
    }
  } catch (e2) {}
  return st;
}

function endStandIn(st, comp) {
  if (!st.comp) return;
  try {
    st.comp.remove();
  } catch (e) {}
  st.comp = null;
  B.viewerComp = null;
  try {
    comp.openInViewer();
  } catch (e2) {}
}

function endFastBuild(st, comp) {
  endStandIn(st, comp);
  if (st.rendering) {
    try {
      app.disableRendering = false;
    } catch (e) {}
    st.rendering = false;
  }
}

// Builds nodes back to front; each new layer lands on top. Returns the root layers made at this
// level (the ones a group parents to its null).
function buildList(nodes, ctx) {
  if (modeOf(ctx) === "single") return buildSingle(nodes, ctx);
  var roots = [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    var made = null;
    try {
      made = buildNode(n, ctx);
    } catch (e) {
      creativelinkWarn("Skipped " + n.kind + ' "' + (n.name || "") + '": ' + errorText(e));
    }
    if (made) for (var k = 0; k < made.length; k++) roots.push(made[k]);
  }
  return roots;
}

// ctx.mode overrides the transfer's group mode below a point (children of a group that had to stay split).
function modeOf(ctx) {
  return ctx.mode || B.groupMode;
}

function buildNode(n, ctx) {
  if (n.kind === "group") {
    var mode = modeOf(ctx);
    if (mode !== "split" && dissolvable(n)) return dissolveFrame(n, ctx);
    if (mode !== "split" && ctx.top && mergeable(n, true)) return buildMergedGroup(n, ctx);
    return buildGroup(n, ctx);
  }
  if (n.kind === "shape") {
    if (arrowTypes(n) && !liveArrows(n)) return buildNode(creativelinkExpandArrows(n), ctx);
    return buildShapeLayer(n, ctx);
  }
  if (n.kind === "text") return buildText(n, ctx);
  if (n.kind === "image") return buildImage(n, ctx);
  if (n.kind === "sequence") return buildSequence(n, ctx);
  if (n.kind === "comp") return buildPrecomp(n, ctx);
  if (n.kind === "adjustment") return buildAdjustment(n, ctx);
  creativelinkWarn('Unknown node kind "' + n.kind + '" skipped.');
  return null;
}

function nodeOpacity(n) {
  return typeof n.opacity === "number" ? aeClamp(n.opacity, 0, 1) : 1;
}

function registerLayer(layer, counts) {
  B.created.push(layer);
  if (counts !== false) B.count++;
}

// Opacity, blend mode, track matte and effects shared by every content layer. ctx.matte is the layer that
// clips this one (a group mask or matte), ctx.matteType its TrackMatteType (alpha by default).
function finishLayer(layer, n, ctx) {
  aeSet(layer.property("ADBE Transform Group"), "ADBE Opacity", nodeOpacity(n) * ctx.opacity * 100);
  if (n.blendMode && n.blendMode !== "normal" && n.blendMode !== "passThrough") {
    try {
      layer.blendingMode = aeLayerBlend(n.blendMode);
    } catch (e) {
      creativelinkWarn('Blend mode "' + n.blendMode + '" failed on "' + layer.name + '".');
    }
  }
  if (ctx.matte) setMatte(layer, ctx.matte, ctx.matteType);
  if ((n.effects && n.effects.length) || (typeof n.fillOpacity === "number" && n.fillOpacity < 1)) applyEffects(layer, n, ctx);
}

function setMatte(layer, matte, type) {
  try {
    layer.setTrackMatte(matte, type || TrackMatteType.ALPHA);
    return true;
  } catch (e) {
    warnOnce("matte", "Track mattes need After Effects 2023 or later; group clipping was skipped.");
    return false;
  }
}

function matteTypeOf(m) {
  if (m.type === "luma") return m.inverted ? TrackMatteType.LUMA_INVERTED : TrackMatteType.LUMA;
  return m.inverted ? TrackMatteType.ALPHA_INVERTED : TrackMatteType.ALPHA;
}

function setLayerTransform(layer, anchor, position, scale, rotation) {
  var t = layer.property("ADBE Transform Group");
  if (anchor) aeSet(t, "ADBE Anchor Point", anchor);
  if (position) {
    var pos = t.property("ADBE Position");
    if (pos.dimensionsSeparated) {
      aeSet(t, "ADBE Position_0", position[0]);
      aeSet(t, "ADBE Position_1", position[1]);
    } else aeSet(t, "ADBE Position", position);
  }
  if (scale) aeSet(t, "ADBE Scale", scale);
  if (rotation) aeSet(t, "ADBE Rotate Z", rotation);
}

// ---- groups ----------------------------------------------------------------------------------

// SPLIT: children become separate layers parented to a null named after the group. Children are
// built first and the null last, so it sits right above them. Parenting doesn't pass opacity down,
// so the group's opacity is multiplied into every child.
function buildGroup(n, ctx) {
  var comp = ctx.comp;
  var children = n.children || [];
  var b = nodesBounds(children);
  var roots = [];
  var matte = ctx.matte,
    matteType = ctx.matteType;
  if (n.mask && n.mask.length) {
    var m = buildMatteLayer(n.mask, (n.name || "Group") + " mask", comp);
    if (m) {
      if (ctx.matte) setMatte(m, ctx.matte, ctx.matteType);
      matte = m;
      matteType = TrackMatteType.ALPHA;
      roots.push(m);
    }
  }
  // group `matte`: the node becomes one layer that every child uses as its track matte. It is built first,
  // so it sits below the children; `visible` keeps it switched on (Ae 23+ still uses a visible layer as a
  // matte, measured), otherwise setTrackMatte switches it off.
  var gm = null;
  if (n.matte && n.matte.node) {
    gm = buildMatteNode(n.matte, n, comp, matte, matteType);
    if (gm) {
      matte = gm;
      matteType = matteTypeOf(n.matte);
      roots.push(gm);
    }
  }
  groupLossWarnings(n);
  // in merge mode a group that had to stay split still merges the groups inside it
  var childCtx = { comp: comp, opacity: ctx.opacity * nodeOpacity(n), matte: matte, matteType: matteType, top: modeOf(ctx) !== "split", mode: ctx.mode };
  var made = buildList(children, childCtx);
  for (var i = 0; i < made.length; i++) roots.push(made[i]);
  if (gm) {
    try {
      gm.enabled = !!n.matte.visible;
    } catch (e4) {}
  }
  if (!roots.length) return null;
  var nl = comp.layers.addNull();
  nl.name = n.name || "Group";
  // A null can't isolate its children or carry a blend mode or effects: the comment remembers them so
  // jsx/ae-read.jsx can send the group on as it came in.
  // The note also marks the null as a group layer for the group tools (jsx/ae-tools.jsx).
  var keep = {};
  if (n.blendMode && n.blendMode !== "passThrough") keep.blendMode = n.blendMode;
  if (n.effects && n.effects.length) keep.effects = n.effects;
  aeSetNote(nl, "group", keep);
  var centre = b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [comp.width / 2, comp.height / 2];
  setLayerTransform(nl, [0, 0], centre);
  registerLayer(nl);
  for (var k = 0; k < roots.length; k++) {
    try {
      roots[k].parent = nl; // keeps the child's world transform
    } catch (e2) {}
  }
  return [nl];
}

function groupLossWarnings(n) {
  if (n.blendMode && n.blendMode !== "normal" && n.blendMode !== "passThrough") {
    warnOnce("groupblend", 'Group blend modes (e.g. "' + n.blendMode + '" on "' + n.name + '") have no null-layer equivalent in After Effects; skipped.');
  }
  if (n.effects && n.effects.length) warnOnce("groupfx", 'Effects on groups (e.g. "' + n.name + '") are skipped in After Effects; send with --raster to keep them.');
}

// MERGE and SINGLE dissolve frames: a Figma frame,
// component or instance, or an artboard, adds no layer; its children are built in its place. A frame that clips
// (mask or matte) stays a group, so the clip survives.
function dissolvable(n) {
  if (n.kind !== "group") return false;
  if (n.role !== "frame" && n.role !== "component" && n.role !== "instance" && n.role !== "artboard") return false;
  return !(n.mask && n.mask.length) && !n.matte;
}

function dissolveFrame(n, ctx) {
  groupLossWarnings(n);
  return buildList(n.children || [], { comp: ctx.comp, opacity: ctx.opacity * nodeOpacity(n), matte: ctx.matte, matteType: ctx.matteType, top: true, mode: ctx.mode, name: n.name });
}

// MERGE: a top-level group whose subtree is only groups and shapes becomes one shape layer.
function mergeable(n, isTop) {
  if (n.kind === "shape") return !(n.effects && n.effects.length) && !(typeof n.fillOpacity === "number" && n.fillOpacity < 1);
  if (n.kind !== "group") return false;
  if (n.matte) return false;
  if (!isTop && n.mask && n.mask.length) return false;
  if (n.effects && n.effects.length) return false;
  var kids = n.children || [];
  if (!kids.length) return false;
  for (var i = 0; i < kids.length; i++) if (!mergeable(kids[i], false)) return false;
  return true;
}

function buildMergedGroup(n, ctx) {
  var comp = ctx.comp;
  var b = nodesBounds(n.children) || [0, 0, comp.width, comp.height];
  var origin = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  var layer = comp.layers.addShape();
  layer.name = n.name || "Group";
  setLayerTransform(layer, [0, 0], origin);
  var root = layer.property("ADBE Root Vectors Group");
  var paths = [];
  addMergedChildren(layer, root, n.children, origin, paths, "");
  // the layer is the group; `groups` names the shape groups that are group nodes (jsx/ae-read.jsx keeps them).
  // A layer can't pass through, so a pass-through group's blend mode is remembered for the next transfer.
  var mergedNote = { groups: paths };
  if (n.blendMode === "passThrough") mergedNote.blend = "passThrough";
  aeSetNote(layer, "merged", mergedNote);
  var matte = ctx.matte,
    matteType = ctx.matteType;
  var roots = [];
  if (n.mask && n.mask.length) {
    var m = buildMatteLayer(n.mask, layer.name + " mask", comp);
    if (m) {
      layer.moveBefore(m); // keep the matte just below its layer
      if (ctx.matte) setMatte(m, ctx.matte, ctx.matteType);
      matte = m;
      matteType = TrackMatteType.ALPHA;
      roots.push(m);
    }
  }
  registerLayer(layer);
  finishLayer(layer, n, { comp: comp, opacity: ctx.opacity, matte: matte, matteType: matteType });
  roots.push(layer);
  return roots;
}

// Children are added front-most first: Ae draws the top of a contents list in front. Group nodes become shape
// groups; their name paths ("Outer/Inner") are collected in `paths`. `k` multiplies the opacity of these
// children (a dissolved frame's opacity in SINGLE mode).
function addMergedChildren(layer, contents, children, origin, paths, prefix, k) {
  if (k === undefined) k = 1;
  for (var i = children.length - 1; i >= 0; i--) {
    var c = children[i];
    if (!c) continue;
    if (c.kind === "shape" && arrowTypes(c) && !liveArrows(c)) c = creativelinkExpandArrows(c);
    if (c.kind === "shape") {
      if (k !== 1) c = withOpacity(c, nodeOpacity(c) * k);
      addShapeGroup(layer, contents, c, origin, true);
    } else if (c.kind === "group") {
      var g = contents.addProperty("ADBE Vector Group");
      g.name = c.name || "Group";
      removeMaterials(g);
      var tg = g.property("ADBE Vector Transform Group");
      aeSet(tg, "ADBE Vector Group Opacity", nodeOpacity(c) * k * 100);
      if (c.blendMode && c.blendMode !== "normal" && c.blendMode !== "passThrough") aeSet(g, "ADBE Vector Blend Mode", aeShapeBlend(c.blendMode));
      var name = prefix ? prefix + "/" + g.name : g.name;
      paths.push(name);
      addMergedChildren(layer, g.property("ADBE Vectors Group"), c.children || [], origin, paths, name, 1);
      contents = g.parentProperty; // adding may invalidate the reference
    }
  }
}

function withOpacity(n, op) {
  var c = {};
  for (var key in n) if (n.hasOwnProperty(key)) c[key] = n[key];
  c.opacity = op;
  return c;
}

// SINGLE: every shape and plain group goes into one shape layer whose anchor sits at the centre of
// its content; frames are dissolved. What a shape layer can't hold (text, images, precomps, masked groups, shapes
// with effects) stays separate layers, built as in merge mode. Those below the first vector node stay below the
// single layer and the rest go above it.
function buildSingle(nodes, ctx) {
  var items = [];
  flattenSingle(nodes, 1, items);
  var first = -1,
    vec = [];
  for (var i = 0; i < items.length; i++) {
    if (!items[i].vector) continue;
    if (first < 0) first = i;
    vec.push(items[i]);
  }
  var roots = [];
  var between = false;
  function other(it) {
    var made = buildList([it.node], { comp: ctx.comp, opacity: ctx.opacity * it.opacity, matte: ctx.matte, matteType: ctx.matteType, top: true, mode: "merge" });
    for (var k = 0; k < made.length; k++) roots.push(made[k]);
  }
  for (var a = 0; a < items.length && (first < 0 || a < first); a++) other(items[a]);
  if (first < 0) return roots;
  var comp = ctx.comp;
  var b = null;
  for (var v = 0; v < vec.length; v++) {
    var nb = nodeBounds(vec[v].node);
    if (nb) b = aeUnionBounds(b, nb);
  }
  var origin = b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [comp.width / 2, comp.height / 2];
  var layer = comp.layers.addShape();
  layer.name = ctx.name || "CreativeLink";
  setLayerTransform(layer, [0, 0], origin);
  var paths = [];
  // front-most first, each with the opacity of the frames it came out of
  for (var f = vec.length - 1; f >= 0; f--) {
    var root = layer.property("ADBE Root Vectors Group");
    addMergedChildren(layer, root, [vec[f].node], origin, paths, "", vec[f].opacity);
  }
  aeSetNote(layer, "single", { groups: paths });
  registerLayer(layer);
  finishLayer(layer, { opacity: 1, blendMode: "normal" }, { comp: comp, opacity: ctx.opacity, matte: ctx.matte, matteType: ctx.matteType });
  roots.push(layer);
  for (var r = first + 1; r < items.length; r++) {
    if (items[r].vector) continue;
    for (var q = r + 1; q < items.length; q++) if (items[q].vector) between = true;
    other(items[r]);
  }
  if (between) warnOnce("singleorder", "Single-layer mode stacks text, images and other non-shape layers above the shape layer; some were between shapes before.");
  return roots;
}

// The nodes of a SINGLE build in order, with frames and mixed groups opened up. `vector` items go into the layer.
function flattenSingle(nodes, opacity, items) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.kind === "group" && dissolvable(n)) {
      groupLossWarnings(n);
      flattenSingle(n.children || [], opacity * nodeOpacity(n), items);
    } else if ((n.kind === "shape" || n.kind === "group") && mergeable(n, false)) {
      items.push({ node: n, opacity: opacity, vector: true });
    } else if (n.kind === "group" && !(n.mask && n.mask.length) && !n.matte && !(n.effects && n.effects.length)) {
      // text or images inside: the group's parts go where they belong
      groupLossWarnings(n);
      flattenSingle(n.children || [], opacity * nodeOpacity(n), items);
    } else items.push({ node: n, opacity: opacity, vector: false });
  }
}

// The layer for a group's `matte` node. A node that would make several layers (a group) is precomposed
// first, so the matte is always one layer. An outer clip (the group's mask, a parent matte) clips the matte
// layer itself.
function buildMatteNode(mt, group, comp, outer, outerType) {
  var node = mt.node;
  if (node.kind === "group" || node.kind === "adjustment" || (node.kind === "shape" && arrowTypes(node) && !liveArrows(node))) {
    node = { kind: "comp", name: node.name || (group.name || "Group") + " matte", x: 0, y: 0, width: comp.width, height: comp.height, children: [node], opacity: 1, blendMode: "normal" };
  }
  var made = buildList([node], { comp: comp, opacity: 1, matte: null, top: false, mode: "split" });
  if (!made.length) return null;
  if (made.length > 1) warnOnce("mattemany", 'The matte of "' + (group.name || "Group") + '" made several layers; only the first is used as the matte.');
  var layer = made[0];
  if (outer) {
    // a layer has one track matte: when the matte layer already has one (an image crop), clip that instead
    var target = layer;
    try {
      if (layer.hasTrackMatte && layer.trackMatteLayer) target = layer.trackMatteLayer;
    } catch (e) {}
    setMatte(target, outer, outerType);
  }
  return layer;
}

// A white-filled shape layer used as an alpha track matte.
function buildMatteLayer(subpaths, name, comp) {
  var b = creativelinkPathBounds(subpaths);
  if (!isFinite(b[0])) return null;
  var c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  var layer = comp.layers.addShape();
  layer.name = name;
  setLayerTransform(layer, [0, 0], c);
  var root = layer.property("ADBE Root Vectors Group");
  var g = root.addProperty("ADBE Vector Group");
  g.name = name;
  removeMaterials(g);
  var gc = g.property("ADBE Vectors Group");
  addSubpaths(gc, subpaths, c);
  var f = g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");
  f.property("ADBE Vector Fill Color").setValue([1, 1, 1, 1]);
  layer.enabled = false;
  registerLayer(layer, false);
  return layer;
}

// ---- shapes ---------------------------------------------------------------------------------

function removeMaterials(group) {
  try {
    var m = group.property("ADBE Vector Materials Group");
    if (m) m.remove();
  } catch (e) {}
}

// Use the parametric hint only when it agrees with the geometry.
function usableHint(n) {
  var h = n.hint;
  if (hasBoolean(n)) return null;
  if (h && (h.type === "polygon" || h.type === "star")) return usablePolyHint(n, h);
  if (!h || (h.type !== "rect" && h.type !== "ellipse")) return null;
  if (!n.subpaths || n.subpaths.length !== 1 || !n.subpaths[0].closed) return null;
  if (!(h.width > 0 && h.height > 0)) return null;
  if (h.type === "rect" && h.radius && h.radius.length) {
    for (var i = 1; i < h.radius.length; i++) if (Math.abs(h.radius[i] - h.radius[0]) > 0.01) return null;
  }
  var cx = h.x + h.width / 2,
    cy = h.y + h.height / 2;
  var m = aeMatMul(aeMatTranslate(cx, cy), aeMatRotate(h.rotation || 0));
  var corners = [aeMatApply(m, -h.width / 2, -h.height / 2), aeMatApply(m, h.width / 2, -h.height / 2), aeMatApply(m, h.width / 2, h.height / 2), aeMatApply(m, -h.width / 2, h.height / 2)];
  var hb = [Infinity, Infinity, -Infinity, -Infinity];
  for (var k = 0; k < 4; k++) {
    hb[0] = Math.min(hb[0], corners[k][0]);
    hb[1] = Math.min(hb[1], corners[k][1]);
    hb[2] = Math.max(hb[2], corners[k][0]);
    hb[3] = Math.max(hb[3], corners[k][1]);
  }
  var pb = creativelinkPathBounds(n.subpaths);
  var tol = Math.max(0.75, 0.01 * Math.max(h.width, h.height));
  // a rotated rounded rect's path bounds sit inside its corner bounds; only check plain cases strictly
  var rounded = h.type === "rect" && h.radius && h.radius[0] > 0;
  var rotated = Math.abs((h.rotation || 0) % 90) > 0.01;
  if (h.type === "ellipse" || rounded) {
    if (rotated) {
      // centre must match
      if (Math.abs((pb[0] + pb[2]) / 2 - cx) > tol || Math.abs((pb[1] + pb[3]) / 2 - cy) > tol) return null;
      return h;
    }
  }
  for (var j = 0; j < 4; j++) if (Math.abs(hb[j] - pb[j]) > tol) return null;
  return h;
}

// Polygon / star hints (SCHEMA.md): vertex i at -90 deg + i * 360 / count on the ellipse inscribed in the
// box (stars alternate outer and inner vertices). The hint is used only when its vertices match the path
// (sharp corners) or its bounds do (rounded corners).
function polyVertices(h) {
  var n = Math.round(h.points);
  var star = h.type === "star";
  var count = star ? n * 2 : n;
  var ratio = typeof h.innerRatio === "number" ? h.innerRatio : 0.382;
  var cx = h.x + h.width / 2,
    cy = h.y + h.height / 2;
  var m = aeMatMul(aeMatTranslate(cx, cy), aeMatRotate(h.rotation || 0));
  var out = [];
  for (var i = 0; i < count; i++) {
    var a = ((-90 + (i * 360) / count) * Math.PI) / 180;
    var k = star && i % 2 ? ratio : 1;
    out.push(aeMatApply(m, (Math.cos(a) * k * h.width) / 2, (Math.sin(a) * k * h.height) / 2));
  }
  return out;
}

function usablePolyHint(n, h) {
  if (!(h.points >= 3) || !(h.width > 0 && h.height > 0)) return null;
  if (!n.subpaths || n.subpaths.length !== 1 || !n.subpaths[0].closed) return null;
  if (h.type === "star" && !(h.innerRatio > 0)) return null;
  var vs = polyVertices(h);
  var pts = n.subpaths[0].points;
  var tol = Math.max(1, 0.01 * Math.max(h.width, h.height));
  if (!(h.radius > 0)) {
    if (pts.length !== vs.length) return null;
    for (var i = 0; i < pts.length; i++) {
      var best = Infinity;
      for (var j = 0; j < vs.length; j++) best = Math.min(best, Math.abs(pts[i][0] - vs[j][0]) + Math.abs(pts[i][1] - vs[j][1]));
      if (best > tol) return null;
      // straight edges only
      if (Math.abs(pts[i][2] - pts[i][0]) + Math.abs(pts[i][3] - pts[i][1]) + Math.abs(pts[i][4] - pts[i][0]) + Math.abs(pts[i][5] - pts[i][1]) > 0.01) return null;
    }
    return h;
  }
  var vb = [Infinity, Infinity, -Infinity, -Infinity];
  for (var k = 0; k < vs.length; k++) {
    vb[0] = Math.min(vb[0], vs[k][0]);
    vb[1] = Math.min(vb[1], vs[k][1]);
    vb[2] = Math.max(vb[2], vs[k][0]);
    vb[3] = Math.max(vb[3], vs[k][1]);
  }
  var pb = creativelinkPathBounds(n.subpaths);
  for (var q = 0; q < 4; q++) if (Math.abs(vb[q] - pb[q]) > tol + h.radius) return null;
  return h;
}

// Ae's Round Corners cuts each corner a fixed distance along both edges; a corner radius r (an arc tangent
// to both edges, Figma's cornerRadius) cuts r / tan(angle / 2), with `angle` the interior angle at the
// outer vertices.
function roundCornerCut(h) {
  var n = Math.round(h.points);
  var half;
  if (h.type === "star") {
    var k = typeof h.innerRatio === "number" ? h.innerRatio : 0.382;
    half = Math.atan2(k * Math.sin(Math.PI / n), 1 - k * Math.cos(Math.PI / n));
  } else half = (Math.PI - (2 * Math.PI) / n) / 2;
  var t = Math.tan(half);
  return t > 1e-6 ? h.radius / t : h.radius;
}

// Centre of a shape node's geometry: the hint box, else its subpaths, else its boolean operands.
function shapeCentre(n, hint) {
  if (hint) return [hint.x + hint.width / 2, hint.y + hint.height / 2];
  var b = n.subpaths && n.subpaths.length ? creativelinkPathBounds(n.subpaths) : null;
  if ((!b || !isFinite(b[0])) && n.boolean) b = nodesBounds(n.boolean.operands || []);
  if (!b || !isFinite(b[0])) return [0, 0];
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}

function hasBoolean(n) {
  return !!(n.boolean && n.boolean.operands && n.boolean.operands.length);
}

// A fill/stroke blend mode in Ae only blends with what sits under it inside the same shape layer, so on a
// layer of its own it does nothing. When every paint shares one blend mode, move it to the layer.
function liftPaintBlend(n) {
  if (n.blendMode && n.blendMode !== "normal" && n.blendMode !== "passThrough") return n;
  var paints = [], i, mode = null;
  for (i = 0; i < (n.fills || []).length; i++) paints.push(n.fills[i]);
  for (i = 0; i < (n.strokes || []).length; i++) paints.push(n.strokes[i].paint || {});
  if (!paints.length) return n;
  for (i = 0; i < paints.length; i++) {
    var m = paints[i].blendMode || "normal";
    if (mode === null) mode = m;
    else if (m !== mode) return n;
  }
  if (mode === "normal") return n;
  var out = {}, k;
  for (k in n) if (n.hasOwnProperty(k)) out[k] = n[k];
  var strip = function (p) {
    var c = {}, q;
    for (q in p) if (p.hasOwnProperty(q) && q !== "blendMode") c[q] = p[q];
    return c;
  };
  out.fills = [];
  for (i = 0; i < (n.fills || []).length; i++) out.fills.push(strip(n.fills[i]));
  out.strokes = [];
  for (i = 0; i < (n.strokes || []).length; i++) {
    var st = strip(n.strokes[i]);
    if (n.strokes[i].paint) st.paint = strip(n.strokes[i].paint);
    out.strokes.push(st);
  }
  out.blendMode = mode;
  return out;
}

function buildShapeLayer(n, ctx) {
  if ((!n.subpaths || !n.subpaths.length) && !hasBoolean(n)) return null;
  n = liftPaintBlend(n);
  var comp = ctx.comp;
  var hint = usableHint(n);
  var layer = comp.layers.addShape();
  layer.name = n.name || "Shape";
  var centre = shapeCentre(n, hint),
    rotation = hint ? hint.rotation || 0 : 0;
  setLayerTransform(layer, [0, 0], centre, null, rotation);
  addShapeGroup(layer, layer.property("ADBE Root Vectors Group"), n, centre, false, hint);
  registerLayer(layer);
  finishLayer(layer, n, ctx);
  return [layer];
}

// One "ADBE Vector Group" for a shape node. `origin` is where the group's parent space sits in
// comp coordinates. In merged layers the group carries the node's offset, rotation, opacity and
// blend mode; in its own layer the layer carries them.
function addShapeGroup(layer, contents, n, origin, merged, hint) {
  if (hint === undefined) hint = usableHint(n);
  var centre = shapeCentre(n, hint);
  var g = contents.addProperty("ADBE Vector Group");
  g.name = n.name || "Shape";
  removeMaterials(g);
  var tg = g.property("ADBE Vector Transform Group");
  if (merged) {
    aeSet(tg, "ADBE Vector Position", [centre[0] - origin[0], centre[1] - origin[1]]);
    if (hint && hint.rotation) aeSet(tg, "ADBE Vector Rotation", hint.rotation);
    aeSet(tg, "ADBE Vector Group Opacity", nodeOpacity(n) * 100);
    if (n.blendMode && n.blendMode !== "normal") aeSet(g, "ADBE Vector Blend Mode", aeShapeBlend(n.blendMode));
  } else if (Math.abs(centre[0] - origin[0]) > 1e-6 || Math.abs(centre[1] - origin[1]) > 1e-6) {
    aeSet(tg, "ADBE Vector Position", [centre[0] - origin[0], centre[1] - origin[1]]);
  }
  // The group's local frame: origin at `centre`, rotated by the hint rotation.
  var local = hint && hint.rotation ? aeMatMul(aeMatRotate(-hint.rotation), aeMatTranslate(-centre[0], -centre[1])) : aeMatTranslate(-centre[0], -centre[1]);
  var gc = g.property("ADBE Vectors Group");
  var strokes = n.strokes || [];
  var fills = n.fills || [];
  var anyClosed = hasBoolean(n);
  for (var s = 0; n.subpaths && s < n.subpaths.length; s++) if (n.subpaths[s].closed) anyClosed = true;
  var aligned = false;
  for (var k = 0; k < strokes.length; k++) if (strokes[k] && strokes[k].align && strokes[k].align !== "center" && anyClosed) aligned = true;
  var gpath = groupPath(g);
  if (liveArrows(n)) {
    addArrowedLine(layer, g, n, local);
    return g;
  }
  if (!aligned) {
    addGeometry(gc, n, hint, local);
    gc = g.property("ADBE Vectors Group");
    var ns = 0,
      nf = 0;
    for (var i = strokes.length - 1; i >= 0; i--) if (strokes[i]) {
      addStroke(gc, strokes[i], local, layer, gpath, 0);
      ns++;
    }
    if (!ns) addPlaceholder(gc, "ADBE Vector Graphic - Stroke");
    for (var j = fills.length - 1; j >= 0; j--) if (fills[j]) {
      addFill(gc, fills[j], local, layer, gpath);
      nf++;
    }
    if (!nf) addPlaceholder(gc, "ADBE Vector Graphic - Fill");
  } else {
    // Inside/outside strokes: each stroke gets its own sub-group with the geometry offset by half
    // its width, above a sub-group holding the fills (Offset Paths would otherwise move the fills too).
    for (var a = strokes.length - 1; a >= 0; a--) {
      if (!strokes[a]) continue;
      var sg = gc.addProperty("ADBE Vector Group");
      sg.name = "Stroke " + (a + 1);
      removeMaterials(sg);
      var sgc = sg.property("ADBE Vectors Group");
      addGeometry(sgc, n, hint, local);
      var st = strokes[a];
      var off = 0;
      if (st.align === "inside") off = -st.width / 2;
      else if (st.align === "outside") off = st.width / 2;
      if (off) {
        var o = sg.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Offset");
        o.name = "Stroke align: " + st.align;
        o.property("ADBE Vector Offset Amount").setValue(off);
        o.property("ADBE Vector Offset Line Join").setValue(joinValue(st.join));
        if (st.miterLimit) o.property("ADBE Vector Offset Miter Limit").setValue(Math.max(1, st.miterLimit));
      }
      addStroke(sg.property("ADBE Vectors Group"), st, local, layer, groupPath(sg), 0);
      gc = g.property("ADBE Vectors Group");
    }
    if (fills.length) {
      var fg = gc.addProperty("ADBE Vector Group");
      fg.name = "Fill";
      removeMaterials(fg);
      addGeometry(fg.property("ADBE Vectors Group"), n, hint, local);
      for (var f = fills.length - 1; f >= 0; f--) if (fills[f]) addFill(fg.property("ADBE Vectors Group"), fills[f], local, layer, groupPath(fg));
    }
  }
  return g;
}

// args.placeholders (default on): a shape without a fill or
// stroke gets a switched-off one, ready to be switched on in After Effects. Readers skip switched-off paints.
function addPlaceholder(gc, matchName) {
  if (!B.placeholders) return;
  try {
    var p = gc.addProperty(matchName);
    p.enabled = false;
  } catch (e) {}
}

// ---- arrowheads ---------------------------------------------------------------------------------
// A single open path with stroke arrows gets live heads (SCHEMA.md):
//   <shape group>
//     Arrowheads            Start: <type> / End: <type> groups, drawn above the line; their position and
//                           rotation follow the line's path at the "Arrow trim" ends, so animating the
//                           trim drags the heads along. Head colours follow the line's stroke colour.
//     Line                  the path, the "Arrow trim" Trim Paths (shortens the line under filled
//                           heads), then the strokes and fills.
// Anything else with arrows (several subpaths, closed paths) is expanded to static head shapes.

function arrowTypes(n) {
  if (!n.strokes) return null;
  for (var i = 0; i < n.strokes.length; i++) {
    var t = creativelinkArrowTypes(n.strokes[i]);
    if (t) return { types: t, index: i };
  }
  return null;
}

function liveArrows(n) {
  var a = arrowTypes(n);
  return !!a && n.subpaths && n.subpaths.length === 1 && !n.subpaths[0].closed && n.subpaths[0].points.length > 1;
}

function addArrowedLine(layer, g, n, local) {
  var a = arrowTypes(n);
  var st = n.strokes[a.index];
  var w = st.width > 0 ? st.width : 1;
  var sp = n.subpaths[0];
  var len = creativelinkPathLength(sp);
  var hs = a.types[0] ? creativelinkArrowHead(a.types[0], w) : null,
    he = a.types[1] ? creativelinkArrowHead(a.types[1], w) : null;
  var inS = hs ? Math.min(hs.inset, len / 3) / len : 0,
    inE = he ? Math.min(he.inset, len / 3) / len : 0;
  var heads = g.property("ADBE Vectors Group").addProperty("ADBE Vector Group");
  heads.name = "Arrowheads";
  removeMaterials(heads);
  var hpath = groupPath(heads); // adding a sibling invalidates `heads`
  var line = g.property("ADBE Vectors Group").addProperty("ADBE Vector Group");
  line.name = "Line";
  removeMaterials(line);
  var lpath = groupPath(line);
  addPath(line.property("ADBE Vectors Group"), sp, local);
  var trim = resolvePath(layer, lpath).property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim");
  trim.name = "Arrow trim";
  trim.property("ADBE Vector Trim Start").setValue(inS * 100);
  trim.property("ADBE Vector Trim End").setValue(100 - inE * 100);
  var strokes = n.strokes,
    fills = n.fills || [];
  for (var i = strokes.length - 1; i >= 0; i--) if (strokes[i]) addStroke(resolvePath(layer, lpath).property("ADBE Vectors Group"), strokes[i], local, layer, lpath, 0);
  for (var j = fills.length - 1; j >= 0; j--) if (fills[j]) addFill(resolvePath(layer, lpath).property("ADBE Vectors Group"), fills[j], local, layer, lpath);
  if (hs) addHead(layer, hpath, "Start", a.types[0], hs, st, w, inS);
  if (he) addHead(layer, hpath, "End", a.types[1], he, st, w, inE);
}

// One head group. Expressions reach the line from the head through fixed parent levels:
// head Transform property -> 5 levels up is the shape group's contents, whose 2nd item is "Line".
function addHead(layer, hpath, which, type, head, st, w, inset) {
  var hc = resolvePath(layer, hpath).property("ADBE Vectors Group");
  var hg = hc.addProperty("ADBE Vector Group");
  hg.name = which + ": " + type;
  removeMaterials(hg);
  var gp = groupPath(hg);
  var shape = new Shape();
  var v = [],
    ins = [],
    outs = [];
  for (var i = 0; i < head.points.length; i++) {
    var p = head.points[i];
    v.push([p[0], p[1]]);
    ins.push([p[2] - p[0], p[3] - p[1]]);
    outs.push([p[4] - p[0], p[5] - p[1]]);
  }
  shape.vertices = v;
  shape.inTangents = ins;
  shape.outTangents = outs;
  shape.closed = head.closed;
  resolvePath(layer, gp).property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Group").property("ADBE Vector Shape").setValue(shape);
  var paint = st.paint || { type: "solid", rgb: [0, 0, 0], opacity: 1 };
  var rgb = solidOf(paint) || [0, 0, 0];
  var live = paint.type === "solid";
  // from a head's paint property, 6 levels up is the shape group's contents
  var colorExpr = live ? 'try { thisProperty.propertyGroup(6)(2)("ADBE Vectors Group")("ADBE Vector Graphic - Stroke")("ADBE Vector Stroke Color") } catch (e) { value }' : null;
  var c = aeColor(rgb);
  var hcon = resolvePath(layer, gp).property("ADBE Vectors Group");
  if (head.stroked) {
    var sk = hcon.addProperty("ADBE Vector Graphic - Stroke");
    sk.property("ADBE Vector Stroke Color").setValue([c[0], c[1], c[2], 1]);
    sk.property("ADBE Vector Stroke Width").setValue(w);
    sk.property("ADBE Vector Stroke Opacity").setValue(paintOpacity(paint));
    sk.property("ADBE Vector Stroke Line Cap").setValue(2);
    sk.property("ADBE Vector Stroke Line Join").setValue(2);
    if (colorExpr) sk.property("ADBE Vector Stroke Color").expression = colorExpr;
    sk.property("ADBE Vector Stroke Width").expression = 'try { thisProperty.propertyGroup(6)(2)("ADBE Vectors Group")("ADBE Vector Graphic - Stroke")("ADBE Vector Stroke Width") } catch (e) { value }';
  } else {
    var fl = hcon.addProperty("ADBE Vector Graphic - Fill");
    fl.property("ADBE Vector Fill Color").setValue([c[0], c[1], c[2], 1]);
    fl.property("ADBE Vector Fill Opacity").setValue(paintOpacity(paint));
    if (colorExpr) fl.property("ADBE Vector Fill Color").expression = colorExpr;
  }
  var start = which === "Start";
  var where =
    'var line = thisProperty.propertyGroup(5)(2)("ADBE Vectors Group");\n' +
    'var path = line("ADBE Vector Shape - Group")("ADBE Vector Shape");\n' +
    "var p = " + (start ? 0 : 1) + ";\n" +
    'try { p = line("ADBE Vector Filter - Trim")("ADBE Vector Trim ' + (start ? "Start" : "End") + '") / 100 ' + (start ? "- " : "+ ") + aeNum(inset) + "; } catch (e) {}\n" +
    "p = Math.min(1, Math.max(0, p));\n";
  var tg = resolvePath(layer, gp).property("ADBE Vector Transform Group");
  tg.property("ADBE Vector Position").expression = where + "path.pointOnPath(p);";
  tg.property("ADBE Vector Rotation").expression =
    where + "var d = path.tangentOnPath(Math.min(0.999, Math.max(0.001, p)));\nMath.atan2(d[1], d[0]) * 180 / Math.PI" + (start ? " + 180;" : ";");
}

// Property indices from the layer down to `prop`, so it can be found again after the layer's
// structure changes (applyPreset and addProperty invalidate references).
function groupPath(prop) {
  var path = [];
  var p = prop;
  while (p && p.propertyDepth > 0) {
    path.unshift(p.propertyIndex);
    p = p.parentProperty;
  }
  return path;
}

function resolvePath(layer, path) {
  var p = layer;
  for (var i = 0; i < path.length; i++) p = p.property(path[i]);
  return p;
}

function addGeometry(gc, n, hint, local) {
  if (hasBoolean(n)) {
    addBoolean(gc, n.boolean, local);
    return;
  }
  if (hint && (hint.type === "polygon" || hint.type === "star")) {
    addPolystar(gc, hint);
    return;
  }
  if (hint && hint.type === "rect") {
    var r = gc.addProperty("ADBE Vector Shape - Rect");
    r.property("ADBE Vector Rect Size").setValue([hint.width, hint.height]);
    var rad = hint.radius && hint.radius.length ? hint.radius[0] : 0;
    if (rad > 0) r.property("ADBE Vector Rect Roundness").setValue(rad);
    return;
  }
  if (hint && hint.type === "ellipse") {
    var e = gc.addProperty("ADBE Vector Shape - Ellipse");
    e.property("ADBE Vector Ellipse Size").setValue([hint.width, hint.height]);
    return;
  }
  addSubpaths(gc, n.subpaths, null, local);
}

// A live polystar centred on the group origin. A box that isn't square squashes the star in a nested group
//; Round Corners sits after that group, so the corners aren't squashed.
function addPolystar(gc, h) {
  var w = h.width,
    ht = h.height,
    R = Math.max(w, ht) / 2;
  var target = gc;
  if (Math.abs(w - ht) > 1e-6) {
    var inner = gc.addProperty("ADBE Vector Group");
    inner.name = "Polystar";
    removeMaterials(inner);
    aeSet(inner.property("ADBE Vector Transform Group"), "ADBE Vector Scale", [(w / (2 * R)) * 100, (ht / (2 * R)) * 100]);
    target = inner.property("ADBE Vectors Group");
  }
  var st = target.addProperty("ADBE Vector Shape - Star");
  st.property("ADBE Vector Star Type").setValue(h.type === "star" ? 1 : 2);
  st.property("ADBE Vector Star Points").setValue(Math.round(h.points));
  st.property("ADBE Vector Star Outer Radius").setValue(R);
  if (h.type === "star") st.property("ADBE Vector Star Inner Radius").setValue(R * (typeof h.innerRatio === "number" ? h.innerRatio : 0.382));
  if (h.radius > 0) {
    var rc = gc.addProperty("ADBE Vector Filter - RC");
    rc.property("ADBE Vector RoundCorner Radius").setValue(roundCornerCut(h));
  }
}

// A live boolean (SCHEMA.md shape `boolean`): one sub-group per operand, back to front (the first is Merge
// Paths' base, as for subpath ops), then Merge Paths with the op. Operands with a usable hint stay live
// primitives; nested booleans nest. Operand paints are ignored.
function addBoolean(gc, bool, local) {
  var ops = bool.operands || [];
  for (var i = 0; i < ops.length; i++) {
    if (!ops[i]) continue;
    try {
      gc = addOperand(gc, ops[i], local);
    } catch (e) {
      creativelinkWarn('Boolean operand "' + (ops[i].name || "") + '" skipped: ' + errorText(e));
    }
  }
  var mp = gc.addProperty("ADBE Vector Filter - Merge");
  mp.property("ADBE Vector Merge Type").setValue(MERGE_TYPE[bool.op] || 2);
}

function addOperand(container, o, local) {
  var g = container.addProperty("ADBE Vector Group");
  g.name = o.name || "Operand";
  removeMaterials(g);
  var gc = g.property("ADBE Vectors Group");
  if (o.kind === "shape" && hasBoolean(o)) addBoolean(gc, o.boolean, local);
  else if (o.kind === "shape" && o.subpaths && o.subpaths.length) {
    var h = usableHint(o);
    if (h) {
      var c = aeMatApply(local, h.x + h.width / 2, h.y + h.height / 2);
      var tg = g.property("ADBE Vector Transform Group");
      aeSet(tg, "ADBE Vector Position", c);
      var rot = (h.rotation || 0) + (Math.atan2(local[1], local[0]) * 180) / Math.PI;
      if (Math.abs(rot) > 1e-6) aeSet(tg, "ADBE Vector Rotation", rot);
      addGeometry(g.property("ADBE Vectors Group"), o, h, null);
    } else addSubpaths(gc, o.subpaths, null, local);
  } else if (o.kind === "group") {
    var subs = [];
    collectShapePaths(o.children || [], subs);
    if (subs.length) addSubpaths(gc, subs, null, local);
  } else warnOnce("operand:" + o.kind, "Boolean operands of kind " + o.kind + " are skipped in After Effects.");
  return g.parentProperty; // adding may invalidate `container`
}

function collectShapePaths(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    if (n.kind === "shape" && n.subpaths) for (var j = 0; j < n.subpaths.length; j++) out.push(n.subpaths[j]);
    if (n.children) collectShapePaths(n.children, out);
  }
}

function makeShape(sp, local) {
  var sh = new Shape();
  var v = [],
    ins = [],
    outs = [];
  for (var i = 0; i < sp.points.length; i++) {
    var p = sp.points[i];
    var a = aeMatApply(local, p[0], p[1]);
    var pi = aeMatApply(local, p[2], p[3]);
    var po = aeMatApply(local, p[4], p[5]);
    v.push(a);
    ins.push([pi[0] - a[0], pi[1] - a[1]]);
    outs.push([po[0] - a[0], po[1] - a[1]]);
  }
  sh.vertices = v;
  sh.inTangents = ins;
  sh.outTangents = outs;
  sh.closed = !!sp.closed;
  return sh;
}

function addPath(gc, sp, local) {
  if (!sp.points || !sp.points.length) return;
  var p = gc.addProperty("ADBE Vector Shape - Group");
  p.property("ADBE Vector Shape").setValue(makeShape(sp, local));
}

var MERGE_TYPE = { add: 2, subtract: 3, intersect: 4, xor: 5 };

// Subpath ops become Merge Paths. Ae merges every path above the operator in the group, with the
// top-most path as the base, so a run of equal ops shares one Merge Paths and a change of op nests
// the result so far in a sub-group.
function addSubpaths(gc, subpaths, centre, local) {
  if (!local) local = aeMatTranslate(-centre[0], -centre[1]);
  var allAdd = true;
  for (var i = 1; i < subpaths.length; i++) if (subpaths[i].op && subpaths[i].op !== "add") allAdd = false;
  if (subpaths.length < 2 || allAdd) {
    for (var j = 0; j < subpaths.length; j++) addPath(gc, subpaths[j], local);
    return;
  }
  emitMerged(gc, subpaths, subpaths.length - 1, local);
}

function emitMerged(container, subpaths, last, local) {
  var op = subpaths[last].op || "add";
  var start = last;
  while (start > 1 && (subpaths[start - 1].op || "add") === op) start--;
  if (start === 1) addPath(container, subpaths[0], local);
  else {
    var sub = container.addProperty("ADBE Vector Group");
    sub.name = "Merge";
    removeMaterials(sub);
    emitMerged(sub.property("ADBE Vectors Group"), subpaths, start - 1, local);
    container = sub.parentProperty;
  }
  for (var i = start; i <= last; i++) addPath(container, subpaths[i], local);
  var mp = container.addProperty("ADBE Vector Filter - Merge");
  mp.property("ADBE Vector Merge Type").setValue(MERGE_TYPE[op] || 2);
}

function capValue(c) {
  if (c === "round") return 2;
  if (c === "square") return 3;
  return 1;
}

function joinValue(j) {
  if (j === "round") return 2;
  if (j === "bevel") return 3;
  return 1;
}

function paintOpacity(p) {
  return typeof p.opacity === "number" ? aeClamp(p.opacity, 0, 1) * 100 : 100;
}

// Gradient colours are applied after the whole build: applyPreset invalidates DOM references.
var PENDING_GRADIENTS = [];

function addGradientProps(prop, paint, local, layer) {
  aeSet(prop, "ADBE Vector Grad Type", paint.gradient === "radial" ? 2 : 1);
  var s = aeMatApply(local, paint.start[0], paint.start[1]);
  var e = aeMatApply(local, paint.end[0], paint.end[1]);
  aeSet(prop, "ADBE Vector Grad Start Pt", s);
  aeSet(prop, "ADBE Vector Grad End Pt", e);
}

function addFill(gc, paint, local, layer, gpath) {
  var p;
  if (paint.type === "gradient" && paint.start && paint.end) {
    p = gc.addProperty("ADBE Vector Graphic - G-Fill");
    addGradientProps(p, paint, local, layer);
    PENDING_GRADIENTS.push({ layer: layer, path: groupPath(p), stops: paint.stops || [] });
  } else if (paint.type === "solid" || paint.rgb) {
    p = gc.addProperty("ADBE Vector Graphic - Fill");
    var c = aeColor(paint.rgb);
    p.property("ADBE Vector Fill Color").setValue([c[0], c[1], c[2], 1]);
  } else {
    creativelinkWarn('Unsupported fill type "' + paint.type + '" skipped.');
    return;
  }
  p.property("ADBE Vector Fill Opacity").setValue(paintOpacity(paint));
  if (paint.blendMode && paint.blendMode !== "normal") p.property("ADBE Vector Blend Mode").setValue(aeShapeBlend(paint.blendMode));
}

function addStroke(gc, st, local, layer, gpath) {
  var paint = st.paint || { type: "solid", rgb: [0, 0, 0] };
  var p;
  if (paint.type === "gradient" && paint.start && paint.end) {
    p = gc.addProperty("ADBE Vector Graphic - G-Stroke");
    addGradientProps(p, paint, local, layer);
    PENDING_GRADIENTS.push({ layer: layer, path: groupPath(p), stops: paint.stops || [] });
  } else {
    p = gc.addProperty("ADBE Vector Graphic - Stroke");
    var c = aeColor(paint.rgb);
    p.property("ADBE Vector Stroke Color").setValue([c[0], c[1], c[2], 1]);
  }
  p.property("ADBE Vector Stroke Opacity").setValue(paintOpacity(paint));
  p.property("ADBE Vector Stroke Width").setValue(Math.max(0, st.width || 0));
  p.property("ADBE Vector Stroke Line Cap").setValue(capValue(st.cap));
  if (st.miterLimit) {
    try {
      p.property("ADBE Vector Stroke Miter Limit").setValue(Math.max(1, st.miterLimit));
    } catch (e) {}
  }
  p.property("ADBE Vector Stroke Line Join").setValue(joinValue(st.join));
  if (paint.blendMode && paint.blendMode !== "normal") p.property("ADBE Vector Blend Mode").setValue(aeShapeBlend(paint.blendMode));
  var d = st.dashes || [];
  if (d.length) {
    if (d.length % 2) d = d.concat(d);
    if (d.length > 6) {
      warnOnce("dashes", "After Effects strokes take at most 3 dash/gap pairs; longer dash patterns were cut.");
      d = d.slice(0, 6);
    }
    var dg = p.property("ADBE Vector Stroke Dashes");
    for (var k = 0; k < d.length; k += 2) {
      dg.addProperty("ADBE Vector Stroke Dash " + (k / 2 + 1)).setValue(Math.max(0, d[k]));
      dg.addProperty("ADBE Vector Stroke Gap " + (k / 2 + 1)).setValue(Math.max(0, d[k + 1]));
    }
    dg.addProperty("ADBE Vector Stroke Offset").setValue(st.dashOffset || 0);
  }
}

function applyPendingGradients() {
  for (var i = 0; i < PENDING_GRADIENTS.length; i++) {
    var g = PENDING_GRADIENTS[i];
    var ok = false;
    try {
      var prop = resolvePath(g.layer, g.path);
      ok = g.direct ? aeApplyGradientPreset(prop, g.stops, g.layer, B.tmpDir) : aeApplyGradientColors(prop, g.stops, g.layer, B.tmpDir);
    } catch (e) {
      creativelinkWarn("Gradient colours on \"" + g.layer.name + "\" failed (" + e + "); kept After Effects' default.");
    }
    if (!ok) warnOnce("gradfail", "Some gradient colours couldn't be applied.");
  }
  PENDING_GRADIENTS = [];
  try {
    aeDeselectAll(B.comp);
  } catch (e2) {}
}

// ---- text -------------------------------------------------------------------------------------

function capsValue(c) {
  if (c === "allCaps") return FontCapsOption.FONT_ALL_CAPS;
  if (c === "smallCaps") return FontCapsOption.FONT_SMALL_CAPS;
  return FontCapsOption.FONT_NORMAL_CAPS;
}

function baselineValue(b) {
  if (b === "superscript") return FontBaselineOption.FONT_FAUXED_SUPERSCRIPT;
  if (b === "subscript") return FontBaselineOption.FONT_FAUXED_SUBSCRIPT;
  return FontBaselineOption.FONT_NORMAL_BASELINE;
}

function justValue(a) {
  if (a === "center") return ParagraphJustification.CENTER_JUSTIFY;
  if (a === "right") return ParagraphJustification.RIGHT_JUSTIFY;
  if (a === "justifyLeft") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_LEFT;
  if (a === "justifyCenter") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_CENTER;
  if (a === "justifyRight") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_RIGHT;
  if (a === "justifyAll") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_FULL;
  return ParagraphJustification.LEFT_JUSTIFY;
}

function autoKernValue(k) {
  if (k === "optical") return AutoKernType.OPTICAL_KERN;
  if (k === "none") return AutoKernType.NO_AUTO_KERN;
  return AutoKernType.METRIC_KERN;
}

// o: a TextDocument or a CharacterRange (isRange). Each attribute is set on its own so one failure (an old
// Ae, a missing font) doesn't lose the rest.
function applyRunStyle(o, run, isRange) {
  function set(fn) {
    try {
      fn();
    } catch (e) {}
  }
  var font = runFont(run);
  if (font) set(function () { o.font = font; });
  if (run.size) set(function () { o.fontSize = aeClamp(run.size, 0.1, 1296); });
  set(function () { o.applyFill = true; });
  set(function () { o.fillColor = aeColor(run.rgb || [0, 0, 0]); });
  var st = run.stroke;
  if (st && st.width > 0) {
    set(function () { o.applyStroke = true; });
    set(function () { o.strokeColor = aeColor(st.rgb || [0, 0, 0]); });
    set(function () { o.strokeWidth = st.width; });
    set(function () { o.strokeOverFill = st.overFill !== false; });
    if (typeof st.opacity === "number" && st.opacity < 1) warnOnce("strokeop", "After Effects text strokes have no opacity of their own; used full opacity.");
  } else set(function () { o.applyStroke = false; });
  // on a range, auto kerning goes per insertion point (setKerns)
  if (!isRange && typeof AutoKernType !== "undefined") set(function () { o.autoKernType = autoKernValue(run.kerning); });
  set(function () { o.tracking = Math.round(run.tracking || 0); });
  if (run.leading === null || run.leading === undefined) set(function () { o.autoLeading = true; });
  else set(function () { o.autoLeading = false; o.leading = run.leading; });
  set(function () { o.baselineShift = run.baselineShift || 0; });
  set(function () { o.horizontalScale = (run.hScale || 100) / 100; });
  set(function () { o.verticalScale = (run.vScale || 100) / 100; });
  set(function () { o.fontCapsOption = capsValue(run.caps); });
  set(function () { o.fontBaselineOption = baselineValue(run.baseline); });
  if (run.underline || run.strike) warnOnce("underline", "After Effects text has no underline or strikethrough; skipped.");
}

// The font to set for a run. Generated variable-instance names ("Inter_650.000wght_0ital") resolve in
// After Effects directly. Otherwise: family + style, then the family's style nearest the weight axis,
// then Regular. A run whose instance only matched through the family gets a "Font Axes" animator
// (run._axisAnimator) so its axis values still apply.
function runFont(run) {
  if (!run.font) return null;
  if (!B.fontCache) B.fontCache = {};
  var key = run.font + "|" + (run.family || "") + "|" + (run.style || "");
  if (B.fontCache.hasOwnProperty(key)) {
    var hit = B.fontCache[key];
    if (hit && hit.animator) run._axisAnimator = true;
    if (!hit || (hit.name !== run.font && !hit.animator)) run._substitute = true;
    return hit ? hit.name : null;
  }
  var res = null;
  if (aeFontExists(run.font)) res = { name: run.font };
  else {
    var axes = creativelinkFontAxes(run.font);
    var styles = [];
    if (run.style) styles.push(run.style);
    if (axes && typeof axes.wght === "number") styles = styles.concat(creativelinkWeightStyles(axes.wght));
    styles.push("Regular");
    var alt = null;
    try {
      if (run.family && app.fonts.getFontsByFamilyNameAndStyleName) {
        for (var i = 0; i < styles.length && !alt; i++) {
          var f = app.fonts.getFontsByFamilyNameAndStyleName(run.family, styles[i]);
          if (f && f.length) alt = f[0].postScriptName;
        }
      }
    } catch (e) {}
    if (alt) {
      res = { name: alt, animator: !!axes };
      if (!axes) warnOnce("font:" + run.font, 'Font "' + run.font + '" isn\'t available to After Effects; used ' + alt + ' (the layer remembers "' + run.font + '").');
    } else warnOnce("font:" + run.font, 'Font "' + run.font + '" isn\'t available to After Effects; it shows its default font, and the layer remembers "' + run.font + '" for later transfers.');
  }
  B.fontCache[key] = res;
  if (res && res.animator) run._axisAnimator = true;
  if (!res || (res.name !== run.font && !res.animator)) run._substitute = true;
  return res ? res.name : null;
}

// A font After Effects doesn't have (Myriad Pro, which only Illustrator and Photoshop ship, is the usual
// one) is shown with a substitute. The layer comment remembers what each run asked for and which font Ae
// used instead, so jsx/ae-read.jsx can send the original font on, as long as the text and that run's
// font are unchanged (note "font substitutes", see aeSetNote in jsx/lib/ae.jsx).

function rememberSubstitutes(layer, prop, text, runs) {
  var subs = [];
  var td = prop.value;
  for (var i = 0; i < runs.length; i++) {
    var r = runs[i];
    if (!r._substitute || !r.font) continue;
    var from = aeClamp(r.from || 0, 0, text.length),
      to = aeClamp(r.to, 0, text.length);
    if (to <= from) continue;
    var used = null;
    try {
      used = typeof td.characterRange === "function" ? td.characterRange(from, to).font : td.font;
    } catch (e) {
      used = td.font;
    }
    if (!used || used === r.font) continue;
    subs.push([from, to, r.font, r.family || "", r.style || "", used]);
  }
  if (!subs.length) return;
  aeSetNote(layer, "font substitutes", { text: text.length, runs: subs });
}

// One "Font Axes" text animator per run that needs one, limited to the run's characters (index units).
function addAxisAnimators(layer, runs, textLength) {
  var need = [];
  for (var i = 0; i < runs.length; i++) if (runs[i]._axisAnimator && runs[i].axes) need.push(runs[i]);
  for (var k = 0; k < need.length; k++) {
    var run = need[k];
    try {
      var anims = layer.property("ADBE Text Properties").property("ADBE Text Animators");
      var a = anims.addProperty("ADBE Text Animator");
      a.name = need.length > 1 ? "Font Axes " + (k + 1) : "Font Axes";
      var idx = a.propertyIndex;
      var whole = (run.from || 0) <= 0 && run.to >= textLength;
      if (!whole) {
        var sel = a.property("ADBE Text Selectors").addProperty("ADBE Text Selector");
        sel.property("ADBE Text Range Advanced").property("ADBE Text Range Units").setValue(2);
        sel = layer.property("ADBE Text Properties").property("ADBE Text Animators").property(idx).property("ADBE Text Selectors").property(1);
        sel.property("ADBE Text Index Start").setValue(run.from || 0);
        sel.property("ADBE Text Index End").setValue(run.to);
      }
      for (var tag in run.axes) {
        if (!run.axes.hasOwnProperty(tag)) continue;
        try {
          var props = layer.property("ADBE Text Properties").property("ADBE Text Animators").property(idx).property("ADBE Text Animator Properties");
          props.addVariableFontAxis(tag).setValue(run.axes[tag]);
        } catch (e) {
          warnOnce("axis:" + tag, 'Couldn\'t animate the variable font axis "' + tag + '" on "' + layer.name + '".');
        }
      }
    } catch (e2) {
      warnOnce("axes", "Variable font axes need After Effects 24.0 or later; they were skipped.");
    }
  }
}

function sameStyle(a, b) {
  var keys = ["font", "size", "tracking", "leading", "baselineShift", "hScale", "vScale", "caps", "baseline", "kerning", "kern"];
  for (var i = 0; i < keys.length; i++) if (a[keys[i]] !== b[keys[i]]) return false;
  if (LJSON.stringify(a.stroke || null) !== LJSON.stringify(b.stroke || null)) return false;
  var ra = a.rgb || [0, 0, 0],
    rb = b.rgb || [0, 0, 0];
  return ra[0] === rb[0] && ra[1] === rb[1] && ra[2] === rb[2];
}

function buildText(n, ctx) {
  var comp = ctx.comp;
  var text = String(n.text || "");
  if (!text.length) text = " ";
  var runs = n.runs && n.runs.length ? n.runs : [{ from: 0, to: text.length, size: 24, rgb: [0, 0, 0] }];
  var frame = n.frame || { type: "point", x: 0, y: 0 };
  var onPath = frame.type === "path" && frame.path && frame.path.points && frame.path.points.length > 1;
  if (frame.type === "path" && !onPath) frame = { type: "point", x: 0, y: 0 };
  var area = frame.type === "area" && frame.width > 0 && frame.height > 0;
  var size0 = runs[0].size || 24;
  var layer;
  if (area) layer = comp.layers.addBoxText([Math.max(frame.width, 0.75 * size0), Math.max(frame.height, 0.75 * size0)]);
  else layer = comp.layers.addText();
  var prop = layer.property("ADBE Text Properties").property("ADBE Text Document");
  var td = prop.value;
  var mixed = fillTextDocument(td, n, text, runs);
  prop.setValue(td);
  layer.name = n.name || text.replace(/[\r\n\u0003]+/g, " ").substr(0, 40);
  // inside a component: the node id, so instance overrides find this layer (see applyOverrides)
  if (B.inComponent && n.id !== undefined && n.id !== null) aeSetNote(layer, "id", String(n.id));
  rememberSubstitutes(layer, prop, text, mixed ? runs : [{ from: 0, to: text.length, font: runs[0].font, family: runs[0].family, style: runs[0].style, _substitute: runs[0]._substitute }]);
  // with a single style, runs[0] stands for the whole text
  addAxisAnimators(layer, mixed ? runs : [{ _axisAnimator: runs[0]._axisAnimator, axes: runs[0].axes, from: 0, to: text.length }], text.length);
  var rot = n.rotation || 0;
  if (onPath) {
    setLayerTransform(layer, [0, 0], [0, 0], null, 0);
    textOnPath(layer, frame, n.align);
  } else if (area) {
    var w = Math.max(frame.width, 0.75 * size0),
      h = Math.max(frame.height, 0.75 * size0);
    var bp = prop.value.boxTextPos;
    var anchor = [bp[0] + w / 2, bp[1] + h / 2];
    setLayerTransform(layer, anchor, [frame.x + frame.width / 2, frame.y + frame.height / 2], null, rot);
  } else {
    setLayerTransform(layer, [0, 0], [frame.x, frame.y], null, rot);
  }
  // per-run opacity can't be expressed; fold a shared run opacity into the layer
  var runOp = typeof runs[0].opacity === "number" ? runs[0].opacity : 1;
  for (var q = 1; q < runs.length; q++) if ((typeof runs[q].opacity === "number" ? runs[q].opacity : 1) !== runOp) warnOnce("runop", "Per-character text opacity isn't supported in After Effects; used the first run's.");
  registerLayer(layer);
  var tctx = { comp: comp, opacity: ctx.opacity * runOp, matte: ctx.matte, matteType: ctx.matteType, top: ctx.top };
  if (gradientFills(n)) {
    var gl = buildTextFill(layer, n, tctx, frame, onPath, area, rot);
    if (gl) return [layer];
  }
  finishLayer(layer, n, tctx);
  return [layer];
}

// Content, run styles, alignment, direction and kerning of a text node into a TextDocument. Returns whether the
// runs differ (styled per character range).
function fillTextDocument(td, n, text, runs) {
  try {
    td.resetCharStyle();
    td.resetParagraphStyle();
  } catch (e) {}
  td.text = text;
  applyRunStyle(td, runs[0]);
  try {
    td.justification = justValue(n.align);
  } catch (e2) {}
  if (n.direction === "rtl") {
    try {
      td.direction = ParagraphDirection.DIRECTION_RIGHT_TO_LEFT;
    } catch (e5) {
      warnOnce("rtl", "Right-to-left paragraphs need After Effects 24.3 or later; used left-to-right.");
    }
  }
  var mixed = false;
  for (var i = 1; i < runs.length; i++) if (!sameStyle(runs[i], runs[0])) mixed = true;
  if (mixed) {
    if (typeof td.characterRange === "function") {
      for (var r = 0; r < runs.length; r++) {
        var from = aeClamp(runs[r].from || 0, 0, text.length),
          to = aeClamp(runs[r].to, 0, text.length);
        if (to <= from) continue;
        try {
          applyRunStyle(td.characterRange(from, to), runs[r], true);
        } catch (e3) {}
      }
    } else warnOnce("ranges", "This After Effects version can't style text per character (needs 24.3+); used the first run's style.");
  }
  setKerns(td, mixed ? runs : [{ from: 0, to: text.length, kern: runs[0].kern, kerning: runs[0].kerning }], text, mixed);
  return mixed;
}

// Auto kerning (`kerning`) and manual kerning (`kern`, 1/1000 em after each character). Measured on Ae 27:
// both live between characters, and characterRange(i, j) sets every insertion point from i to j, so it
// also changes the character before i. Auto kerning therefore goes on the runs last to first (each run
// overwrites the spill-over of the run after it); manual kerning goes on the empty range at the insertion
// point after each character (an empty range takes `kerning` but not `autoKernType`). Kerned characters
// lose auto kerning, as in Photoshop.
function setKerns(td, runs, text, mixed) {
  var any = false;
  for (var i = 0; i < runs.length; i++) if (runs[i].kern || (mixed && runs[i].kerning !== runs[0].kerning)) any = true;
  if (!any) return;
  if (typeof td.characterRange !== "function") {
    warnOnce("kern", "Per-character kerning needs After Effects 24.3 or later; skipped.");
    return;
  }
  var r, from, to;
  if (mixed) {
    for (r = runs.length - 1; r >= 0; r--) {
      from = aeClamp(runs[r].from || 0, 0, text.length);
      to = aeClamp(runs[r].to, 0, text.length);
      if (to <= from) continue;
      try {
        td.characterRange(from, to).autoKernType = autoKernValue(runs[r].kerning);
      } catch (e) {}
    }
  }
  for (r = 0; r < runs.length; r++) {
    if (!runs[r].kern) continue;
    from = aeClamp(runs[r].from || 0, 0, text.length);
    to = aeClamp(runs[r].to, 0, text.length);
    for (var k = from; k < to; k++) {
      try {
        td.characterRange(k + 1, k + 1).kerning = runs[r].kern;
      } catch (e2) {}
    }
  }
}

function gradientFills(n) {
  var f = n.fills || [];
  for (var i = 0; i < f.length; i++) if (f[i] && f[i].type === "gradient" && f[i].stops && f[i].stops.length) return true;
  return false;
}

// Text `fills` with a gradient: After Effects text can't take one, so a rectangle the
// size of the text carries the fills and uses the text as its alpha matte. The rectangle is parented to the
// text, so it moves with it, and carries the node's opacity, blend mode and effects; the text keeps the
// group's clip. Returns the rectangle layer.
function buildTextFill(text, n, ctx, frame, onPath, area, rot) {
  var r;
  try {
    r = text.sourceRectAtTime(0, false);
  } catch (e) {
    return null;
  }
  if (!(r.width > 0 && r.height > 0)) return null;
  var pad = 2;
  var runs = n.runs || [];
  for (var i = 0; i < runs.length; i++) if (runs[i].stroke && runs[i].stroke.width > 0) pad = Math.max(pad, runs[i].stroke.width + 2);
  var tr = text.property("ADBE Transform Group");
  var pos = tr.property("ADBE Position").value;
  var M = aeMatCompose(tr.property("ADBE Anchor Point").value, [pos[0], pos[1]], [100, 100], tr.property("ADBE Rotate Z").value, 0, 0);
  var lx = r.left - pad,
    ly = r.top - pad,
    lw = r.width + 2 * pad,
    lh = r.height + 2 * pad;
  var pts = [];
  var cs = [[lx, ly], [lx + lw, ly], [lx + lw, ly + lh], [lx, ly + lh]];
  for (var k = 0; k < 4; k++) {
    var p = aeMatApply(M, cs[k][0], cs[k][1]);
    pts.push([p[0], p[1], p[0], p[1], p[0], p[1]]);
  }
  var c = aeMatApply(M, lx + lw / 2, ly + lh / 2);
  var trot = tr.property("ADBE Rotate Z").value;
  var fills = [];
  for (var f = 0; f < n.fills.length; f++) if (n.fills[f]) fills.push(n.fills[f]);
  var rectNode = {
    kind: "shape",
    name: text.name + " fill",
    subpaths: [{ closed: true, op: "add", points: pts }],
    hint: { type: "rect", x: c[0] - lw / 2, y: c[1] - lh / 2, width: lw, height: lh, radius: [0, 0, 0, 0], rotation: trot },
    fills: fills,
    strokes: [],
  };
  var made = buildShapeLayer(rectNode, { comp: ctx.comp, opacity: 1, matte: null, top: false });
  if (!made || !made.length) return null;
  var rect = made[0];
  if (ctx.matte) setMatte(text, ctx.matte, ctx.matteType);
  if (n.effects && n.effects.length) warnOnce("gradtextfx", "Effects on gradient-filled text apply to the gradient before the text matte in After Effects; they may look different.");
  finishLayer(rect, n, { comp: ctx.comp, opacity: ctx.opacity, matte: text, matteType: TrackMatteType.ALPHA });
  try {
    rect.parent = text;
  } catch (e2) {}
  return rect;
}

// Text on a path: the path becomes a mask (mode None) that Path Options uses; the layer sits at the comp
// origin so the mask is in comp coordinates. Measured on Ae 27: left text starts at First Margin, right
// text ends at path length + Last Margin, centred text is centred at length / 2 + First + Last Margin.
function textOnPath(layer, frame, align) {
  var sp = frame.path;
  var mask = layer.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");
  mask.name = "Text path";
  mask.maskMode = MaskMode.NONE;
  mask.property("ADBE Mask Shape").setValue(makeShape(sp, aeMatIdentity()));
  var L = creativelinkPathLength(sp);
  var s = typeof frame.start === "number" ? frame.start : 0,
    e = typeof frame.end === "number" ? frame.end : L;
  var po = layer.property("ADBE Text Properties").property("ADBE Text Path Options");
  po.property("ADBE Text Path").setValue(mask.propertyIndex);
  var first = s,
    last = e - L;
  if (align === "center" || align === "justifyCenter") {
    first = 0;
    last = (s + e - L) / 2;
  }
  po.property("ADBE Text First Margin").setValue(first);
  po.property("ADBE Text Last Margin").setValue(last);
}

// ---- footage ------------------------------------------------------------------------------------

// Transfer folders are temporary, so footage is copied somewhere that outlives the transfer: args.assets, a folder
// relative to the saved project (default "./CreativeLink Assets") or an absolute one.
// An unsaved project has no folder to be relative to: ~/Documents/CreativeLink Assets instead.
function assetFolder() {
  if (B.assetDir) return B.assetDir;
  var a = String(B.args.assets || "./CreativeLink Assets").replace(/^\s+|\s+$/g, "");
  var base;
  if (/^~(\/|$)/.test(a)) base = Folder("~").fsName + a.substr(1);
  else if (/^\//.test(a) || /^[A-Za-z]:[\\\/]/.test(a)) base = a;
  else {
    var rel = a.replace(/^\.[\/\\]/, "");
    if (!rel || rel === "." || !app.project.file) rel = "CreativeLink Assets";
    base = (app.project.file ? app.project.file.parent.fsName : Folder.myDocuments.fsName) + "/" + rel;
  }
  var f = new Folder(base);
  if (!f.exists && !f.create()) {
    warnOnce("assets", 'Couldn\'t create the footage folder "' + base + '"; used ~/Documents/CreativeLink Assets.');
    f = new Folder(Folder.myDocuments.fsName + "/CreativeLink Assets");
    if (!f.exists) f.create();
  }
  B.assetDir = f;
  return f;
}

function stamp() {
  var d = new Date();
  function z(v) {
    return (v < 10 ? "0" : "") + v;
  }
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + "-" + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
}

function persistFile(src, dir, name) {
  var dst = new File(dir.fsName + "/" + name);
  if (!src.copy(dst)) throw new Error("Cannot copy " + src.fsName);
  return dst;
}

// Files in a temp folder (the transfer's work dir) vanish after the transfer.
function isTransient(file) {
  var p = file.fsName;
  var roots = [Folder.temp.fsName, "/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];
  if (B.tmpDir) roots.push(new Folder(B.tmpDir).fsName);
  for (var i = 0; i < roots.length; i++) if (roots[i] && p.indexOf(roots[i]) === 0) return true;
  return false;
}

// The footage item a re-transfer of `key` should update: the one whose comment notes that key.
function keyedItem(key) {
  for (var i = 1; i <= app.project.numItems; i++) {
    var it = app.project.item(i);
    if (!(it instanceof FootageItem)) continue;
    if (aeNote(it, "key") === key) return it;
  }
  return null;
}

// Copy a transfer's temp file somewhere that outlives the transfer.
function persistent(src) {
  if (!isTransient(src)) return src;
  var dir = new Folder(assetFolder().fsName + "/" + stamp());
  if (!dir.exists) dir.create();
  return persistFile(src, dir, src.name);
}

// Footage for an image. With a `key`, the footage item noted with that key is reloaded from the new file
// (item.replace, so every layer using it updates) instead of importing a duplicate.
function importFootage(path, key) {
  var cacheKey = key ? "key:" + key : path;
  if (B.footage[cacheKey]) return B.footage[cacheKey];
  var src = new File(path);
  if (!src.exists) return null;
  var file = persistent(src);
  var item = key ? keyedItem(key) : null;
  if (item) {
    try {
      item.replace(file);
    } catch (e) {
      creativelinkWarn('Couldn\'t reload "' + item.name + '" from the new file (' + errorText(e) + "); imported it again.");
      item = null;
    }
  }
  if (!item) {
    item = app.project.importFile(new ImportOptions(file));
    try {
      item.parentFolder = aeFolder("CreativeLink");
    } catch (e2) {}
    if (key) aeSetNote(item, "key", key);
  }
  B.footage[cacheKey] = item;
  return item;
}

function placeFootage(layer, item, n) {
  var w = n.width > 0 ? n.width : item.width,
    h = n.height > 0 ? n.height : item.height;
  setLayerTransform(layer, [item.width / 2, item.height / 2], [(n.x || 0) + w / 2, (n.y || 0) + h / 2], [(w / item.width) * 100, (h / item.height) * 100], n.rotation || 0);
}

function buildImage(n, ctx) {
  // `source`: the original linked file (psd, ai, pdf, png…) instead of the rendered PNG, scaled to the box
  var path = n.file,
    fromSource = false;
  if (n.source && n.source.file) {
    if (new File(n.source.file).exists) {
      path = n.source.file;
      fromSource = true;
    } else warnOnce("source:" + n.source.file, 'The linked file "' + n.source.file + '" wasn\'t found; used the rendered image.');
  }
  if (!path) {
    creativelinkWarn('Image "' + n.name + '" has no file (inline data must be written out by the hub first); skipped.');
    return null;
  }
  var item = importFootage(path, n.key);
  if (!item) {
    creativelinkWarn('Image file for "' + n.name + '" not found: ' + path);
    return null;
  }
  var layer = ctx.comp.layers.add(item);
  layer.name = n.name || item.name;
  var crop = null;
  if (n.fit && !fromSource) crop = placeFitted(layer, item, n, ctx.comp);
  else placeFootage(layer, item, n);
  if (fromSource && /^(ai|pdf|eps|svg)$/i.test(n.source.type || String(path).replace(/^.*\./, ""))) {
    try {
      layer.collapseTransformation = true; // vector footage stays sharp at any scale
    } catch (e) {}
  }
  if (n.filters) applyImageFilters(layer, n.filters);
  registerLayer(layer);
  var fctx = ctx;
  if (crop) {
    // a layer has one track matte: the crop matte carries the group's clip
    if (ctx.matte) setMatte(crop, ctx.matte, ctx.matteType);
    fctx = { comp: ctx.comp, opacity: ctx.opacity, matte: crop, matteType: TrackMatteType.ALPHA, top: ctx.top };
  }
  finishLayer(layer, n, fctx);
  return [layer];
}

// Image `fit` (SCHEMA.md): the original image scaled and placed by mode, with true cover/contain maths
// clipped to the frame by a layer mask when it leaves it. Returns null (kept for callers that took a
// crop matte layer).
function placeFitted(layer, item, n, comp) {
  var fit = n.fit;
  var iw = item.width,
    ih = item.height;
  var x = n.x || 0,
    y = n.y || 0,
    w = n.width > 0 ? n.width : iw,
    h = n.height > 0 ? n.height : ih;
  var mode = fit.mode || "fill";
  var M, s;
  if (mode === "fit" || mode === "fill") {
    s = mode === "fill" ? Math.max(w / iw, h / ih) : Math.min(w / iw, h / ih);
    M = [s, 0, 0, s, x + (w - iw * s) / 2, y + (h - ih * s) / 2];
  } else if (mode === "stretch") {
    M = [w / iw, 0, 0, h / ih, x, y];
  } else if (mode === "tile") {
    s = fit.scale > 0 ? fit.scale : 1;
    M = [s, 0, 0, s, x, y];
  } else if (mode === "crop") {
    // Figma imageTransform: frame unit square -> image unit square. Image pixels -> comp is the inverse.
    var T = fit.transform || [[1, 0, 0], [0, 1, 0]];
    var A = [T[0][0], T[1][0], T[0][1], T[1][1], T[0][2], T[1][2]];
    var Ai = aeMatInvert(A);
    if (!Ai) {
      warnOnce("cropmat", 'Image "' + n.name + '" has an unusable crop transform; filled the frame instead.');
      s = Math.max(w / iw, h / ih);
      M = [s, 0, 0, s, x + (w - iw * s) / 2, y + (h - ih * s) / 2];
    } else M = aeMatMul([w, 0, 0, h, x, y], aeMatMul(Ai, aeMatScale(1 / iw, 1 / ih)));
  } else {
    warnOnce("fitmode:" + mode, 'Unknown image fit "' + mode + '"; filled the frame.');
    s = Math.max(w / iw, h / ih);
    M = [s, 0, 0, s, x + (w - iw * s) / 2, y + (h - ih * s) / 2];
  }
  // does the image leave the frame?
  var outside = mode === "tile";
  var cs = [[0, 0], [iw, 0], [iw, ih], [0, ih]];
  for (var i = 0; i < 4; i++) {
    var p = aeMatApply(M, cs[i][0], cs[i][1]);
    if (p[0] < x - 0.5 || p[0] > x + w + 0.5 || p[1] < y - 0.5 || p[1] > y + h + 0.5) outside = true;
  }
  var cx = x + w / 2,
    cy = y + h / 2;
  var rot = n.rotation || 0;
  var Rc = aeMatMul(aeMatTranslate(cx, cy), aeMatMul(aeMatRotate(rot), aeMatTranslate(-cx, -cy)));
  var Mt = aeMatMul(Rc, M);
  var info = aeMatInfo(Mt);
  var shear = info.sx ? (Mt[0] * Mt[2] + Mt[1] * Mt[3]) / (info.sx * info.sx) : 0;
  if (Math.abs(shear) > 1e-4) warnOnce("cropskew", 'Image "' + n.name + '" is skewed in its frame; After Effects layers can\'t skew, so it was placed without the skew.');
  var centre = aeMatApply(Mt, iw / 2, ih / 2);
  setLayerTransform(layer, [iw / 2, ih / 2], centre, [info.sx * 100, info.sy * 100], info.rotation);
  if (mode === "tile") {
    // Motion Tile grows the layer around its centre: enough to cover the frame from the image's corner
    var lw = iw * s,
      lh = ih * s;
    var mt = layer.property("ADBE Effect Parade").addProperty("ADBE Tile");
    mt.property("ADBE Tile-0004").setValue((2 * Math.max(lw / 2, w - lw / 2) / lw) * 100 + 1);
    mt.property("ADBE Tile-0005").setValue((2 * Math.max(lh / 2, h - lh / 2) / lh) * 100 + 1);
  }
  if (!outside) return null;
  var box = [];
  var corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  for (var k = 0; k < 4; k++) {
    var q = aeMatApply(Rc, corners[k][0], corners[k][1]);
    box.push([q[0], q[1], q[0], q[1], q[0], q[1]]);
  }
  // The frame becomes a mask on the image layer itself, not a crop matte layer: a track matte layer's own
  // track matte is ignored by After Effects, so a crop matte would drop the clip of a masked group.
  var placed = aeMatMul(aeMatTranslate(centre[0], centre[1]), aeMatMul(aeMatRotate(info.rotation), aeMatMul(aeMatScale(info.sx, info.sy), aeMatTranslate(-iw / 2, -ih / 2))));
  var toLayer = aeMatInvert(placed);
  if (!toLayer) return null;
  var mask = layer.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");
  mask.name = "Frame";
  mask.maskMode = MaskMode.ADD;
  mask.property("ADBE Mask Shape").setValue(makeShape({ closed: true, points: box }, toLayer));
  return null;
}

// Figma image adjustments (-1…1). Saturation, contrast and exposure map directly;
// temperature, tint, highlights and shadows through Lumetri Color's Basic Correction (x 100, approximate).
function applyImageFilters(layer, f) {
  function v(k) {
    return typeof f[k] === "number" && isFinite(f[k]) ? aeClamp(f[k], -1, 1) : 0;
  }
  try {
    if (v("saturation")) layer.property("ADBE Effect Parade").addProperty("ADBE Color Balance (HLS)").property("ADBE Color Balance (HLS)-0003").setValue(v("saturation") * 100);
    if (v("contrast")) layer.property("ADBE Effect Parade").addProperty("ADBE Brightness & Contrast 2").property("ADBE Brightness & Contrast 2-0002").setValue(v("contrast") * 100);
    if (v("exposure")) {
      var ex = layer.property("ADBE Effect Parade").addProperty("ADBE Exposure2");
      ex.property("ADBE Exposure2-0003").setValue(v("exposure") * 2.5);
      ex.property("ADBE Exposure2-0022").setValue(1);
    }
    if (v("temperature") || v("tint") || v("highlights") || v("shadows")) {
      var lu = layer.property("ADBE Effect Parade").addProperty("ADBE Lumetri");
      if (v("temperature")) lu.property("ADBE Lumetri-0007").setValue(v("temperature") * 100);
      if (v("tint")) lu.property("ADBE Lumetri-0008").setValue(v("tint") * 100);
      if (v("highlights")) lu.property("ADBE Lumetri-0013").setValue(v("highlights") * 100);
      if (v("shadows")) lu.property("ADBE Lumetri-0014").setValue(v("shadows") * 100);
    }
  } catch (e) {
    creativelinkWarn('Image adjustments on "' + layer.name + '" failed: ' + errorText(e));
  }
}

function compUses(comp, item) {
  for (var i = 1; i <= comp.numLayers; i++) {
    try {
      if (comp.layer(i).source === item) return true;
    } catch (e) {}
  }
  return false;
}

// Sequences: with a `key`, the sequence item noted with that key is reloaded from the new
// frames, and no second layer is added when the comp already shows it. `startTime` places the layer.
function buildSequence(n, ctx) {
  var files = n.files || [];
  if (!files.length) return null;
  var first = new File(files[0]);
  if (!first.exists) {
    creativelinkWarn('Sequence "' + n.name + '": first frame not found: ' + files[0]);
    return null;
  }
  var target = first;
  if (isTransient(first)) {
    var dir = new Folder(assetFolder().fsName + "/" + stamp() + "-" + (n.name || "sequence").replace(/[^\w\- ]+/g, "_"));
    if (!dir.exists) dir.create();
    for (var i = 0; i < files.length; i++) {
      var f = persistFile(new File(files[i]), dir, new File(files[i]).name);
      if (i === 0) target = f;
    }
  }
  var item = n.key ? keyedItem(n.key) : null;
  var reused = false;
  if (item) {
    try {
      item.replaceWithSequence(target, true);
      reused = true;
    } catch (e0) {
      creativelinkWarn('Couldn\'t reload the sequence "' + item.name + '" (' + errorText(e0) + "); imported it again.");
      item = null;
    }
  }
  if (!item) {
    var io = new ImportOptions(target);
    io.sequence = true;
    try {
      io.forceAlphabetical = true;
    } catch (e) {}
    item = app.project.importFile(io);
    try {
      item.parentFolder = aeFolder("CreativeLink");
    } catch (e2) {}
    if (n.key) aeSetNote(item, "key", n.key);
  }
  if (n.frameRate > 0) {
    try {
      item.mainSource.conformFrameRate = n.frameRate;
    } catch (e3) {}
  }
  item.name = n.name || item.name;
  if (reused && compUses(ctx.comp, item)) return null; // the existing layer already shows the new frames
  var layer = ctx.comp.layers.add(item);
  layer.name = n.name || item.name;
  placeFootage(layer, item, n);
  if (typeof n.startTime === "number" && n.startTime) {
    try {
      layer.startTime = n.startTime;
    } catch (e4) {}
  }
  registerLayer(layer);
  finishLayer(layer, n, ctx);
  return [layer];
}

// ---- adjustment layers -----------------------------------------------------------------------------

// A comp-sized white rectangle shape layer switched to an adjustment layer (no project item, unlike a solid)
// with the effect for the adjustment (jsx/lib/ae.jsx aeAddAdjustment) and the vector mask as layer masks.
// The layer sits at the comp origin, so its space is comp space.
function buildAdjustment(n, ctx) {
  var adj = n.adjustment;
  if (!adj || !AE_ADJUSTMENTS[adj.type]) {
    creativelinkWarn('Adjustment "' + (n.name || "") + '" of type "' + (adj ? adj.type : "") + '" has no After Effects equivalent; skipped.');
    return null;
  }
  var comp = ctx.comp;
  var layer = comp.layers.addShape();
  layer.name = n.name || "Adjustment";
  setLayerTransform(layer, [0, 0], [0, 0]);
  var g = layer.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
  g.name = "Adjustment area";
  removeMaterials(g);
  var r = g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect");
  r.property("ADBE Vector Rect Size").setValue([comp.width, comp.height]);
  r.property("ADBE Vector Rect Position").setValue([comp.width / 2, comp.height / 2]);
  var f = g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");
  f.property("ADBE Vector Fill Color").setValue([1, 1, 1, 1]);
  layer.adjustmentLayer = true;
  aeAddAdjustment(layer, adj);
  if (n.mask && n.mask.length) addLayerMasks(layer, n.mask);
  registerLayer(layer);
  finishLayer(layer, n, ctx);
  return [layer];
}

var MASK_MODE_OF = { add: "ADD", subtract: "SUBTRACT", intersect: "INTERSECT", xor: "DIFFERENCE" };

// Subpaths (comp coordinates) as layer masks of a layer whose space is comp space.
function addLayerMasks(layer, subpaths) {
  for (var i = 0; i < subpaths.length; i++) {
    var sp = subpaths[i];
    if (!sp || !sp.points || sp.points.length < 2) continue;
    var m = layer.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");
    m.name = "Mask " + (i + 1);
    var mode = i === 0 ? "ADD" : MASK_MODE_OF[sp.op || "add"] || "ADD";
    m.maskMode = MaskMode[mode];
    var sh = makeShape(sp, aeMatIdentity());
    sh.closed = true;
    m.property("ADBE Mask Shape").setValue(sh);
  }
}

// ---- precomps ------------------------------------------------------------------------------------

// A comp node becomes a precomp of its size. A Figma component (SCHEMA comp `component`) becomes one precomp
// per main component, found again by the main id noted in its comment (also on later transfers); its text layers
// carry their node id in their comment and their Source Text goes into the comp's Essential Graphics, named
// after the layer. An instance's `overrides` are then set on its layer's Essential Properties.
function buildPrecomp(n, ctx) {
  var parent = ctx.comp;
  var main = n.component && n.component.main ? String(n.component.main) : null;
  var comp = main ? componentComp(main) : null;
  var reused = !!comp;
  if (!comp) {
    var w = Math.round(aeClamp(n.width || parent.width, 4, 30000)),
      h = Math.round(aeClamp(n.height || parent.height, 4, 30000));
    comp = app.project.items.addComp(uniqueCompName(n.name || (n.component && n.component.name) || "Precomp"), w, h, 1, parent.duration, parent.frameRate);
    try {
      comp.parentFolder = aeFolder("CreativeLink");
    } catch (e) {}
    var bg = n.background;
    if (bg) {
      var bgNode = {
        kind: "shape",
        name: (n.name || "Precomp") + " background",
        subpaths: [{ closed: true, op: "add", points: [[0, 0, 0, 0, 0, 0], [w, 0, w, 0, w, 0], [w, h, w, h, w, h], [0, h, 0, h, 0, h]] }],
        hint: { type: "rect", x: 0, y: 0, width: w, height: h, radius: [0, 0, 0, 0], rotation: 0 },
        fills: [bg],
        strokes: [],
      };
      buildShapeLayer(bgNode, { comp: comp, opacity: 1, matte: null, top: false });
    }
    if (main) B.inComponent = (B.inComponent || 0) + 1;
    try {
      buildList(n.children || [], { comp: comp, opacity: 1, matte: null, top: true, name: n.name });
    } finally {
      if (main) B.inComponent--;
    }
    if (main) {
      aeSetNote(comp, "component", { main: main, name: (n.component && n.component.name) || n.name || comp.name });
      exposeText(comp);
    }
  }
  var layer = parent.layers.add(comp);
  layer.name = n.name || comp.name;
  var nw = n.width > 0 ? n.width : comp.width,
    nh = n.height > 0 ? n.height : comp.height;
  if (!reused) {
    nw = comp.width;
    nh = comp.height;
  }
  // a reused component shown at another size is scaled to it
  var sc = null;
  if (reused && (Math.abs(nw - comp.width) > 0.5 || Math.abs(nh - comp.height) > 0.5)) sc = [(nw / comp.width) * 100, (nh / comp.height) * 100];
  setLayerTransform(layer, [comp.width / 2, comp.height / 2], [(n.x || 0) + nw / 2, (n.y || 0) + nh / 2], sc);
  if (B.args.collapse) {
    try {
      layer.collapseTransformation = true;
    } catch (e2) {}
  }
  if (n.overrides && n.overrides.length) applyOverrides(layer, n.overrides);
  registerLayer(layer);
  finishLayer(layer, n, ctx);
  return [layer];
}

// The precomp built for main component `main` earlier (this transfer or a previous one).
function componentComp(main) {
  for (var i = 1; i <= app.project.numItems; i++) {
    var it = app.project.item(i);
    if (!(it instanceof CompItem)) continue;
    var note = aeNote(it, "component");
    if ((note && String(note.main) === main) || String(it.comment || "") === main) return it;
  }
  return null;
}

// Every text layer of the component that knows its node id: Source Text into the comp's Essential Graphics.
function exposeText(comp) {
  for (var i = comp.numLayers; i >= 1; i--) {
    var L = comp.layer(i);
    if (!(L instanceof TextLayer) || aeNote(L, "id") === null) continue;
    try {
      var st = L.property("ADBE Text Properties").property("ADBE Text Document");
      if (st.canAddToMotionGraphicsTemplate && !st.canAddToMotionGraphicsTemplate(comp)) continue;
      st.addToMotionGraphicsTemplateAs(comp, L.name);
    } catch (e) {
      warnOnce("egp", "Couldn't add component text to Essential Graphics (needs After Effects 2019 or later): " + errorText(e));
    }
  }
}

function applyOverrides(layer, overrides) {
  var byId = {};
  for (var i = 0; i < overrides.length; i++) if (overrides[i] && overrides[i].id !== undefined) byId[String(overrides[i].id)] = overrides[i];
  var ov = null;
  try {
    ov = layer.property("ADBE Layer Overrides");
  } catch (e) {}
  if (!ov || !ov.numProperties) {
    warnOnce("overrides", 'The component "' + layer.name + '" has no Essential Properties; its text overrides were skipped.');
    return;
  }
  var done = 0;
  for (var k = 1; k <= ov.numProperties; k++) {
    var p = ov.property(k);
    var src = null;
    try {
      src = p.essentialPropertySource;
    } catch (e1) {}
    if (!src) continue;
    var srcLayer = src.propertyGroup(src.propertyDepth);
    var id = aeNote(srcLayer, "id");
    if (id === null) id = String(srcLayer.comment || "");
    var o = byId[String(id)];
    if (!o || typeof o.text !== "string") continue;
    try {
      var td = p.value;
      td.text = o.text;
      p.setValue(td);
      done++;
    } catch (e2) {
      try {
        p.setValue(o.text);
        done++;
      } catch (e3) {
        creativelinkWarn('Override of "' + p.name + '" on "' + layer.name + '" failed: ' + errorText(e3));
      }
    }
  }
  return done;
}

// ---- effects ---------------------------------------------------------------------------------------

// Schema effect type -> layer style (AE_STYLES in jsx/lib/ae.jsx).
var STYLE_OF = { outerGlow: "outerGlow", innerGlow: "innerGlow", bevel: "bevelEmboss", stroke: "frameFX", satin: "chromeFX", colorOverlay: "solidFill", gradientOverlay: "gradientFill" };

// Layer styles (and Fill opacity, which lives in a style's Blending Options) are applied after the build:
// the menu commands need the layer's comp in the viewer, which the stand-in comp holds meanwhile.
var PENDING_STYLES = [];

// A drop shadow stays the Drop Shadow effect (as before) unless it needs what only the style has.
function shadowNeedsStyle(e) {
  return !!(e.spread > 0 || e.noise > 0 || (e.blendMode && e.blendMode !== "normal" && e.blendMode !== "multiply"));
}

function applyEffects(layer, n, ctx) {
  var effects = n.effects || [];
  var styles = [];
  var have = {};
  var inner = 0;
  function style(kind, e) {
    if (have[kind]) {
      warnOnce("style2:" + kind, "After Effects allows one " + AE_STYLES[kind].menu + " style per layer; extra ones were skipped.");
      return;
    }
    have[kind] = true;
    styles.push({ kind: kind, e: e });
  }
  // a background blur duplicates the layer, so it goes first (before effects are added to the layer)
  for (var b = 0; b < effects.length; b++) {
    if (effects[b] && effects[b].type === "backgroundBlur") {
      try {
        addBackgroundBlur(layer, effects[b], ctx);
      } catch (eb) {
        creativelinkWarn('Background blur on "' + layer.name + '" failed: ' + errorText(eb));
      }
      break;
    }
  }
  var parade = layer.property("ADBE Effect Parade");
  for (var i = 0; i < effects.length; i++) {
    var e = effects[i];
    if (!e) continue;
    try {
      if (e.type === "dropShadow") {
        if (shadowNeedsStyle(e)) {
          style("dropShadow", e);
          continue;
        }
        var fx = parade.addProperty("ADBE Drop Shadow");
        var x = e.x || 0,
          y = e.y || 0;
        fx.property("ADBE Drop Shadow-0001").setValue(aeColor(e.rgb || [0, 0, 0]));
        fx.property("ADBE Drop Shadow-0002").setValue(aeClamp(typeof e.opacity === "number" ? e.opacity : 0.5, 0, 1) * 255);
        var dir = (Math.atan2(x, -y) * 180) / Math.PI;
        if (dir < 0) dir += 360;
        fx.property("ADBE Drop Shadow-0003").setValue(dir);
        fx.property("ADBE Drop Shadow-0004").setValue(Math.sqrt(x * x + y * y));
        fx.property("ADBE Drop Shadow-0005").setValue(Math.max(0, (e.blur || 0) * 2));
        parade = layer.property("ADBE Effect Parade");
      } else if (e.type === "layerBlur") {
        var gb = parade.addProperty("ADBE Gaussian Blur 2");
        gb.property("ADBE Gaussian Blur 2-0001").setValue(Math.max(0, (e.radius || 0) * 1.5));
        gb.property("ADBE Gaussian Blur 2-0003").setValue(0);
        parade = layer.property("ADBE Effect Parade");
      } else if (e.type === "innerShadow") {
        inner++;
        if (inner === 1) style("innerShadow", e);
        else if (inner === 2) {
          // Ae has one Inner Shadow per layer: the second becomes an Inner Glow
          warnOnce("inner2", "After Effects allows one inner shadow per layer; a second one became an Inner Glow (without its offset).");
          style("innerGlow", { type: "innerGlow", rgb: e.rgb, opacity: e.opacity, blendMode: e.blendMode || "multiply", size: e.blur || 0, choke: e.blur ? ((e.spread || 0) / e.blur) * 100 : 0, noise: e.noise || 0, source: "edge", technique: "softer" });
        } else warnOnce("inner3", "After Effects allows one inner shadow (and one inner glow) per layer; further inner shadows were skipped.");
      } else if (e.type === "backgroundBlur") {
        // done above
      } else if (STYLE_OF[e.type]) style(STYLE_OF[e.type], e);
      else creativelinkWarn('Effect "' + e.type + '" skipped.');
    } catch (err) {
      creativelinkWarn('Effect "' + e.type + '" on "' + layer.name + '" failed: ' + errorText(err));
    }
  }
  var fo = typeof n.fillOpacity === "number" && n.fillOpacity < 1 ? aeClamp(n.fillOpacity, 0, 1) : null;
  if (styles.length || fo !== null) PENDING_STYLES.push({ layer: layer, styles: styles, fillOpacity: fo });
}

// Figma background blur: an adjustment layer shaped like the layer (a duplicate of it), directly below it and
// parented to it, with a Gaussian Blur of radius x 1.5.
function addBackgroundBlur(layer, e, ctx) {
  var dup = layer.duplicate();
  dup.name = layer.name + " background blur";
  dup.moveAfter(layer);
  var fx = dup.property("ADBE Effect Parade");
  for (var k = fx.numProperties; k >= 1; k--) fx.property(k).remove();
  dup.adjustmentLayer = true;
  try {
    dup.blendingMode = BlendingMode.NORMAL;
  } catch (e0) {}
  aeSet(dup.property("ADBE Transform Group"), "ADBE Opacity", 100);
  var gb = dup.property("ADBE Effect Parade").addProperty("ADBE Gaussian Blur 2");
  gb.property("ADBE Gaussian Blur 2-0001").setValue(Math.max(0, (e.radius || 0) * 1.5));
  gb.property("ADBE Gaussian Blur 2-0003").setValue(0);
  if (ctx.matte) setMatte(dup, ctx.matte, ctx.matteType);
  try {
    dup.parent = layer;
  } catch (e1) {}
  registerLayer(dup, false);
}

function selectOnly(comp, layers) {
  aeDeselectAll(comp);
  for (var i = 0; i < layers.length; i++) layers[i].selected = true;
}

function applyPendingStyles() {
  var jobs = PENDING_STYLES;
  PENDING_STYLES = [];
  if (!jobs.length) return;
  var comps = [],
    byComp = {};
  for (var i = 0; i < jobs.length; i++) {
    var c = jobs[i].layer.containingComp;
    if (!byComp[c.id]) {
      byComp[c.id] = { comp: c, jobs: [] };
      comps.push(c.id);
    }
    byComp[c.id].jobs.push(jobs[i]);
  }
  for (var k = 0; k < comps.length; k++) {
    var group = byComp[comps[k]];
    var comp = group.comp;
    try {
      var v = comp.openInViewer();
      if (v) v.setActive();
    } catch (e) {}
    // one menu command per style kind, on every layer that needs it. A layer that only has a Fill opacity
    // gets a Color Overlay that is switched off again (Blending Options only exist once a style does).
    var kinds = {},
      order = [];
    for (var j = 0; j < group.jobs.length; j++) {
      var jb = group.jobs[j];
      var list = jb.styles.length ? jb.styles : [{ kind: "solidFill", e: null }];
      for (var s = 0; s < list.length; s++) {
        if (!kinds[list[s].kind]) {
          kinds[list[s].kind] = [];
          order.push(list[s].kind);
        }
        kinds[list[s].kind].push(jb.layer);
      }
    }
    for (var o = 0; o < order.length; o++) {
      try {
        selectOnly(comp, kinds[order[o]]);
        app.executeCommand(aeStyleCommand(order[o]));
      } catch (e2) {
        creativelinkWarn("Couldn't add " + AE_STYLES[order[o]].menu + " layer styles: " + errorText(e2));
      }
    }
    aeDeselectAll(comp);
    for (var q = 0; q < group.jobs.length; q++) {
      var job = group.jobs[q];
      var notes = {};
      for (var r = 0; r < job.styles.length; r++) {
        try {
          setStyle(job.layer, job.styles[r].kind, job.styles[r].e, notes);
        } catch (e3) {
          creativelinkWarn(AE_STYLES[job.styles[r].kind].menu + ' on "' + job.layer.name + '" failed: ' + errorText(e3));
        }
      }
      var ls = job.layer.property("ADBE Layer Styles");
      if (!job.styles.length) {
        try {
          ls.property("solidFill/enabled").enabled = false;
        } catch (e4) {}
      }
      if (job.fillOpacity !== null) {
        try {
          ls.property("ADBE Blend Options Group").property("ADBE Adv Blend Group").property("ADBE Layer Fill Opacity2").setValue(job.fillOpacity * 100);
        } catch (e5) {
          warnOnce("fillop", "Couldn't set Fill opacity in After Effects; skipped.");
        }
      }
      var any = false;
      for (var key in notes) if (notes.hasOwnProperty(key)) any = true;
      if (any) aeSetNote(job.layer, "styles", notes);
    }
  }
  var back = B.comp;
  try {
    if (back) back.openInViewer();
  } catch (e6) {}
}

function pct(v, d) {
  return aeClamp(typeof v === "number" ? v : d, 0, 100);
}

function opa(v, d) {
  return aeClamp(typeof v === "number" ? v : d, 0, 1) * 100;
}

function gradientStops(paint) {
  return paint && paint.type === "gradient" && paint.stops && paint.stops.length ? paint.stops : null;
}

// Sets one style's values by match name (measured on Ae 27). Gradients go through the preset writer after
// all styles exist; their stops are also noted in the layer comment so jsx/ae-read.jsx can send them on
// (scripts can't read gradient colours).
function setStyle(layer, kind, e, notes) {
  var ls = layer.property("ADBE Layer Styles");
  var g = ls.property(kind + "/enabled");
  if (!g || !g.enabled) {
    warnOnce("stylefail:" + kind, "Couldn't add a " + AE_STYLES[kind].menu + " layer style; skipped.");
    return;
  }
  function set(name, v) {
    if (!aeTrySet(g, kind + "/" + name, v)) warnOnce("styleprop:" + kind + name, "Couldn't set " + AE_STYLES[kind].menu + " " + name + ".");
  }
  function blend(def) {
    set("mode2", aeStyleBlend(e.blendMode || def));
  }
  var gpath = null,
    stops = null;
  if (kind === "dropShadow" || kind === "innerShadow") {
    var x = e.x || 0,
      y = e.y || 0,
      d = Math.sqrt(x * x + y * y);
    blend("multiply");
    set("color", aeColor(e.rgb || [0, 0, 0]));
    set("opacity", opa(e.opacity, 0.75));
    set("useGlobalAngle", 0);
    set("localLightingAngle", d ? (Math.atan2(y, -x) * 180) / Math.PI : 90);
    set("distance", d);
    set("blur", aeClamp(e.blur || 0, 0, 250));
    var size = Math.max(1, e.blur || 0);
    set("chokeMatte", aeClamp(((e.spread || 0) / size) * 100, 0, 100));
    if (e.noise) set("noise", pct(e.noise, 0));
  } else if (kind === "outerGlow" || kind === "innerGlow") {
    blend("screen");
    set("opacity", opa(e.opacity, 0.75));
    set("noise", pct(e.noise, 0));
    set("color", aeColor(e.rgb || [255, 255, 190]));
    set("glowTechnique", e.technique === "precise" ? 2 : 1);
    set("blur", aeClamp(e.size || 0, 0, 250));
    set("inputRange", aeClamp(typeof e.range === "number" ? e.range : 50, 1, 100));
    set("shadingNoise", pct(e.jitter, 0));
    if (kind === "innerGlow") {
      set("chokeMatte", pct(e.choke, 0));
      set("innerGlowSource", e.source === "center" ? 2 : 1); // measured: 1 = edge, 2 = centre
    } else set("chokeMatte", pct(e.spread, 0));
    stops = gradientStops(e.gradient);
    if (stops) {
      set("AEColorChoice", 2);
      gpath = kind + "/gradient";
    } else set("AEColorChoice", 1);
  } else if (kind === "bevelEmboss") {
    var styles = { outerBevel: 1, innerBevel: 2, emboss: 3, pillowEmboss: 4, strokeEmboss: 5 };
    var techs = { smooth: 1, chiselHard: 2, chiselSoft: 3 };
    set("bevelStyle", styles[e.style] || 2);
    set("bevelTechnique", techs[e.technique] || 1);
    set("strengthRatio", aeClamp(typeof e.depth === "number" ? e.depth : 100, 1, 1000));
    set("bevelDirection", e.direction === "down" ? 2 : 1);
    set("blur", aeClamp(e.size || 0, 0, 250));
    set("softness", aeClamp(e.soften || 0, 0, 16));
    set("useGlobalAngle", 0);
    set("localLightingAngle", typeof e.angle === "number" ? e.angle : 120);
    set("localLightingAltitude", typeof e.altitude === "number" ? e.altitude : 30);
    var hi = e.highlight || {},
      sh = e.shadow || {};
    set("highlightMode", aeStyleBlend(hi.blendMode || "screen"));
    set("highlightColor", aeColor(hi.rgb || [255, 255, 255]));
    set("highlightOpacity", opa(hi.opacity, 0.75));
    set("shadowMode", aeStyleBlend(sh.blendMode || "multiply"));
    set("shadowColor", aeColor(sh.rgb || [0, 0, 0]));
    set("shadowOpacity", opa(sh.opacity, 0.75));
  } else if (kind === "frameFX") {
    var rgb = e.rgb;
    if (e.paint && e.paint.type === "gradient") {
      rgb = solidOf(e.paint);
      warnOnce("strokegrad", "After Effects' Stroke layer style has no gradient; used the first gradient colour.");
    } else if (e.paint && e.paint.rgb) rgb = e.paint.rgb;
    blend("normal");
    set("color", aeColor(rgb || [0, 0, 0]));
    set("size", aeClamp(e.size || 1, 1, 250));
    set("opacity", opa(e.opacity, 1));
    var position = 1; // outside
    if (e.position === "inside") position = 2;
    else if (e.position === "center") position = 3;
    set("style", position);
  } else if (kind === "chromeFX") {
    blend("multiply");
    set("color", aeColor(e.rgb || [0, 0, 0]));
    set("opacity", opa(e.opacity, 0.5));
    set("localLightingAngle", typeof e.angle === "number" ? e.angle : 19);
    set("distance", aeClamp(typeof e.distance === "number" ? e.distance : 11, 1, 250));
    set("blur", aeClamp(typeof e.size === "number" ? e.size : 14, 0, 250));
    set("invert", e.invert === false ? 0 : 1);
  } else if (kind === "solidFill") {
    blend("normal");
    set("color", aeColor(e.rgb || [255, 0, 0]));
    set("opacity", opa(e.opacity, 1));
  } else if (kind === "gradientFill") {
    var types = { linear: 1, radial: 2, angle: 3, reflected: 4, diamond: 5 };
    blend("normal");
    set("opacity", opa(e.opacity, 1));
    set("angle", typeof e.angle === "number" ? e.angle : 90);
    set("type", types[e.style] || 1);
    set("reverse", e.reverse ? 1 : 0);
    set("align", e.align === false ? 0 : 1);
    set("scale", aeClamp(typeof e.scale === "number" ? e.scale : 100, 10, 150));
    if (e.offset && e.offset.length === 2) set("offset", [e.offset[0], e.offset[1]]);
    stops = gradientStops(e.paint);
    if (stops) gpath = kind + "/gradient";
  }
  if (gpath) {
    var colors = g.property(gpath);
    PENDING_GRADIENTS.push({ layer: layer, path: groupPath(colors), stops: stops, direct: true });
    notes[kind] = stops;
  }
}

// ---- bounds ------------------------------------------------------------------------------------------

function nodeBounds(n) {
  if (!n) return null;
  if (n.kind === "shape" && n.subpaths && n.subpaths.length) {
    var b = creativelinkPathBounds(n.subpaths);
    return isFinite(b[0]) ? b : null;
  }
  if (n.kind === "group") return nodesBounds(n.children || []);
  if (n.kind === "image" || n.kind === "sequence" || n.kind === "comp") return boxBounds(n.x || 0, n.y || 0, n.width || 0, n.height || 0, n.rotation || 0);
  if (n.kind === "text" && n.frame) {
    if (n.frame.type === "area") return boxBounds(n.frame.x, n.frame.y, n.frame.width, n.frame.height, n.rotation || 0);
    if (n.frame.type === "path") {
      var pb = n.frame.path ? creativelinkPathBounds([n.frame.path]) : null;
      return pb && isFinite(pb[0]) ? pb : null;
    }
    var s = n.runs && n.runs.length ? n.runs[0].size || 12 : 12;
    return [n.frame.x, n.frame.y - s, n.frame.x + s, n.frame.y];
  }
  return null;
}

function boxBounds(x, y, w, h, rot) {
  var m = aeMatMul(aeMatTranslate(x + w / 2, y + h / 2), aeMatRotate(rot));
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  var cs = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
  for (var i = 0; i < 4; i++) {
    var p = aeMatApply(m, cs[i][0], cs[i][1]);
    b[0] = Math.min(b[0], p[0]);
    b[1] = Math.min(b[1], p[1]);
    b[2] = Math.max(b[2], p[0]);
    b[3] = Math.max(b[3], p[1]);
  }
  return b;
}

function nodesBounds(nodes) {
  var b = null;
  for (var i = 0; i < nodes.length; i++) {
    var nb = nodeBounds(nodes[i]);
    if (!nb) continue;
    if (!b) b = [nb[0], nb[1], nb[2], nb[3]];
    else {
      b[0] = Math.min(b[0], nb[0]);
      b[1] = Math.min(b[1], nb[1]);
      b[2] = Math.max(b[2], nb[2]);
      b[3] = Math.max(b[3], nb[3]);
    }
  }
  return b;
}
