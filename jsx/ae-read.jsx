// Reads the selected layers of the active After Effects comp into a CreativeLink document (SCHEMA.md).
// Model unit = 1 px, origin = the comp's top-left. Every transform (shape groups, layer anchor,
// position, scale, rotation, parents) is baked into absolute comp coordinates by hand.
// Gradient colours can't be read by scripts either, so each gradient is rendered once as a flat ramp
// ("strip") and src/gradients.mjs fits the stops from its pixels (`stopsFrom`); when the project is saved and
// unchanged, `stopsFrom.aep` also points at the property in the .aep, which holds the exact stops.
// Anything that can't be expressed as vectors/text (footage, precomps unless args.comps, gradient
// highlights, path operators, masks we can't map, effects other than drop shadow/blur, 3D) is rendered to a PNG:
// the comp is nested in a temporary comp with collapsed transformations, every other layer is
// switched off, and CompItem.saveFrameToPng renders the frame at args.rasterScale.

var R = {};

function main(args) {
  if (!app.project) return creativelinkError("NO_DOCUMENT", "Open an After Effects project first.");
  var comp = aeActiveComp();
  if (!comp) return creativelinkError("NO_DOCUMENT", "Open a composition in After Effects first.");
  var what = args.what || "layers";
  R = {
    comp: comp,
    time: comp.time,
    raster: !!args.raster,
    scale: Math.max(1, args.rasterScale || 1),
    comps: !!args.comps,
    textOnPath: args.textOnPath !== false,
    tmpDir: args.tmpDir || Folder.temp.fsName,
    images: 0,
    warned: {},
    gradJobs: [],
    // a saved, unchanged project holds the exact gradient colours (src/gradients.mjs aepGradientStops)
    aep: app.project.file && !app.project.dirty ? app.project.file.fsName : null,
    // what the target can build (SCHEMA.md "Reader arguments that depend on the target")
    can: {
      styles: creativelinkTargetCan(args, "styles"),
      adjustments: creativelinkTargetCan(args, "adjustments"),
      mattes: creativelinkTargetCan(args, "mattes"),
      alphaMattes: creativelinkTargetCan(args, "alphaMattes"),
      booleans: creativelinkTargetCan(args, "liveBooleans"),
    },
  };
  var doc = {
    format: "creativelink/2",
    kind: what,
    source: "aftereffects",
    unit: "pt",
    mode: "pixel",
    document: app.project.file ? app.project.file.name : "Untitled Project",
    artboard: compArtboard(comp),
  };
  // A comp's background colour is only a preview colour (it renders transparent), so it isn't
  // content: send it for artboard transfers, not with layers.
  if (what !== "artboard") doc.artboard.background = null;
  if (what === "artboard") return doc;
  if (what === "guides") {
    doc.guides = readGuides(comp);
    var gn = readGuideLayers(comp);
    if (gn.length) doc.nodes = gn;
    return doc;
  }
  if (what !== "layers") return creativelinkError("UNSUPPORTED", "After Effects can't read " + what + ".");
  var sel = comp.selectedLayers;
  if (!sel.length) return creativelinkError("NO_SELECTION", "Select some layers in After Effects first.");
  var keep = [];
  for (var i = 0; i < sel.length; i++) keep.push(sel[i]);
  // rendering adds a scratch comp and flips layer switches (all restored); keep it to one undo step
  app.beginUndoGroup("CreativeLink: read layers");
  try {
    doc.nodes = readSelection(comp, sel);
    renderGradientStrips();
    cleanNodes(doc.nodes);
  } finally {
    try {
      for (var k = 0; k < keep.length; k++) keep[k].selected = true;
    } catch (e) {}
    app.endUndoGroup();
  }
  return doc;
}

// Drop the private "_" bookkeeping keys before the document is written.
function cleanNodes(nodes) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n) continue;
    delete n._matteKey;
    delete n._wrap;
    delete n._isMatte;
    delete n._unwrap;
    var lists = [n.subpaths || [], n.mask || []];
    for (var l = 0; l < lists.length; l++) for (var k = 0; k < lists[l].length; k++) delete lists[l][k]._hint;
    if (n.children) cleanNodes(n.children);
    if (n.matte && n.matte.node) cleanNodes([n.matte.node]);
    if (n.boolean && n.boolean.operands) cleanNodes(n.boolean.operands);
  }
}

function warnOnce(key, msg) {
  if (R.warned[key]) return;
  R.warned[key] = true;
  creativelinkWarn(msg);
}

function compArtboard(comp) {
  return {
    name: comp.name,
    width: comp.width,
    height: comp.height,
    background: { type: "solid", rgb: aeRgb255(comp.bgColor), opacity: 1 },
    frameRate: comp.frameRate,
    duration: comp.duration,
  };
}

function readGuides(comp) {
  var out = [];
  var gs = [];
  try {
    gs = comp.guides || [];
  } catch (e) {}
  for (var i = 0; i < gs.length; i++) {
    var g = gs[i];
    var vertical = false;
    try {
      if (typeof GuideOrientationType !== "undefined") vertical = g.orientationType == GuideOrientationType.VERTICAL;
      else vertical = g.orientationType % 2 === 1; // 14212 horizontal, 14213 vertical
    } catch (e2) {
      vertical = g.orientationType % 2 === 1;
    }
    out.push({ orientation: vertical ? "vertical" : "horizontal", position: g.position });
  }
  return out;
}

// Guide layers the builder made from guide nodes (noted "CreativeLink guide"): their outlines as guide nodes.
function readGuideLayers(comp) {
  var out = [];
  for (var i = comp.numLayers; i >= 1; i--) {
    var L = comp.layer(i);
    if (!(L instanceof ShapeLayer) || !L.guideLayer || aeNote(L, "guide") === null) continue;
    var scan = scanShapeLayer(L, comp.time);
    var subs = [];
    collectAllSubpaths(scan.nodes, subs);
    if (!subs.length) continue;
    out.push({ kind: "shape", name: L.name, guide: true, opacity: 1, blendMode: "normal", subpaths: subs, fills: [], strokes: [] });
  }
  return out;
}

function collectAllSubpaths(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.subpaths) for (var j = 0; j < n.subpaths.length; j++) out.push(n.subpaths[j]);
    if (n.children) collectAllSubpaths(n.children, out);
  }
}

// ---- selection --------------------------------------------------------------------------------

function contains(list, layer) {
  for (var i = 0; i < list.length; i++) if (list[i] === layer || list[i].index === layer.index) return true;
  return false;
}

// A selected null whose selected descendants hang off it becomes a group (the layout the builder
// makes); everything else is flattened with its full transform baked in. Back to front.
function readSelection(comp, sel) {
  var layers = [];
  for (var i = 0; i < sel.length; i++) layers.push(sel[i]);
  function groupOf(L) {
    var p = L.parent;
    while (p) {
      if (p.nullLayer && contains(layers, p)) return p;
      p = p.parent;
    }
    return null;
  }
  function itemsUnder(owner) {
    var list = [];
    for (var j = 0; j < layers.length; j++) {
      var L = layers[j];
      if (isMatte(L) && usedByAny(L, layers)) continue; // mattes become masks
      var g = groupOf(L);
      if (owner === null ? g === null : g !== null && g.index === owner.index) list.push(L);
    }
    list.sort(function (a, b) {
      return b.index - a.index;
    });
    var out = [];
    for (var k = 0; k < list.length; k++) {
      var node;
      if (list[k].nullLayer) {
        var kids = itemsUnder(list[k]);
        if (!kids.length) continue;
        // a null parent composites its children straight into the comp: pass through
        node = { kind: "group", name: list[k].name, opacity: 1, blendMode: "passThrough", children: kids };
        groupNote(list[k], node);
        hoistSharedMask(node);
      } else node = readLayer(list[k], comp, R.time);
      if (!node) continue;
      // a single-mode layer holds the top-level nodes themselves
      if (node._unwrap && !node.mask && !node.matte) for (var u = 0; u < node.children.length; u++) out.push(node.children[u]);
      else out.push(node);
    }
    return mergeMatteRuns(out);
  }
  return itemsUnder(null);
}

function isMatte(L) {
  try {
    return !!L.isTrackMatte;
  } catch (e) {
    return false;
  }
}

function usedByAny(matte, layers) {
  for (var i = 0; i < layers.length; i++) {
    try {
      if (layers[i].hasTrackMatte && layers[i].trackMatteLayer && layers[i].trackMatteLayer.index === matte.index) return true;
    } catch (e) {}
  }
  return false;
}

// Children clipped by the same track matte (each wrapped in a mask or matte group, or a null group that
// already took it): put the mask or matte on the group once, so it can move further up.
function hoistSharedMask(group) {
  var kids = group.children;
  var key = null;
  for (var i = 0; i < kids.length; i++) {
    var k = kids[i];
    if (!k._matteKey) return;
    if (key === null) key = k._matteKey;
    else if (k._matteKey !== key) return;
  }
  var isMatte = !!kids[0]._isMatte;
  if (isMatte) {
    if (group.matte) return;
    group.matte = kids[0].matte;
    group._isMatte = true;
  } else group.mask = kids[0].mask;
  group._matteKey = key;
  var out = [];
  for (var j = 0; j < kids.length; j++) {
    if (kids[j]._wrap) {
      for (var c = 0; c < kids[j].children.length; c++) out.push(kids[j].children[c]);
    } else {
      if (isMatte) delete kids[j].matte;
      else delete kids[j].mask;
      delete kids[j]._matteKey;
      delete kids[j]._isMatte;
      out.push(kids[j]);
    }
  }
  group.children = out;
}

// Neighbouring layers that use the same track matte (as a group `matte`) become one group, so a visible
// matte is drawn once.
function mergeMatteRuns(list) {
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var n = list[i];
    var prev = out.length ? out[out.length - 1] : null;
    if (prev && n._isMatte && n._wrap && prev._isMatte && prev._wrap && n._matteKey === prev._matteKey) {
      for (var c = 0; c < n.children.length; c++) prev.children.push(n.children[c]);
      continue;
    }
    out.push(n);
  }
  return out;
}

// ---- matrices ------------------------------------------------------------------------------

function vAt(prop, t) {
  return prop.valueAtTime(t, false);
}

function layerLocalMatrix(L, t) {
  var tr = L.property("ADBE Transform Group");
  var a = vAt(tr.property("ADBE Anchor Point"), t);
  var posProp = tr.property("ADBE Position");
  var p;
  if (posProp.dimensionsSeparated) p = [vAt(tr.property("ADBE Position_0"), t), vAt(tr.property("ADBE Position_1"), t)];
  else p = vAt(posProp, t);
  var s = vAt(tr.property("ADBE Scale"), t);
  var r = vAt(tr.property("ADBE Rotate Z"), t);
  return aeMatCompose(a, p, s, r, 0, 0);
}

// Layer space -> comp space, through every parent. Parents are evaluated at the same comp time.
function layerMatrix(L, t) {
  var m = layerLocalMatrix(L, t);
  var p = L.parent;
  var guard = 0;
  while (p && guard++ < 100) {
    m = aeMatMul(layerLocalMatrix(p, t), m);
    p = p.parent;
  }
  return m;
}

function is3D(L) {
  var p = L;
  while (p) {
    if (p.threeDLayer) return true;
    p = p.parent;
  }
  return false;
}

function groupMatrix(tg, t) {
  return aeMatCompose(
    vAt(tg.property("ADBE Vector Anchor"), t),
    vAt(tg.property("ADBE Vector Position"), t),
    vAt(tg.property("ADBE Vector Scale"), t),
    vAt(tg.property("ADBE Vector Rotation"), t),
    vAt(tg.property("ADBE Vector Skew"), t),
    vAt(tg.property("ADBE Vector Skew Axis"), t)
  );
}

// ---- layers --------------------------------------------------------------------------------

function baseNode(L, kind, t) {
  return {
    kind: kind,
    name: L.name,
    opacity: vAt(L.property("ADBE Transform Group").property("ADBE Opacity"), t === undefined ? R.time : t) / 100,
    blendMode: aeLayerBlendName(L.blendingMode),
  };
}

function layerOpacity(L, t) {
  return vAt(L.property("ADBE Transform Group").property("ADBE Opacity"), t) / 100;
}

// Effects that map to schema effects; null when the layer has anything else enabled. The array's
// `fillOpacity` carries the layer styles' Fill opacity when it isn't 100 %.
function mappedEffects(L, t, scale) {
  var out = [];
  var parade = L.property("ADBE Effect Parade");
  if (parade) {
    for (var i = 1; i <= parade.numProperties; i++) {
      var fx = parade.property(i);
      if (!fx.enabled) continue;
      if (fx.matchName === "ADBE Drop Shadow") {
        var dir = (vAt(fx.property("ADBE Drop Shadow-0003"), t) * Math.PI) / 180;
        var dist = vAt(fx.property("ADBE Drop Shadow-0004"), t) * scale;
        if (vAt(fx.property("ADBE Drop Shadow-0006"), t)) return null; // shadow only
        out.push({
          type: "dropShadow",
          rgb: aeRgb255(vAt(fx.property("ADBE Drop Shadow-0001"), t)),
          opacity: vAt(fx.property("ADBE Drop Shadow-0002"), t) / 255,
          blendMode: "normal",
          x: Math.sin(dir) * dist,
          y: -Math.cos(dir) * dist,
          blur: (vAt(fx.property("ADBE Drop Shadow-0005"), t) / 2) * scale,
          spread: 0,
        });
      } else if (fx.matchName === "ADBE Gaussian Blur 2") {
        if (vAt(fx.property("ADBE Gaussian Blur 2-0002"), t) !== 1) return null; // one-direction blur
        out.push({ type: "layerBlur", radius: (vAt(fx.property("ADBE Gaussian Blur 2-0001"), t) / 1.5) * scale });
      } else return null;
    }
  }
  var styles = layerStyleEffects(L, t, scale);
  if (styles === null) return null;
  for (var k = 0; k < styles.length; k++) out.push(styles[k]);
  if (styles.fillOpacity !== undefined) out.fillOpacity = styles.fillOpacity;
  var bg = backgroundBlurOf(L, t, scale);
  if (bg) out.push(bg);
  return out;
}

// The builder's Figma background blur: an adjustment layer "<name> background blur" with one Gaussian Blur,
// directly below the layer and parented to it (jsx/ae-build.jsx addBackgroundBlur).
function isBgBlurHelper(L) {
  try {
    if (!L.adjustmentLayer || !L.parent || L.parent.index !== L.index - 1) return false;
    if (L.name !== L.parent.name + " background blur") return false;
    var fx = L.property("ADBE Effect Parade");
    return fx.numProperties === 1 && fx.property(1).matchName === "ADBE Gaussian Blur 2" && fx.property(1).enabled;
  } catch (e) {
    return false;
  }
}

function backgroundBlurOf(L, t, scale) {
  var comp = L.containingComp;
  if (L.index >= comp.numLayers) return null;
  var below = comp.layer(L.index + 1);
  if (!below.enabled || !isBgBlurHelper(below)) return null;
  return { type: "backgroundBlur", radius: (vAt(below.property("ADBE Effect Parade").property(1).property("ADBE Gaussian Blur 2-0001"), t) / 1.5) * scale };
}

// Layer styles -> schema effects (SCHEMA.md "Effect"). Drop and inner shadows always map; the other styles
// only when the target can build them (args.target, `styles`), else null (the layer is rendered). Gradient
// colours can't be read by scripts: a gradient glow or overlay maps only when the builder noted its stops
// in the layer comment (jsx/ae-build.jsx setStyle); otherwise the layer is rendered.
function layerStyleEffects(L, t, scale) {
  var ls = null;
  try {
    ls = L.property("ADBE Layer Styles");
  } catch (e) {}
  if (!ls || !ls.enabled) return [];
  var out = [];
  var globalAngle = 120,
    globalAltitude = 30;
  try {
    var bo = ls.property("ADBE Blend Options Group");
    globalAngle = vAt(bo.property("ADBE Global Angle2"), t);
    globalAltitude = vAt(bo.property("ADBE Global Altitude2"), t);
    var fo = vAt(bo.property("ADBE Adv Blend Group").property("ADBE Layer Fill Opacity2"), t);
    if (fo < 99.95) out.fillOpacity = Math.round(fo * 10) / 1000;
  } catch (e2) {}
  var notes = aeNote(L, "styles") || {};
  for (var i = 1; i <= ls.numProperties; i++) {
    var g = ls.property(i);
    if (g.matchName === "ADBE Blend Options Group" || !g.enabled) continue;
    var kind = g.matchName.split("/")[0];
    var v = (function (grp, k) {
      return function (name) {
        return vAt(grp.property(k + "/" + name), t);
      };
    })(g, kind);
    var e = styleEffect(kind, v, scale, globalAngle, globalAltitude, notes);
    if (!e) return null;
    out.push(e);
  }
  return out;
}

function styleEffect(kind, v, scale, globalAngle, globalAltitude, notes) {
  function blend(name) {
    return aeStyleBlendName(v(name || "mode2"));
  }
  if (kind === "dropShadow" || kind === "innerShadow") {
    var angle = v("useGlobalAngle") ? globalAngle : v("localLightingAngle");
    var a = (angle * Math.PI) / 180,
      d = v("distance") * scale,
      size = v("blur") * scale;
    var sh = {
      type: kind,
      rgb: aeRgb255(v("color")),
      opacity: v("opacity") / 100,
      blendMode: blend(),
      x: -Math.cos(a) * d,
      y: Math.sin(a) * d,
      blur: size,
      spread: (v("chokeMatte") / 100) * size,
    };
    if (v("noise")) sh.noise = v("noise");
    return sh;
  }
  if (!R.can.styles) return null;
  if (kind === "outerGlow" || kind === "innerGlow") {
    var glow = {
      type: kind,
      rgb: aeRgb255(v("color")),
      opacity: v("opacity") / 100,
      blendMode: blend(),
      size: v("blur") * scale,
      range: v("inputRange"),
      noise: v("noise"),
      jitter: v("shadingNoise"),
      technique: v("glowTechnique") === 2 ? "precise" : "softer",
    };
    if (kind === "innerGlow") {
      glow.choke = v("chokeMatte");
      glow.source = v("innerGlowSource") === 2 ? "center" : "edge";
    } else glow.spread = v("chokeMatte");
    if (v("AEColorChoice") === 2) {
      if (!notes[kind]) {
        warnOnce("stylegrad", "Gradient glows and overlays made in After Effects can't be read by scripts; those layers were rendered.");
        return null;
      }
      glow.gradient = { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: notes[kind], opacity: 1, blendMode: "normal" };
    }
    return glow;
  }
  if (kind === "bevelEmboss") {
    var styles = ["", "outerBevel", "innerBevel", "emboss", "pillowEmboss", "strokeEmboss"];
    var techs = ["", "smooth", "chiselHard", "chiselSoft"];
    var global = v("useGlobalAngle");
    return {
      type: "bevel",
      style: styles[v("bevelStyle")] || "innerBevel",
      technique: techs[v("bevelTechnique")] || "smooth",
      depth: v("strengthRatio"),
      direction: v("bevelDirection") === 2 ? "down" : "up",
      size: v("blur") * scale,
      soften: v("softness") * scale,
      angle: global ? globalAngle : v("localLightingAngle"),
      altitude: global ? globalAltitude : v("localLightingAltitude"),
      highlight: { rgb: aeRgb255(v("highlightColor")), opacity: v("highlightOpacity") / 100, blendMode: blend("highlightMode") },
      shadow: { rgb: aeRgb255(v("shadowColor")), opacity: v("shadowOpacity") / 100, blendMode: blend("shadowMode") },
    };
  }
  if (kind === "frameFX") {
    var pos = ["", "outside", "inside", "center"];
    return { type: "stroke", rgb: aeRgb255(v("color")), opacity: v("opacity") / 100, blendMode: blend(), size: v("size") * scale, position: pos[v("style")] || "outside" };
  }
  if (kind === "chromeFX") {
    return { type: "satin", rgb: aeRgb255(v("color")), opacity: v("opacity") / 100, blendMode: blend(), angle: v("localLightingAngle"), distance: v("distance") * scale, size: v("blur") * scale, invert: !!v("invert") };
  }
  if (kind === "solidFill") return { type: "colorOverlay", rgb: aeRgb255(v("color")), opacity: v("opacity") / 100, blendMode: blend() };
  if (kind === "gradientFill") {
    if (!notes.gradientFill) {
      warnOnce("stylegrad", "Gradient glows and overlays made in After Effects can't be read by scripts; those layers were rendered.");
      return null;
    }
    var types = ["", "linear", "radial", "angle", "reflected", "diamond"];
    var off = v("offset");
    return {
      type: "gradientOverlay",
      paint: { type: "gradient", gradient: "linear", start: [0, 0], end: [1, 0], stops: notes.gradientFill, opacity: 1, blendMode: "normal" },
      opacity: v("opacity") / 100,
      blendMode: blend(),
      style: types[v("type")] || "linear",
      angle: v("angle"),
      reverse: !!v("reverse"),
      align: !!v("align"),
      scale: v("scale"),
      offset: [off[0], off[1]],
    };
  }
  return null; // pattern overlay and anything newer
}

// Layer masks: only plain Add masks map (to a clipping group); anything else is rendered.
function maskSubpaths(L, M, t) {
  var parade = L.property("ADBE Mask Parade");
  if (!parade || !parade.numProperties) return [];
  var subs = [];
  for (var i = 1; i <= parade.numProperties; i++) {
    var m = parade.property(i);
    if (m.maskMode === MaskMode.NONE) continue;
    if (m.maskMode !== MaskMode.ADD || m.inverted) return null;
    var fe = vAt(m.property("ADBE Mask Feather"), t);
    if (fe[0] || fe[1] || vAt(m.property("ADBE Mask Opacity"), t) < 100 || vAt(m.property("ADBE Mask Offset"), t)) return null;
    var sp = shapeToSubpath(vAt(m.property("ADBE Mask Shape"), t), M);
    if (!sp.closed) return null;
    sp.op = "add";
    subs.push(sp);
  }
  return subs;
}

// `force` reads a switched-off layer too (a track matte).
function readLayer(L, comp, t, force) {
  if (!L.enabled && !force) return null;
  if (L instanceof CameraLayer || L instanceof LightLayer) return null;
  if (L.nullLayer) return null;
  if (L.guideLayer) return null;
  if (L.adjustmentLayer) {
    if (isBgBlurHelper(L)) return null; // sent as its layer's backgroundBlur
    if (R.raster || !R.can.adjustments) {
      warnOnce("adjust", "Adjustment layers can't be transferred to this target; skipped.");
      return null;
    }
    var an = readAdjustmentLayer(L, comp, t);
    if (!an) return null;
    var ac = clipNode(an, L, comp, t, [], true);
    return ac === "raster" ? null : ac;
  }
  if (R.raster) return rasterLayer(L, comp, t);
  var gt = readGradientText(L, comp, t);
  if (gt) {
    var gc = clipNode(gt.node, gt.text, comp, t, gt.jobs, false);
    return gc === "raster" ? rasterLayer(L, comp, t) : gc;
  }
  var node = readLayerVector(L, comp, t);
  if (node === "raster") return rasterLayer(L, comp, t);
  if (!node) return null;
  var jobs = node._gradJobs || [];
  delete node._gradJobs;
  var out = clipNode(node, L, comp, t, jobs, false);
  return out === "raster" ? rasterLayer(L, comp, t) : out;
}

// Masks and the track matte of `clipL` around `node`: plain masks and simple shape alpha mattes become a
// group `mask` (as before); any other track matte a group `matte` when the target can build one. Returns
// "raster" when neither works. The layer stays vector: its gradients (`jobs`) get measured.
function clipNode(node, clipL, comp, t, jobs, skipMasks) {
  if (!skipMasks) {
    var M = layerMatrix(clipL, t);
    var masks = maskSubpaths(clipL, M, t);
    if (masks === null) return "raster";
    if (masks.length) {
      if (node.kind === "group" && !node.mask) node.mask = masks;
      else node = { kind: "group", name: node.name, opacity: 1, blendMode: "passThrough", mask: masks, children: [node] };
    }
  }
  if (clipL.hasTrackMatte) {
    var mm = matteMask(clipL, comp, t);
    if (mm) {
      if (node.kind === "group" && !node.mask) {
        node.mask = mm.subpaths;
        node._matteKey = mm.key;
      } else node = { kind: "group", name: node.name, opacity: 1, blendMode: "passThrough", mask: mm.subpaths, children: [node], _matteKey: mm.key, _wrap: true };
    } else {
      var mt = R.can.mattes || R.can.alphaMattes ? readMatte(clipL, comp, t) : null;
      // a target that only clips (Illustrator) gets plain alpha mattes; the rest is rendered
      if (mt && !R.can.mattes && !plainAlphaMatte(mt.matte)) mt = null;
      if (!mt) return "raster";
      node = { kind: "group", name: node.name, opacity: 1, blendMode: "passThrough", children: [node], matte: mt.matte, _matteKey: mt.key, _wrap: true, _isMatte: true };
    }
  }
  for (var j = 0; j < jobs.length; j++) R.gradJobs.push(jobs[j]);
  return node;
}

// Any track matte -> a group `matte` (SCHEMA.md): the matte layer read as a node (switched off or not),
// alpha or luma, inverted, and visible when the matte layer is switched on (Ae 23+ draws it and still uses
// it as the matte).
function readMatte(L, comp, t) {
  var m = null;
  try {
    m = L.trackMatteLayer;
  } catch (e) {}
  if (!m) return null;
  var type = L.trackMatteType;
  var luma = type === TrackMatteType.LUMA || type === TrackMatteType.LUMA_INVERTED;
  var inverted = type === TrackMatteType.ALPHA_INVERTED || type === TrackMatteType.LUMA_INVERTED;
  if (!luma && !inverted && type !== TrackMatteType.ALPHA) return null;
  var mn = readLayer(m, comp, t, true);
  if (!mn) return null;
  return { matte: { node: mn, type: luma ? "luma" : "alpha", inverted: inverted, visible: !!m.enabled }, key: "matte" + comp.id + ":" + m.index };
}

// An alpha matte that a clipping-only target can build: not inverted, and no images in the matte node.
function plainAlphaMatte(m) {
  if (!m || m.type !== "alpha" || m.inverted) return false;
  var stack = [m.node];
  while (stack.length) {
    var n = stack.pop();
    if (!n || n.kind === "image" || n.kind === "sequence" || n.matte) return false;
    if (n.children) for (var i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  return true;
}

// The builder's gradient text (jsx/ae-build.jsx buildTextFill): a shape layer with one filled rectangle
// whose alpha matte is a text layer -> that text with `fills`.
function readGradientText(L, comp, t) {
  if (!(L instanceof ShapeLayer) || !L.hasTrackMatte) return null;
  var m = null;
  try {
    m = L.trackMatteLayer;
  } catch (e) {}
  if (!m || !(m instanceof TextLayer) || L.trackMatteType !== TrackMatteType.ALPHA) return null;
  if (is3D(L) || is3D(m) || L.property("ADBE Mask Parade").numProperties) return null;
  var scan = scanShapeLayer(L, t);
  if (scan.unsupported || scan.nodes.length !== 1) return null;
  var sh = scan.nodes[0];
  if (sh.kind !== "shape" || sh.strokes.length || !sh.fills.length || sh.subpaths.length !== 1 || sh.boolean) return null;
  var grad = false;
  for (var i = 0; i < sh.fills.length; i++) if (sh.fills[i].type === "gradient") grad = true;
  if (!grad) return null;
  var Mt = layerMatrix(m, t);
  var info = aeMatInfo(Mt);
  var tn = readText(m, t, Mt, info);
  if (!tn || tn === "raster") return null;
  var effects = mappedEffects(L, t, aeMatInfo(layerMatrix(L, t)).scale);
  if (effects === null) return null;
  tn.name = m.name;
  tn.fills = sh.fills;
  tn.opacity = (sh.opacity === undefined ? 1 : sh.opacity) * layerOpacity(L, t) * layerOpacity(m, t);
  tn.blendMode = aeLayerBlendName(L.blendingMode);
  if (effects.length) tn.effects = effects;
  if (effects.fillOpacity !== undefined) tn.fillOpacity = effects.fillOpacity;
  return { node: tn, text: m, jobs: scan.jobs };
}

// An adjustment layer whose effects are Photoshop adjustments (jsx/lib/ae.jsx aeReadAdjustment) -> one
// adjustment node per effect, with the layer's masks as `mask`. Anything else is skipped with a warning.
function readAdjustmentLayer(L, comp, t) {
  var parade = L.property("ADBE Effect Parade");
  var adjs = [];
  for (var i = 1; i <= parade.numProperties; i++) {
    var fx = parade.property(i);
    if (!fx.enabled) continue;
    var a = aeReadAdjustment(fx, t);
    if (!a) {
      warnOnce("adjfx:" + L.index, 'Adjustment layer "' + L.name + '" uses ' + fx.name + ", which has no Photoshop adjustment equivalent; skipped.");
      return null;
    }
    adjs.push(a);
  }
  if (!adjs.length) return null;
  var op = layerOpacity(L, t),
    blend = aeLayerBlendName(L.blendingMode);
  if (adjs.length > 1 && (op < 1 || blend !== "normal")) {
    warnOnce("adjmany:" + L.index, 'Adjustment layer "' + L.name + '" has several effects with opacity or a blend mode; skipped.');
    return null;
  }
  if (is3D(L)) return null;
  // the adjustment applies inside the layer's own shape: it must cover the comp
  var M = layerMatrix(L, t);
  try {
    var r = L.sourceRectAtTime(t, false);
    var cs = [aeMatApply(M, r.left, r.top), aeMatApply(M, r.left + r.width, r.top + r.height), aeMatApply(M, r.left + r.width, r.top), aeMatApply(M, r.left, r.top + r.height)];
    var b = [Infinity, Infinity, -Infinity, -Infinity];
    for (var k = 0; k < 4; k++) {
      b[0] = Math.min(b[0], cs[k][0]);
      b[1] = Math.min(b[1], cs[k][1]);
      b[2] = Math.max(b[2], cs[k][0]);
      b[3] = Math.max(b[3], cs[k][1]);
    }
    if (b[0] > 0.5 || b[1] > 0.5 || b[2] < comp.width - 0.5 || b[3] < comp.height - 0.5 || Math.abs(M[1]) > 1e-6 || Math.abs(M[2]) > 1e-6) {
      warnOnce("adjarea:" + L.index, 'Adjustment layer "' + L.name + "\" doesn't cover the comp; skipped.");
      return null;
    }
  } catch (e) {}
  var masks = adjustmentMasks(L, M, t);
  if (masks === null) {
    warnOnce("adjmask:" + L.index, 'Adjustment layer "' + L.name + '" has masks that can\'t be sent (feathered, inverted…); skipped.');
    return null;
  }
  var nodes = [];
  for (var j = 0; j < adjs.length; j++) {
    var n = { kind: "adjustment", name: adjs.length > 1 ? L.name + " " + (j + 1) : L.name, opacity: op, blendMode: blend, adjustment: adjs[j] };
    if (masks.length) n.mask = masks;
    nodes.push(n);
  }
  if (nodes.length === 1) return nodes[0];
  return { kind: "group", name: L.name, opacity: 1, blendMode: "passThrough", children: nodes };
}

var MASK_OPS = { ADD: "add", SUBTRACT: "subtract", INTERSECT: "intersect", DIFFERENCE: "xor" };

function adjustmentMasks(L, M, t) {
  var parade = L.property("ADBE Mask Parade");
  var subs = [];
  for (var i = 1; i <= parade.numProperties; i++) {
    var m = parade.property(i);
    if (m.maskMode === MaskMode.NONE) continue;
    var op = null;
    for (var k in MASK_OPS) if (MASK_OPS.hasOwnProperty(k) && m.maskMode === MaskMode[k]) op = MASK_OPS[k];
    if (!op || m.inverted) return null;
    var fe = vAt(m.property("ADBE Mask Feather"), t);
    if (fe[0] || fe[1] || vAt(m.property("ADBE Mask Opacity"), t) < 100 || vAt(m.property("ADBE Mask Offset"), t)) return null;
    var sp = shapeToSubpath(vAt(m.property("ADBE Mask Shape"), t), M);
    sp.closed = true;
    sp.op = subs.length ? op : "add";
    subs.push(sp);
  }
  return subs;
}

// An alpha track matte that is a plain vector shape layer -> its outline as a mask.
function matteMask(L, comp, t) {
  var m = null;
  try {
    m = L.trackMatteLayer;
  } catch (e) {}
  if (!m) return null;
  var type = L.trackMatteType;
  if (type !== TrackMatteType.ALPHA) return null;
  if (!(m instanceof ShapeLayer) || is3D(m)) return null;
  if (m.enabled && (R.can.mattes || R.can.alphaMattes)) return null; // a visible matte: sent as a group `matte` with `visible`
  if (m.property("ADBE Mask Parade").numProperties) return null;
  var eff = mappedEffects(m, t, 1);
  if (eff === null || eff.length) return null;
  var scan = scanShapeLayer(m, t);
  if (scan.unsupported || scan.gradient) return null;
  var subs = [];
  collectSubpaths(scan.nodes, subs);
  if (!subs.length) return null;
  subs[0].op = "add";
  if (vAt(m.property("ADBE Transform Group").property("ADBE Opacity"), t) < 100) return null;
  return { subpaths: subs, key: "matte" + m.index };
}

function collectSubpaths(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.kind === "shape" && n.fills && n.fills.length) for (var j = 0; j < n.subpaths.length; j++) out.push(n.subpaths[j]);
    if (n.children) collectSubpaths(n.children, out);
  }
}

// Returns a node, null (nothing to send) or "raster".
function readLayerVector(L, comp, t) {
  if (is3D(L)) return "raster";
  var M = layerMatrix(L, t);
  var info = aeMatInfo(M);
  var effects = mappedEffects(L, t, info.scale);
  if (effects === null) return "raster";
  var node = null;
  if (L instanceof ShapeLayer) {
    var scan = scanShapeLayer(L, t);
    if (scan.unsupported) {
      warnOnce("ops:" + L.index, 'Layer "' + L.name + '" uses ' + scan.unsupported + "; rendered as an image.");
      return "raster";
    }
    if (!scan.nodes.length) return null;
    if (scan.layout) {
      // the builder's merge/single layers: the layer is a group (merge) or holds top-level nodes (single)
      node = baseNode(L, "group", t);
      node.children = scan.nodes;
      if (scan.note && scan.note.blend === "passThrough" && node.blendMode === "normal") node.blendMode = "passThrough";
      if (scan.layout === "single" && node.opacity === 1 && node.blendMode === "normal" && !effects.length && effects.fillOpacity === undefined) node._unwrap = true;
    } else if (scan.nodes.length === 1) {
      node = scan.nodes[0];
      node.name = L.name;
      node.opacity = (node.opacity === undefined ? 1 : node.opacity) * layerOpacity(L, t);
      var lb = aeLayerBlendName(L.blendingMode);
      if (lb !== "normal") node.blendMode = lb;
    } else {
      node = baseNode(L, "group", t);
      node.children = scan.nodes;
    }
  } else if (L instanceof TextLayer) {
    node = readText(L, t, M, info);
    if (node === "raster") return "raster";
  } else if (L instanceof AVLayer && L.source && L.source.mainSource instanceof SolidSource) {
    node = readSolid(L, t, M, info);
  } else if (L instanceof AVLayer && L.source instanceof CompItem && R.comps) {
    node = readPrecomp(L, t, M, info);
    if (node === "raster") return "raster";
  } else {
    return "raster"; // footage, precomps
  }
  if (node && effects.length) node.effects = effects;
  if (node && effects.fillOpacity !== undefined) node.fillOpacity = effects.fillOpacity;
  if (node && scan && scan.jobs.length) node._gradJobs = scan.jobs;
  return node;
}

// ---- shape layers -------------------------------------------------------------------------------

var PATH_TYPES = { "ADBE Vector Shape - Group": 1, "ADBE Vector Shape - Rect": 1, "ADBE Vector Shape - Ellipse": 1, "ADBE Vector Shape - Star": 1 };
var PAINT_TYPES = { "ADBE Vector Graphic - Fill": 1, "ADBE Vector Graphic - Stroke": 1, "ADBE Vector Graphic - G-Fill": 1, "ADBE Vector Graphic - G-Stroke": 1 };
var OPERATOR_NAMES = {
  "ADBE Vector Filter - Trim": "Trim Paths",
  "ADBE Vector Filter - Offset": "Offset Paths",
  "ADBE Vector Filter - RC": "Round Corners",
  "ADBE Vector Filter - Repeater": "a Repeater",
  "ADBE Vector Filter - PB": "Pucker & Bloat",
  "ADBE Vector Filter - Twist": "Twist",
  "ADBE Vector Filter - Roughen": "Wiggle Paths",
  "ADBE Vector Filter - Zigzag": "Zig Zag",
  "ADBE Vector Filter - Wiggler": "Wiggle Transform",
};

function scanShapeLayer(L, t) {
  var st = { unsupported: null, gradient: false, t: t, layer: L, jobs: [], groups: null, layout: null };
  // merged and single layers (jsx/ae-build.jsx) note which shape groups are group nodes, so a group with one
  // child stays a group instead of reading as that child
  var note = aeNote(L, "merged");
  if (note) st.layout = "merged";
  else {
    note = aeNote(L, "single");
    if (note) st.layout = "single";
  }
  st.note = note;
  if (note && note.groups) {
    st.groups = {};
    for (var i = 0; i < note.groups.length; i++) st.groups[note.groups[i]] = true;
  }
  var root = L.property("ADBE Root Vectors Group");
  var res = scanGroup(root, layerMatrix(L, t), st, "");
  st.nodes = res.units;
  return st;
}

// Ae semantics: paint operators paint every path above them in the same group, including paths of
// nested groups without their own paint; Merge Paths combines every path above it. Each group with
// paint becomes one shape node; nested painted groups become their own nodes.
// Returns { paths: [subpath] (unpainted, for the parent), units: [node] back to front }.
function scanGroup(contents, M, st, prefix) {
  var t = st.t;
  var paths = []; // subpaths in contents order (top first)
  var locked = []; // paths whose op was set by a Merge Paths inside a nested group
  var mergeFrom = 0; // paths before this index are already merged
  var anyMerge = false;
  var paints = []; // top first
  var units = []; // { node, pos } in contents order
  var ownPos = -1;
  var fillRule = 1;
  var offset = null; // a lone Offset Paths above a lone stroke = stroke alignment (builder layout)
  var arrows = null; // an "Arrowheads" group (builder layout): its heads become the line's stroke arrows
  // a live boolean: only operand groups, then one Merge Paths over all of them (SCHEMA.md shape `boolean`)
  var bool = { operands: [], op: null, ok: true };
  for (var i = 1; i <= contents.numProperties; i++) {
    var p = contents.property(i);
    if (!p.enabled) continue;
    var mn = p.matchName;
    if (mn === "ADBE Vector Group" && p.name === "Arrowheads") {
      arrows = readArrowheads(p);
      if (arrows) continue;
    }
    if (mn === "ADBE Vector Filter - Trim" && p.name === "Arrow trim") continue; // the builder's line inset
    if (PATH_TYPES[mn]) {
      var sp = pathOf(p, M, t);
      if (sp) paths.push(sp);
      bool.ok = false;
    } else if (mn === "ADBE Vector Group") {
      var gm = aeMatMul(M, groupMatrix(p.property("ADBE Vector Transform Group"), t));
      var gpath = prefix ? prefix + "/" + p.name : p.name;
      var sub = scanGroup(p.property("ADBE Vectors Group"), gm, st, gpath);
      if (sub.paths.length) {
        if (bool.op || p.name === "Merge" || sub.units.length) bool.ok = false;
        else bool.operands.push(operandNode(p.name, sub));
      }
      // a nested group's merged result enters the parent as one unit: its first path takes the
      // parent's op, the rest keep the ops of the nested Merge Paths
      for (var a = 0; a < sub.paths.length; a++) {
        locked[paths.length] = sub.merged && a > 0;
        paths.push(sub.paths[a]);
      }
      if (sub.merged) anyMerge = true;
      if (sub.units.length) {
        var gop = vAt(p.property("ADBE Vector Transform Group").property("ADBE Vector Group Opacity"), t) / 100;
        var gblend = aeShapeBlendName(vAt(p.property("ADBE Vector Blend Mode"), t));
        var node;
        if (sub.units.length === 1 && !(st.groups && st.groups[gpath])) {
          node = sub.units[0];
          node.name = p.name;
          node.opacity = (node.opacity === undefined ? 1 : node.opacity) * gop;
          if (gblend !== "normal") node.blendMode = gblend;
        } else node = { kind: "group", name: p.name, opacity: gop, blendMode: gblend, children: sub.units };
        units.push({ node: node, pos: i });
      }
    } else if (PAINT_TYPES[mn]) {
      paints.push(p);
      if (ownPos < 0) ownPos = i;
      if (mn === "ADBE Vector Graphic - Fill") fillRule = vAt(p.property("ADBE Vector Fill Rule"), t);
      if (mn === "ADBE Vector Graphic - G-Fill" || mn === "ADBE Vector Graphic - G-Stroke") st.gradient = true;
    } else if (mn === "ADBE Vector Filter - Merge") {
      var mt = vAt(p.property("ADBE Vector Merge Type"), t);
      var op = "add";
      if (mt === 3) op = "subtract";
      else if (mt === 4) op = "intersect";
      else if (mt === 5) op = "xor";
      if (mt !== 1) {
        for (var b = Math.max(1, mergeFrom); b < paths.length; b++) if (!locked[b]) paths[b].op = op;
        if (mergeFrom === 0 && paths.length) paths[0].op = "add";
        anyMerge = true;
      }
      if (mt !== 1 && mergeFrom === 0 && !bool.op && bool.operands.length >= 2) bool.op = op;
      else bool.ok = false;
      mergeFrom = paths.length;
    } else if (mn === "ADBE Vector Filter - RC" && roundPolystar(paths, p, M, t)) {
      // Round Corners on a lone polystar (the builder's polygon/star `radius`): rounded subpath + hint radius
    } else if (mn === "ADBE Vector Filter - Offset" && !offset && !paints.length && vAt(p.property("ADBE Vector Offset Copies"), t) === 1) {
      offset = { amount: vAt(p.property("ADBE Vector Offset Amount"), t), paths: paths.length };
    } else if (OPERATOR_NAMES[mn]) {
      if (!st.unsupported) st.unsupported = OPERATOR_NAMES[mn];
    }
  }
  if (arrows) {
    for (var u = 0; u < units.length; u++) {
      var un = units[u].node;
      if (un.kind === "shape" && un.strokes && un.strokes.length) {
        un.strokes[0].arrows = arrows;
        break;
      }
    }
  }
  var align = null;
  if (offset) {
    var w = paints.length === 1 && paints[0].matchName === "ADBE Vector Graphic - Stroke" ? vAt(paints[0].property("ADBE Vector Stroke Width"), t) : -1;
    if (w > 0 && offset.paths === paths.length && Math.abs(offset.amount + w / 2) < 0.01) align = "inside";
    else if (w > 0 && offset.paths === paths.length && Math.abs(offset.amount - w / 2) < 0.01) align = "outside";
    else if (!st.unsupported) st.unsupported = "Offset Paths";
  }
  var liveBool = bool.ok && bool.op && R.can.booleans ? { op: bool.op, operands: bool.operands } : null;
  if (!paints.length) return { paths: paths, units: sortUnits(units), merged: anyMerge, "boolean": liveBool };
  if (!paths.length) return { paths: [], units: sortUnits(units) };
  resolveOps(paths, anyMerge, fillRule);
  var shape = { kind: "shape", name: contents.parentProperty ? contents.parentProperty.name : "Shape", opacity: 1, blendMode: "normal", subpaths: paths, fills: [], strokes: [] };
  // paint ops run front (top) to back; schema arrays run back to front
  for (var k = paints.length - 1; k >= 0; k--) readPaint(paints[k], shape, M, t, st);
  if (align && shape.strokes.length) shape.strokes[0].align = align;
  if (!shape.fills.length && !shape.strokes.length) return { paths: [], units: sortUnits(units) };
  if (paths.length === 1 && paths[0]._hint) shape.hint = paths[0]._hint;
  if (liveBool) shape.boolean = liveBool;
  units.push({ node: shape, pos: ownPos });
  return { paths: [], units: sortUnits(units) };
}

// A boolean operand: a paint-less group's paths (with its own Merge Paths ops) as a shape node.
function operandNode(name, sub) {
  var sps = [];
  for (var i = 0; i < sub.paths.length; i++) {
    var sp = sub.paths[i];
    sps.push({ closed: sp.closed, op: sp.op || "add", points: sp.points });
  }
  if (sps.length > 1) resolveOps(sps, !!sub.merged, 1);
  else if (sps.length) sps[0].op = "add";
  var n = { kind: "shape", name: name, opacity: 1, blendMode: "normal", subpaths: sps, fills: [], strokes: [] };
  if (sub.paths.length === 1 && sub.paths[0]._hint) n.hint = sub.paths[0]._hint;
  if (sub.boolean) n.boolean = sub.boolean;
  return n;
}

// Round Corners right after a lone sharp polystar path: round the subpath's corners (circular arcs cut
// `radius` along both edges, as Ae does) and give the hint the corner radius that cut means (see
// roundCornerCut in jsx/ae-build.jsx). False when that isn't the layout.
function roundPolystar(paths, p, M, t) {
  if (paths.length !== 1 || !paths[0]._hint) return false;
  var h = paths[0]._hint;
  if (h.type !== "polygon" && h.type !== "star") return false;
  if (h.radius) return false;
  var d = vAt(p.property("ADBE Vector RoundCorner Radius"), t) * aeMatInfo(M).scale;
  if (!(d > 0)) return true;
  var n = Math.round(h.points),
    half;
  if (h.type === "star") {
    var k = h.innerRatio;
    half = Math.atan2(k * Math.sin(Math.PI / n), 1 - k * Math.cos(Math.PI / n));
  } else half = (Math.PI - (2 * Math.PI) / n) / 2;
  h.radius = d * Math.tan(half);
  paths[0].points = roundCorners(paths[0].points, d);
  return true;
}

function roundCorners(pts, d) {
  var n = pts.length,
    out = [];
  for (var i = 0; i < n; i++) {
    var V = pts[i],
      P = pts[(i + n - 1) % n],
      N = pts[(i + 1) % n];
    var ax = P[0] - V[0],
      ay = P[1] - V[1],
      bx = N[0] - V[0],
      by = N[1] - V[1];
    var la = Math.sqrt(ax * ax + ay * ay),
      lb = Math.sqrt(bx * bx + by * by);
    if (la < 1e-9 || lb < 1e-9) {
      out.push(V);
      continue;
    }
    var c = Math.min(d, la / 2, lb / 2);
    var cosA = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    var alpha = Math.acos(cosA); // corner angle between the edges
    var r = c * Math.tan(alpha / 2);
    var h = (4 / 3) * Math.tan((Math.PI - alpha) / 4) * r;
    var A = [V[0] + (ax / la) * c, V[1] + (ay / la) * c],
      Bp = [V[0] + (bx / lb) * c, V[1] + (by / lb) * c];
    out.push([A[0], A[1], A[0], A[1], A[0] - (ax / la) * h, A[1] - (ay / la) * h]);
    out.push([Bp[0], Bp[1], Bp[0] - (bx / lb) * h, Bp[1] - (by / lb) * h, Bp[0], Bp[1]]);
  }
  return out;
}

// "Arrowheads" holds "Start: <type>" / "End: <type>" groups (jsx/ae-build.jsx); null if it doesn't.
function readArrowheads(g) {
  var c = g.property("ADBE Vectors Group");
  var out = ["none", "none"],
    any = false;
  for (var i = 1; i <= c.numProperties; i++) {
    var m = /^(Start|End): (\w+)$/.exec(c.property(i).name);
    if (!m || !CREATIVELINK_ARROW_TYPES[m[2]]) return null;
    if (!c.property(i).enabled) continue;
    out[m[1] === "Start" ? 0 : 1] = m[2];
    any = true;
  }
  return any ? out : null;
}

function sortUnits(units) {
  units.sort(function (a, b) {
    return b.pos - a.pos;
  }); // bottom of the list (back) first
  var out = [];
  for (var i = 0; i < units.length; i++) {
    var n = units[i].node;
    var prev = out.length ? out[out.length - 1] : null;
    if (prev && canCombine(prev, n)) out[out.length - 1] = combine(prev, n);
    else out.push(n);
  }
  return out;
}

function samePaths(a, b) {
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) {
    var p = a[i].points,
      q = b[i].points;
    if (p.length !== q.length || a[i].closed !== b[i].closed || (a[i].op || "add") !== (b[i].op || "add")) return false;
    for (var j = 0; j < p.length; j++) for (var k = 0; k < 6; k++) if (Math.abs(p[j][k] - q[j][k]) > 0.01) return false;
  }
  return true;
}

// Sibling paint groups over the same geometry (the builder's layout for inside/outside strokes)
// read back as one shape, as long as every stroke still ends up above every fill.
function canCombine(back, front) {
  if (back.kind !== "shape" || front.kind !== "shape") return false;
  if (back.effects || front.effects) return false;
  if ((back.opacity === undefined ? 1 : back.opacity) !== 1 || (front.opacity === undefined ? 1 : front.opacity) !== 1) return false;
  if ((back.blendMode || "normal") !== "normal" || (front.blendMode || "normal") !== "normal") return false;
  if (back.strokes.length && front.fills.length) return false;
  return samePaths(back.subpaths, front.subpaths);
}

function combine(back, front) {
  var n = { kind: "shape", name: back.name, opacity: 1, blendMode: "normal", subpaths: back.subpaths, fills: back.fills.concat(front.fills), strokes: back.strokes.concat(front.strokes) };
  if (back.hint) n.hint = back.hint;
  else if (front.hint) n.hint = front.hint;
  return n;
}

// Paths not covered by Merge Paths combine through the fill rule.
function resolveOps(paths, anyMerge, fillRule) {
  for (var i = 0; i < paths.length; i++) {
    if (!paths[i].op) paths[i].op = "add";
  }
  paths[0].op = "add";
  if (anyMerge || paths.length < 2) return;
  if (fillRule === 2) {
    for (var j = 1; j < paths.length; j++) if (paths[j].closed) paths[j].op = "xor";
    return;
  }
  // non-zero: paths wound against the largest one cut holes
  var big = 0,
    bigArea = 0;
  for (var k = 0; k < paths.length; k++) {
    var a = Math.abs(creativelinkSignedArea(paths[k].points));
    if (a > bigArea) {
      bigArea = a;
      big = k;
    }
  }
  var sign = creativelinkSignedArea(paths[big].points) >= 0;
  if (big !== 0) {
    var tmp = paths[0];
    paths[0] = paths[big];
    paths[big] = tmp;
  }
  for (var q = 1; q < paths.length; q++) {
    if (!paths[q].closed) continue;
    paths[q].op = creativelinkSignedArea(paths[q].points) >= 0 === sign ? "add" : "subtract";
  }
  paths[0].op = "add";
}

function shapeToSubpath(shape, M) {
  var v = shape.vertices,
    ins = shape.inTangents,
    outs = shape.outTangents;
  var pts = [];
  for (var i = 0; i < v.length; i++) {
    var a = aeMatApply(M, v[i][0], v[i][1]);
    var pi = aeMatApply(M, v[i][0] + ins[i][0], v[i][1] + ins[i][1]);
    var po = aeMatApply(M, v[i][0] + outs[i][0], v[i][1] + outs[i][1]);
    pts.push([a[0], a[1], pi[0], pi[1], po[0], po[1]]);
  }
  return { closed: !!shape.closed, points: pts };
}

var KAPPA = 0.5522847498;

function rectPoints(cx, cy, w, h, r) {
  var x0 = cx - w / 2,
    x1 = cx + w / 2,
    y0 = cy - h / 2,
    y1 = cy + h / 2;
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  if (r <= 0) return [[x1, y0, x1, y0, x1, y0], [x1, y1, x1, y1, x1, y1], [x0, y1, x0, y1, x0, y1], [x0, y0, x0, y0, x0, y0]];
  var k = r * KAPPA;
  return [
    [x1 - r, y0, x1 - r, y0, x1 - r + k, y0],
    [x1, y0 + r, x1, y0 + r - k, x1, y0 + r],
    [x1, y1 - r, x1, y1 - r, x1, y1 - r + k],
    [x1 - r, y1, x1 - r + k, y1, x1 - r, y1],
    [x0 + r, y1, x0 + r, y1, x0 + r - k, y1],
    [x0, y1 - r, x0, y1 - r + k, x0, y1 - r],
    [x0, y0 + r, x0, y0 + r, x0, y0 + r - k],
    [x0 + r, y0, x0 + r - k, y0, x0 + r, y0],
  ];
}

function ellipsePoints(cx, cy, w, h) {
  var rx = w / 2,
    ry = h / 2,
    kx = rx * KAPPA,
    ky = ry * KAPPA;
  return [
    [cx, cy - ry, cx - kx, cy - ry, cx + kx, cy - ry],
    [cx + rx, cy, cx + rx, cy - ky, cx + rx, cy + ky],
    [cx, cy + ry, cx + kx, cy + ry, cx - kx, cy + ry],
    [cx - rx, cy, cx - rx, cy + ky, cx - rx, cy - ky],
  ];
}

function starPoints(p, t) {
  var type = vAt(p.property("ADBE Vector Star Type"), t);
  var n = Math.max(3, Math.round(vAt(p.property("ADBE Vector Star Points"), t)));
  var c = vAt(p.property("ADBE Vector Star Position"), t);
  var rot = vAt(p.property("ADBE Vector Star Rotation"), t);
  var outer = vAt(p.property("ADBE Vector Star Outer Radius"), t);
  var inner = type === 1 ? vAt(p.property("ADBE Vector Star Inner Radius"), t) : outer;
  var count = type === 1 ? n * 2 : n;
  var pts = [];
  for (var i = 0; i < count; i++) {
    var r = type === 1 && i % 2 ? inner : outer;
    var a = ((rot - 90 + (i * 360) / count) * Math.PI) / 180;
    var x = c[0] + r * Math.cos(a),
      y = c[1] + r * Math.sin(a);
    pts.push([x, y, x, y, x, y]);
  }
  if (vAt(p.property("ADBE Vector Star Inner Roundess"), t) || vAt(p.property("ADBE Vector Star Outer Roundess"), t)) {
    warnOnce("starround", "Rounded polystar corners are sent as sharp corners.");
  }
  return pts;
}

// A polystar -> a polygon/star hint (SCHEMA.md): its box is the outer circle under the group transforms,
// which may squash it (the builder's non-square layout) as long as they don't skew it.
function starHint(p, M, t) {
  if (vAt(p.property("ADBE Vector Star Inner Roundess"), t) || vAt(p.property("ADBE Vector Star Outer Roundess"), t)) return null;
  var type = vAt(p.property("ADBE Vector Star Type"), t);
  var n = vAt(p.property("ADBE Vector Star Points"), t);
  if (Math.abs(n - Math.round(n)) > 1e-6 || n < 3) return null;
  var rot = vAt(p.property("ADBE Vector Star Rotation"), t);
  var outer = vAt(p.property("ADBE Vector Star Outer Radius"), t);
  if (!(outer > 0)) return null;
  var info = aeMatInfo(M);
  var shear = info.sx ? (M[0] * M[2] + M[1] * M[3]) / (info.sx * info.sx) : 1;
  if (Math.abs(shear) > 1e-6 || info.det <= 0) return null;
  var uniform = Math.abs(info.sx - info.sy) < 1e-6 * Math.max(1, info.sx);
  if (!uniform && Math.abs(rot % 360) > 1e-6) return null;
  var c = aeMatApply(M, vAt(p.property("ADBE Vector Star Position"), t)[0], vAt(p.property("ADBE Vector Star Position"), t)[1]);
  var w = 2 * outer * info.sx,
    h = 2 * outer * info.sy;
  var hint = { type: type === 1 ? "star" : "polygon", x: c[0] - w / 2, y: c[1] - h / 2, width: w, height: h, points: Math.round(n), radius: 0, rotation: info.rotation + (uniform ? rot : 0) };
  if (type === 1) hint.innerRatio = vAt(p.property("ADBE Vector Star Inner Radius"), t) / outer;
  return hint;
}

function transformPoints(pts, M) {
  var out = [];
  for (var i = 0; i < pts.length; i++) {
    var p = pts[i];
    var a = aeMatApply(M, p[0], p[1]),
      b = aeMatApply(M, p[2], p[3]),
      c = aeMatApply(M, p[4], p[5]);
    out.push([a[0], a[1], b[0], b[1], c[0], c[1]]);
  }
  return out;
}

function reversePoints(pts) {
  var out = [];
  for (var i = pts.length - 1; i >= 0; i--) {
    var p = pts[i];
    out.push([p[0], p[1], p[4], p[5], p[2], p[3]]);
  }
  return out;
}

// A path-type property -> absolute subpath (with a `_hint` side channel for rect/ellipse).
function pathOf(p, M, t) {
  var mn = p.matchName;
  var dirProp = p.property("ADBE Vector Shape Direction");
  var reversed = dirProp ? vAt(dirProp, t) === 3 : false;
  var sp, hint = null;
  var info = aeMatInfo(M);
  if (mn === "ADBE Vector Shape - Group") {
    sp = shapeToSubpath(vAt(p.property("ADBE Vector Shape"), t), M);
    if (sp.points.length < 1) return null;
    return sp;
  }
  var local;
  if (mn === "ADBE Vector Shape - Rect") {
    var size = vAt(p.property("ADBE Vector Rect Size"), t),
      pos = vAt(p.property("ADBE Vector Rect Position"), t),
      rr = vAt(p.property("ADBE Vector Rect Roundness"), t);
    local = rectPoints(pos[0], pos[1], size[0], size[1], rr);
    if (info.similar) {
      var c = aeMatApply(M, pos[0], pos[1]);
      var w = size[0] * info.scale,
        h = size[1] * info.scale,
        rad = Math.max(0, Math.min(rr, size[0] / 2, size[1] / 2)) * info.scale;
      hint = { type: "rect", x: c[0] - w / 2, y: c[1] - h / 2, width: w, height: h, radius: [rad, rad, rad, rad], rotation: info.rotation };
    }
  } else if (mn === "ADBE Vector Shape - Ellipse") {
    var es = vAt(p.property("ADBE Vector Ellipse Size"), t),
      ep = vAt(p.property("ADBE Vector Ellipse Position"), t);
    local = ellipsePoints(ep[0], ep[1], es[0], es[1]);
    if (info.similar) {
      var ec = aeMatApply(M, ep[0], ep[1]);
      var ew = es[0] * info.scale,
        eh = es[1] * info.scale;
      hint = { type: "ellipse", x: ec[0] - ew / 2, y: ec[1] - eh / 2, width: ew, height: eh, rotation: info.rotation };
    }
  } else if (mn === "ADBE Vector Shape - Star") {
    local = starPoints(p, t);
    hint = starHint(p, M, t);
  } else return null;
  if (reversed) local = reversePoints(local);
  sp = { closed: true, points: transformPoints(local, M) };
  if (hint) sp._hint = hint;
  return sp;
}

function readPaint(p, shape, M, t, st) {
  var mn = p.matchName;
  var info = aeMatInfo(M);
  var blend = aeShapeBlendName(vAt(p.property("ADBE Vector Blend Mode"), t));
  if (mn === "ADBE Vector Graphic - Fill") {
    var c = vAt(p.property("ADBE Vector Fill Color"), t);
    shape.fills.push({ type: "solid", rgb: aeRgb255(c), opacity: vAt(p.property("ADBE Vector Fill Opacity"), t) / 100, blendMode: blend });
  } else if (mn === "ADBE Vector Graphic - Stroke") {
    var sc = vAt(p.property("ADBE Vector Stroke Color"), t);
    shape.strokes.push(strokeRecord(p, { type: "solid", rgb: aeRgb255(sc), opacity: vAt(p.property("ADBE Vector Stroke Opacity"), t) / 100, blendMode: blend }, info, t));
  } else if (mn === "ADBE Vector Graphic - G-Fill") {
    var gf = gradientPaint(p, M, t, blend, st, false);
    if (gf) shape.fills.push(gf);
  } else if (mn === "ADBE Vector Graphic - G-Stroke") {
    var gs = gradientPaint(p, M, t, blend, st, true);
    if (gs) shape.strokes.push(strokeRecord(p, gs, info, t));
  }
}

function strokeRecord(p, paint, info, t) {
  var stroke = {
    paint: paint,
    width: vAt(p.property("ADBE Vector Stroke Width"), t) * info.scale,
    cap: ["butt", "butt", "round", "square"][vAt(p.property("ADBE Vector Stroke Line Cap"), t)] || "butt",
    join: ["miter", "miter", "round", "bevel"][vAt(p.property("ADBE Vector Stroke Line Join"), t)] || "miter",
    miterLimit: vAt(p.property("ADBE Vector Stroke Miter Limit"), t),
    dashes: [],
    dashOffset: 0,
    align: "center",
  };
  var dg = p.property("ADBE Vector Stroke Dashes");
  if (dg) {
    // unused dash slots exist but can't take expressions
    for (var i = 1; i <= dg.numProperties; i++) {
      var d = dg.property(i);
      if (!d.canSetExpression) continue;
      if (d.matchName === "ADBE Vector Stroke Offset") stroke.dashOffset = vAt(d, t) * info.scale;
      else stroke.dashes.push(vAt(d, t) * info.scale);
    }
    if (stroke.dashes.length % 2) stroke.dashes.push(stroke.dashes[stroke.dashes.length - 1]);
  }
  return stroke;
}

// A gradient paint with its geometry in comp coordinates. The stops are filled in later from a rendered
// strip (st.jobs -> renderGradientStrips -> src/gradients.mjs). Highlights, gradient scale/rotation and
// radial gradients under non-uniform scale have no SCHEMA equivalent: the layer is rasterized instead.
function gradientPaint(p, M, t, blend, st, isStroke) {
  var info = aeMatInfo(M);
  var type = vAt(p.property("ADBE Vector Grad Type"), t);
  var s = vAt(p.property("ADBE Vector Grad Start Pt"), t),
    e = vAt(p.property("ADBE Vector Grad End Pt"), t);
  var gscale = p.property("ADBE Vector Grad Scale") ? vAt(p.property("ADBE Vector Grad Scale"), t) : 100;
  var grot = p.property("ADBE Vector Grad Rotation") ? vAt(p.property("ADBE Vector Grad Rotation"), t) : 0;
  if ((gscale instanceof Array ? gscale[0] !== 100 || gscale[1] !== 100 : gscale !== 100) || grot) {
    if (!st.unsupported) st.unsupported = "a scaled or rotated gradient";
    return null;
  }
  var start = aeMatApply(M, s[0], s[1]),
    end;
  if (type === 2) {
    if (Math.abs(vAt(p.property("ADBE Vector Grad HiLite Length"), t)) > 0.01) {
      if (!st.unsupported) st.unsupported = "a radial gradient highlight";
      return null;
    }
    if (!info.similar) {
      if (!st.unsupported) st.unsupported = "a stretched radial gradient";
      return null;
    }
    end = aeMatApply(M, e[0], e[1]);
  } else {
    // Under skew or non-uniform scale the colour bands stay parallel but stop being perpendicular to the
    // mapped vector: rebuild the vector as the normal to the mapped bands.
    var dx = e[0] - s[0],
      dy = e[1] - s[1];
    var ux = M[0] * -dy + M[2] * dx,
      uy = M[1] * -dy + M[3] * dx;
    var len = Math.sqrt(ux * ux + uy * uy);
    var e2 = aeMatApply(M, e[0], e[1]);
    if (len < 1e-9) end = e2;
    else {
      var nx = -uy / len,
        ny = ux / len;
      var proj = (e2[0] - start[0]) * nx + (e2[1] - start[1]) * ny;
      end = [start[0] + nx * proj, start[1] + ny * proj];
    }
  }
  st.gradient = true;
  var opacity = vAt(p.property(isStroke ? "ADBE Vector Stroke Opacity" : "ADBE Vector Fill Opacity"), t) / 100;
  var paint = { type: "gradient", gradient: type === 2 ? "radial" : "linear", start: start, end: end, stops: [], opacity: opacity, blendMode: blend };
  var job = { layer: st.layer, path: aePropPath(p), stroke: isStroke, paint: paint, t: t };
  var colors = p.property("ADBE Vector Grad Colors");
  if (R.aep && colors && !aeAnimated(colors)) {
    try {
      job.aep = { file: R.aep, comp: st.layer.containingComp.id, layer: st.layer.id, path: aepPath(colors) };
    } catch (e) {}
  }
  st.jobs.push(job);
  return paint;
}

// [matchName, how many earlier siblings share it] from the layer down to `prop`: how the saved project names it.
function aepPath(prop) {
  var chain = [];
  var p = prop;
  while (p && p.propertyDepth > 0) {
    var parent = p.parentProperty;
    var n = 0;
    for (var i = 1; parent && i < p.propertyIndex; i++) if (parent.property(i).matchName === p.matchName) n++;
    chain.unshift([p.matchName, n]);
    p = parent;
  }
  return chain;
}

// ---- gradient strips ------------------------------------------------------------------------------
// One scratch comp holds a copy of every measured layer, each stripped down to the one gradient paint,
// laid flat as a horizontal ramp in its own 8 px band (strokes 6 px wide, so nothing bleeds into the next). One render, then src/gradients.mjs samples the
// middle row of each band (pixels STRIP_MARGIN .. STRIP_MARGIN + STRIP_RAMP are t = 0 .. 1).
var STRIP_MARGIN = 8,
  STRIP_RAMP = 1024,
  STRIP_BAND = 8;

function renderGradientStrips() {
  var jobs = R.gradJobs;
  if (!jobs.length) return;
  var W = STRIP_RAMP + 2 * STRIP_MARGIN + 1;
  var tmp = app.project.items.addComp("CreativeLink gradients", W, Math.max(4, STRIP_BAND * jobs.length), 1, 1, R.comp.frameRate);
  var ok = [];
  try {
    for (var i = 0; i < jobs.length; i++) {
      try {
        prepareStrip(jobs[i], tmp, i);
        ok[i] = true;
      } catch (e) {
        creativelinkWarn("Couldn't measure a gradient on \"" + jobs[i].layer.name + "\": " + (e && e.message !== undefined ? e.message + " (line " + e.line + ")" : "error"));
      }
    }
    var file = new File(R.tmpDir + "/ae-gradients-" + ++R.images + ".png");
    var fut = tmp.saveFrameToPng(0, file);
    try {
      if (fut && fut.wait) fut.wait();
    } catch (e2) {}
    var n = 0;
    while (!file.exists && n++ < 400) $.sleep(25);
    var straight = file.exists && aeUnpremultiplyPng(file, R.tmpDir);
    for (var j = 0; j < jobs.length; j++) {
      if (!ok[j] || !file.exists) {
        if (jobs[j].aep) jobs[j].paint.stopsFrom = { aep: jobs[j].aep };
        else jobs[j].paint.stops = [{ at: 0, mid: 0.5, rgb: [255, 255, 255], opacity: 1 }, { at: 1, mid: 0.5, rgb: [0, 0, 0], opacity: 1 }];
        continue;
      }
      jobs[j].paint.stopsFrom = { file: file.fsName, y: j * STRIP_BAND + STRIP_BAND / 2, x0: STRIP_MARGIN, x1: STRIP_MARGIN + STRIP_RAMP, premultiplied: !straight };
      // exact stops from the saved project when it has them; the strip stays as the fallback
      if (jobs[j].aep) jobs[j].paint.stopsFrom.aep = jobs[j].aep;
    }
  } finally {
    try {
      tmp.remove();
    } catch (e3) {}
  }
}

// Set a property to a static value: no keyframes, no expression.
function stripSet(prop, value) {
  if (!prop) return;
  try {
    if (prop.canSetExpression && prop.expressionEnabled) prop.expressionEnabled = false;
  } catch (e) {}
  for (var k = prop.numKeys; k >= 1; k--) prop.removeKey(k);
  var v = prop.value;
  if (v instanceof Array && value instanceof Array && v.length !== value.length) {
    var out = [];
    for (var i = 0; i < v.length; i++) out.push(i < value.length ? value[i] : 0);
    value = out;
  }
  prop.setValue(value);
}

function prepareStrip(job, tmp, band) {
  // Ae 27 refuses to copy a parented layer while an undo group is open: detach it without changing its
  // values (setParentWithJump) for the copy, then reattach.
  var parent = job.layer.parent;
  if (parent) job.layer.setParentWithJump(null);
  try {
    job.layer.copyToComp(tmp);
  } finally {
    if (parent) job.layer.setParentWithJump(parent);
  }
  var c = tmp.layer(1);
  // the strip comp renders at time 0: shift the copy so that is the time the layer was read at
  c.startTime = c.startTime - job.t;
  try {
    c.inPoint = -1;
    c.outPoint = 1;
  } catch (e0) {}
  var flags = ["threeDLayer", "motionBlur", "guideLayer", "solo"];
  for (var f = 0; f < flags.length; f++) {
    try {
      if (c[flags[f]]) c[flags[f]] = false;
    } catch (e1) {}
  }
  try {
    c.parent = null;
  } catch (e2) {}
  try {
    c.blendingMode = BlendingMode.NORMAL;
  } catch (e3) {}
  try {
    if (c.hasTrackMatte) c.removeTrackMatte();
  } catch (e4) {}
  c.enabled = true;
  var fx = c.property("ADBE Effect Parade");
  for (var k = 1; k <= fx.numProperties; k++) {
    try {
      fx.property(k).enabled = false;
    } catch (e5) {}
  }
  var mk = c.property("ADBE Mask Parade");
  for (var m = mk.numProperties; m >= 1; m--) mk.property(m).remove();
  try {
    c.property("ADBE Layer Styles").enabled = false;
  } catch (e6) {}
  var tr = c.property("ADBE Transform Group");
  stripSet(tr.property("ADBE Anchor Point"), [0, 0, 0]);
  if (tr.property("ADBE Position").dimensionsSeparated) {
    stripSet(tr.property("ADBE Position_0"), 0);
    stripSet(tr.property("ADBE Position_1"), band * STRIP_BAND);
  } else stripSet(tr.property("ADBE Position"), [0, band * STRIP_BAND, 0]);
  stripSet(tr.property("ADBE Scale"), [100, 100, 100]);
  stripSet(tr.property("ADBE Rotate Z"), 0);
  stripSet(tr.property("ADBE Opacity"), 100);
  // keep only the target paint and the groups above it; those groups get identity transforms
  var key = job.path.join("/");
  function walk(contents) {
    for (var i = 1; i <= contents.numProperties; i++) {
      var q = contents.property(i);
      var qk = aePropPath(q).join("/");
      if (qk === key) continue;
      if (q.matchName === "ADBE Vector Group" && key.indexOf(qk + "/") === 0) {
        q.enabled = true;
        stripSet(q.property("ADBE Vector Blend Mode"), 1);
        var gt = q.property("ADBE Vector Transform Group");
        stripSet(gt.property("ADBE Vector Anchor"), [0, 0]);
        stripSet(gt.property("ADBE Vector Position"), [0, 0]);
        stripSet(gt.property("ADBE Vector Scale"), [100, 100]);
        stripSet(gt.property("ADBE Vector Skew"), 0);
        stripSet(gt.property("ADBE Vector Rotation"), 0);
        stripSet(gt.property("ADBE Vector Group Opacity"), 100);
        walk(q.property("ADBE Vectors Group"));
      } else {
        try {
          q.enabled = false;
        } catch (e) {}
      }
    }
  }
  walk(c.property("ADBE Root Vectors Group"));
  // flat geometry right above the paint: a rectangle for a fill, a wide horizontal line for a stroke
  var W = STRIP_RAMP + 2 * STRIP_MARGIN + 1;
  var parentPath = job.path.slice(0, job.path.length - 1);
  var idx = job.path[job.path.length - 1];
  var contents = aeResolvePath(c, parentPath);
  if (job.stroke) {
    var g = contents.addProperty("ADBE Vector Shape - Group");
    var sh = new Shape();
    sh.vertices = [[0, STRIP_BAND / 2], [W, STRIP_BAND / 2]];
    sh.inTangents = [[0, 0], [0, 0]];
    sh.outTangents = [[0, 0], [0, 0]];
    sh.closed = false;
    g.property("ADBE Vector Shape").setValue(sh);
    g.moveTo(idx);
  } else {
    var r = contents.addProperty("ADBE Vector Shape - Rect");
    r.property("ADBE Vector Rect Size").setValue([W, STRIP_BAND]);
    r.property("ADBE Vector Rect Position").setValue([W / 2, STRIP_BAND / 2]);
    r.moveTo(idx);
  }
  var target = aeResolvePath(c, parentPath.concat([idx + 1]));
  target.enabled = true;
  stripSet(target.property("ADBE Vector Blend Mode"), 1);
  stripSet(target.property("ADBE Vector Grad Type"), 1);
  // Ae evaluates a gradient at a pixel's corner (measured), so pixel STRIP_MARGIN + i shows t = i / STRIP_RAMP
  stripSet(target.property("ADBE Vector Grad Start Pt"), [STRIP_MARGIN, STRIP_BAND / 2]);
  stripSet(target.property("ADBE Vector Grad End Pt"), [STRIP_MARGIN + STRIP_RAMP, STRIP_BAND / 2]);
  if (job.stroke) {
    stripSet(target.property("ADBE Vector Stroke Opacity"), 100);
    stripSet(target.property("ADBE Vector Stroke Width"), STRIP_BAND - 2);
    stripSet(target.property("ADBE Vector Stroke Line Cap"), 1);
    var dg = target.property("ADBE Vector Stroke Dashes");
    if (dg) for (var d = dg.numProperties; d >= 1; d--) {
      try {
        dg.property(d).remove();
      } catch (e7) {}
    }
    var tp = target.property("ADBE Vector Stroke Taper");
    if (tp) {
      stripSet(tp.property("ADBE Vector Taper Start Length"), 0);
      stripSet(tp.property("ADBE Vector Taper End Length"), 0);
    }
    var wv = target.property("ADBE Vector Stroke Wave");
    if (wv) stripSet(wv.property("ADBE Vector Taper Wave Amount"), 0);
  } else stripSet(target.property("ADBE Vector Fill Opacity"), 100);
}

// ---- text --------------------------------------------------------------------------------------

function capsName(v) {
  try {
    if (v == FontCapsOption.FONT_ALL_CAPS) return "allCaps";
    if (v == FontCapsOption.FONT_SMALL_CAPS || v == FontCapsOption.FONT_ALL_SMALL_CAPS) return "smallCaps";
  } catch (e) {}
  return "normal";
}

function baselineName(v) {
  try {
    if (v == FontBaselineOption.FONT_FAUXED_SUPERSCRIPT) return "superscript";
    if (v == FontBaselineOption.FONT_FAUXED_SUBSCRIPT) return "subscript";
  } catch (e) {}
  return "normal";
}

function alignName(j) {
  if (j == ParagraphJustification.CENTER_JUSTIFY) return "center";
  if (j == ParagraphJustification.RIGHT_JUSTIFY) return "right";
  if (j == ParagraphJustification.FULL_JUSTIFY_LASTLINE_LEFT) return "justifyLeft";
  if (j == ParagraphJustification.FULL_JUSTIFY_LASTLINE_CENTER) return "justifyCenter";
  if (j == ParagraphJustification.FULL_JUSTIFY_LASTLINE_RIGHT) return "justifyRight";
  if (j == ParagraphJustification.FULL_JUSTIFY_LASTLINE_FULL) return "justifyAll";
  return "left";
}

// whole: o is the whole TextDocument (its `kerning` isn't a character's).
function runStyle(o, s, whole) {
  var r = {
    font: o.font,
    size: o.fontSize * s,
    rgb: o.applyFill ? aeRgb255(o.fillColor) : [0, 0, 0],
    opacity: o.applyFill ? 1 : 0,
    tracking: o.tracking,
    leading: o.autoLeading ? null : o.leading * s,
    baselineShift: o.baselineShift * s,
    hScale: Math.round(o.horizontalScale * 10000) / 100,
    vScale: Math.round(o.verticalScale * 10000) / 100,
    caps: "normal",
    baseline: "normal",
  };
  try {
    r.family = o.fontFamily;
    r.style = o.fontStyle;
  } catch (e) {}
  // variable-font instances have generated names ("Inter_650.000wght_0ital"); designVector is Ae 24.0+
  var axes = creativelinkFontAxes(r.font);
  if (axes) {
    r.axes = axes;
    try {
      var dv = o.fontObject.designVector;
      if (dv && dv.length) {
        r.axisVector = [];
        for (var k = 0; k < dv.length; k++) r.axisVector.push(Math.round(dv[k] * 1000) / 1000);
      }
    } catch (e4) {}
  }
  try {
    r.caps = capsName(o.fontCapsOption);
    if (o.allCaps) r.caps = "allCaps";
    else if (o.smallCaps) r.caps = "smallCaps";
  } catch (e2) {}
  try {
    r.baseline = baselineName(o.fontBaselineOption);
    if (o.superscript) r.baseline = "superscript";
    else if (o.subscript) r.baseline = "subscript";
  } catch (e3) {}
  try {
    if (o.applyStroke && o.strokeWidth > 0) r.stroke = { rgb: aeRgb255(o.strokeColor), opacity: 1, width: o.strokeWidth * s, overFill: !!o.strokeOverFill };
  } catch (e5) {}
  try {
    var ak = o.autoKernType;
    if (ak == AutoKernType.OPTICAL_KERN) r.kerning = "optical";
    else if (ak == AutoKernType.NO_AUTO_KERN) r.kerning = "none";
  } catch (e6) {}
  // a character range's kerning is the space after its character (measured: see setKerns in ae-build.jsx)
  if (!whole) {
    try {
      var kv = o.kerning;
      if (typeof kv === "number" && kv) r.kern = kv;
    } catch (e7) {}
  }
  return r;
}

function readRuns(td, s, text) {
  var first = runStyle(td, s, true);
  first.from = 0;
  first.to = text.length;
  if (typeof td.characterRange !== "function" || text.length > 4000 || text.length < 2) return [first];
  var runs = [];
  var prevKey = null;
  for (var i = 0; i < text.length; i++) {
    var st;
    try {
      st = runStyle(td.characterRange(i, i + 1), s);
    } catch (e) {
      return [first];
    }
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

function readText(L, t, M, info) {
  var tp = L.property("ADBE Text Properties");
  var anim = tp.property("ADBE Text Animators");
  if (anim && anim.numProperties > 0) return "raster";
  var po = tp.property("ADBE Text Path Options");
  var pathIndex = po && po.property("ADBE Text Path") ? vAt(po.property("ADBE Text Path"), t) : 0;
  if (pathIndex > 0 && !R.textOnPath) return "raster";
  if (!info.similar) return "raster";
  var td = vAt(tp.property("ADBE Text Document"), t);
  var text = String(td.text).replace(/\u0003/g, "\r");
  if (!text.length) return null;
  var node = baseNode(L, "text", t);
  var tid = aeNote(L, "id"); // a component's text layer (jsx/ae-build.jsx buildPrecomp)
  if (tid !== null) node.id = String(tid);
  node.text = text;
  node.runs = restoreSubstitutes(L, readRuns(td, info.scale, text), text);
  node.align = alignName(td.justification);
  try {
    if (td.direction == ParagraphDirection.DIRECTION_RIGHT_TO_LEFT) node.direction = "rtl";
  } catch (e) {}
  node.rotation = info.rotation;
  if (pathIndex > 0) {
    var pf = pathFrame(L, po, pathIndex, M, info, t, node.align);
    if (!pf) return "raster";
    node.frame = pf;
    node.rotation = 0;
  } else if (td.boxText) {
    var bp = td.boxTextPos,
      bs = td.boxTextSize;
    var c = aeMatApply(M, bp[0] + bs[0] / 2, bp[1] + bs[1] / 2);
    var w = bs[0] * info.scale,
      h = bs[1] * info.scale;
    node.frame = { type: "area", x: c[0] - w / 2, y: c[1] - h / 2, width: w, height: h };
  } else {
    var o = aeMatApply(M, 0, 0);
    node.frame = { type: "point", x: o[0], y: o[1] };
  }
  return node;
}

// A group's blend mode and effects that its null couldn't hold (noted by jsx/ae-build.jsx buildGroup).
function groupNote(L, node) {
  var keep = aeNote(L, "group");
  if (!keep) return;
  if (keep.blendMode) node.blendMode = keep.blendMode;
  if (keep.effects && keep.effects.length) node.effects = keep.effects;
}

// Runs that still show the substitute jsx/ae-build.jsx noted in the layer comment get the font they asked
// for back (see rememberSubstitutes there).
function restoreSubstitutes(L, runs, text) {
  var data = aeNote(L, "font substitutes");
  if (!data || data.text !== text.length || !data.runs) return runs;
  for (var i = 0; i < runs.length; i++) {
    var r = runs[i];
    for (var k = 0; k < data.runs.length; k++) {
      var s = data.runs[k];
      if (r.from >= s[0] && r.to <= s[1] && r.font === s[5]) {
        r.font = s[2];
        if (s[3]) r.family = s[3];
        if (s[4]) r.style = s[4];
      }
    }
  }
  return runs;
}

// Text on a path: the mask's path in comp coordinates (reversed if Reverse Path is on, which is how the
// text reads) and the brackets from the margins (see textOnPath in jsx/ae-build.jsx for the semantics).
function pathFrame(L, po, index, M, info, t, align) {
  if (vAt(po.property("ADBE Text Force Align Path"), t) || !vAt(po.property("ADBE Text Perpendicular To Path"), t)) return null;
  var mask = L.property("ADBE Mask Parade").property(index);
  if (!mask) return null;
  var sp = shapeToSubpath(vAt(mask.property("ADBE Mask Shape"), t), M);
  if (sp.points.length < 2) return null;
  if (vAt(po.property("ADBE Text Reverse Path"), t)) sp = creativelinkReverseSubpath(sp);
  sp.op = "add";
  var len = creativelinkPathLength(sp);
  var first = vAt(po.property("ADBE Text First Margin"), t) * info.scale,
    last = vAt(po.property("ADBE Text Last Margin"), t) * info.scale;
  var s, e;
  if (align === "center" || align === "justifyCenter") {
    var c = len / 2 + first + last;
    s = c <= len / 2 ? 0 : 2 * c - len;
    e = c <= len / 2 ? 2 * c : len;
  } else {
    s = first;
    e = len + last;
  }
  s = Math.max(0, Math.min(len, s));
  e = Math.max(s, Math.min(len, e));
  return { type: "path", path: sp, start: s, end: e };
}

// ---- solids and precomps ------------------------------------------------------------------------

function readSolid(L, t, M, info) {
  var w = L.source.width,
    h = L.source.height;
  var node = baseNode(L, "shape", t);
  node.subpaths = [{ closed: true, op: "add", points: transformPoints(rectPoints(w / 2, h / 2, w, h, 0), M) }];
  node.fills = [{ type: "solid", rgb: aeRgb255(L.source.mainSource.color), opacity: 1, blendMode: "normal" }];
  node.strokes = [];
  if (info.similar) {
    var c = aeMatApply(M, w / 2, h / 2);
    node.hint = { type: "rect", x: c[0] - (w * info.scale) / 2, y: c[1] - (h * info.scale) / 2, width: w * info.scale, height: h * info.scale, radius: [0, 0, 0, 0], rotation: info.rotation };
  }
  return node;
}

// A precomp placed without rotation or scale becomes a comp node; its layers are read in its own space.
function readPrecomp(L, t, M, info) {
  if (!info.similar || Math.abs(info.rotation) > 1e-6 || Math.abs(info.scale - 1) > 1e-6) return "raster";
  if (L.timeRemapEnabled) return "raster";
  var src = L.source;
  var o = aeMatApply(M, 0, 0);
  var node = baseNode(L, "comp", t);
  node.x = o[0];
  node.y = o[1];
  node.width = src.width;
  node.height = src.height;
  node.background = null;
  node.children = [];
  var lt = (t - L.startTime) * (L.stretch ? 100 / L.stretch : 1);
  for (var i = src.numLayers; i >= 1; i--) {
    var c = src.layer(i);
    if (isMatte(c)) continue;
    var n = readLayer(c, src, lt);
    if (!n) continue;
    if (n._isMatte && node.children.length) {
      var last = node.children[node.children.length - 1];
      if (last._isMatte && last._wrap && last._matteKey === n._matteKey) {
        for (var q = 0; q < n.children.length; q++) last.children.push(n.children[q]);
        continue;
      }
    }
    // the builder's "<comp> background" layer (a comp-sized solid rect at the bottom) -> background
    if (!node.children.length && i === src.numLayers && isBackground(n, src)) {
      node.background = n.fills[0];
      continue;
    }
    if (n._unwrap && !n.mask && !n.matte) for (var u = 0; u < n.children.length; u++) node.children.push(n.children[u]);
    else node.children.push(n);
  }
  componentOf(L, src, lt, node);
  return node;
}

// A component precomp (noted by jsx/ae-build.jsx): SCHEMA comp `component`, and the instance's Essential
// Properties that differ from the component's text as `overrides`.
function componentOf(L, src, lt, node) {
  var cn = aeNote(src, "component");
  if (!cn || !cn.main) return;
  node.component = { main: String(cn.main), name: cn.name || src.name };
  var ov = null;
  try {
    ov = L.property("ADBE Layer Overrides");
  } catch (e) {}
  var list = [];
  for (var i = 1; ov && i <= ov.numProperties; i++) {
    try {
      var p = ov.property(i);
      var sp = p.essentialPropertySource;
      if (!sp || sp.matchName !== "ADBE Text Document") continue;
      var sl = sp.propertyGroup(sp.propertyDepth);
      var id = aeNote(sl, "id");
      if (id === null) continue;
      var mine = String(vAt(p, R.time).text),
        base = String(vAt(sp, lt).text);
      if (mine !== base) list.push({ id: String(id), text: mine.replace(/\u0003/g, "\r") });
    } catch (e2) {}
  }
  if (list.length) node.overrides = list;
}

function isBackground(n, comp) {
  if (n.kind !== "shape" || !/ background$/.test(n.name || "")) return false;
  if (n.fills.length !== 1 || n.strokes.length || n.effects || (n.opacity !== undefined && n.opacity !== 1)) return false;
  var b = creativelinkPathBounds(n.subpaths);
  return n.subpaths.length === 1 && Math.abs(b[0]) < 0.5 && Math.abs(b[1]) < 0.5 && Math.abs(b[2] - comp.width) < 0.5 && Math.abs(b[3] - comp.height) < 0.5;
}

// ---- raster -----------------------------------------------------------------------------------------

// Comp-space bounds of a layer at time t (sourceRectAtTime through the full transform chain), padded
// for effects and layer styles, which sourceRectAtTime doesn't include.
function layerCompBounds(L, t) {
  var r = L.sourceRectAtTime(t, true);
  var M = layerMatrix(L, t);
  var cs = [aeMatApply(M, r.left, r.top), aeMatApply(M, r.left + r.width, r.top), aeMatApply(M, r.left + r.width, r.top + r.height), aeMatApply(M, r.left, r.top + r.height)];
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  for (var i = 0; i < 4; i++) {
    b[0] = Math.min(b[0], cs[i][0]);
    b[1] = Math.min(b[1], cs[i][1]);
    b[2] = Math.max(b[2], cs[i][0]);
    b[3] = Math.max(b[3], cs[i][1]);
  }
  var pad = 0;
  var parade = L.property("ADBE Effect Parade");
  if (parade && parade.numProperties) pad = Math.max(pad, 0.25 * Math.max(b[2] - b[0], b[3] - b[1]) + 32);
  try {
    if (L.property("ADBE Layer Styles").enabled) pad = Math.max(pad, 64);
  } catch (e) {}
  if (is3D(L)) pad = Math.max(pad, 0.5 * Math.max(b[2] - b[0], b[3] - b[1]));
  return [Math.floor(b[0] - pad), Math.floor(b[1] - pad), Math.ceil(b[2] + pad), Math.ceil(b[3] + pad)];
}

function rasterLayer(L, comp, t) {
  var b;
  try {
    b = layerCompBounds(L, t);
  } catch (e) {
    b = [0, 0, comp.width, comp.height];
  }
  if (is3D(L)) b = [0, 0, comp.width, comp.height]; // camera-dependent: render the comp frame
  if (!(b[2] > b[0] && b[3] > b[1])) return null;
  var s = R.scale;
  var W = Math.ceil((b[2] - b[0]) * s),
    H = Math.ceil((b[3] - b[1]) * s);
  if (W > 30000 || H > 30000) {
    s = Math.min(30000 / (b[2] - b[0]), 30000 / (b[3] - b[1]));
    W = Math.min(30000, Math.ceil((b[2] - b[0]) * s));
    H = Math.min(30000, Math.ceil((b[3] - b[1]) * s));
    warnOnce("bigraster", "Raster scale was reduced to fit After Effects' 30000 px comp limit.");
  }
  W = Math.max(4, W);
  H = Math.max(4, H);
  var file = new File(R.tmpDir + "/ae-" + ++R.images + ".png");
  renderLayerPng(L, comp, t, b[0], b[1], s, W, H, file);
  if (!file.exists) {
    creativelinkWarn('Rendering "' + L.name + '" failed; skipped.');
    return null;
  }
  return {
    kind: "image",
    name: L.name,
    opacity: 1, // opacity and effects are in the pixels
    blendMode: aeLayerBlendName(L.blendingMode),
    file: file.fsName,
    x: b[0],
    y: b[1],
    width: W / s,
    height: H / s,
    rotation: 0,
  };
}

// Nest the comp in a scratch comp sized to the bounds, scaled by s with collapsed transformations
// (vectors and text re-rasterize at the target size), solo the layer by switching every other layer
// off, and render one frame. All switches are restored and the scratch comp removed.
function renderLayerPng(L, comp, t, x0, y0, s, W, H, file) {
  var states = [];
  for (var i = 1; i <= comp.numLayers; i++) {
    var o = comp.layer(i);
    var st = { layer: o, enabled: o.enabled, solo: false };
    try {
      st.solo = o.solo;
    } catch (e) {}
    states.push(st);
  }
  var tmp = null;
  try {
    for (var j = 0; j < states.length; j++) {
      var lay = states[j].layer;
      if (states[j].solo) {
        try {
          lay.solo = false;
        } catch (e2) {}
      }
      if (lay.index !== L.index && states[j].enabled) {
        try {
          lay.enabled = false;
        } catch (e3) {}
      }
    }
    if (!L.enabled) L.enabled = true;
    tmp = app.project.items.addComp("CreativeLink raster", W, H, 1, Math.max(comp.duration, t + 1), comp.frameRate);
    var nest = tmp.layers.add(comp);
    nest.collapseTransformation = true;
    var tr = nest.property("ADBE Transform Group");
    tr.property("ADBE Anchor Point").setValue([0, 0]);
    tr.property("ADBE Position").setValue([-x0 * s, -y0 * s]);
    tr.property("ADBE Scale").setValue([s * 100, s * 100]);
    nest.startTime = 0;
    aeRenderPng(tmp, t, file, R.tmpDir);
  } finally {
    for (var k = 0; k < states.length; k++) {
      try {
        if (states[k].layer.enabled !== states[k].enabled) states[k].layer.enabled = states[k].enabled;
      } catch (e5) {}
      try {
        if (states[k].solo) states[k].layer.solo = true;
      } catch (e6) {}
    }
    if (tmp) {
      try {
        tmp.remove();
      } catch (e7) {}
    }
  }
}
