// After Effects group tools: args.tool is
//   "precomp" - the selected layers and every layer parented below them go into a precomp trimmed to their
//               bounds; a lone group layer's animation moves onto the precomp layer; matte and parent are kept
//   "decomp"  - each selected precomp layer is replaced by its layers, in place, under a group null that takes
//               over the precomp layer's transform and animation
//   "toggle"  - switches group layers on or off (the opposite of the bottom-most one)
//   "delete"  - removes unlocked group layers; their children keep where they are
// Group layers are the nulls CreativeLink makes for groups (split mode) and shape layers whose first
// content is a "Bounds" rectangle (aeIsGroupLayer in jsx/lib/ae.jsx). Toggle and Delete act on the selected
// group layers, or on all of the comp's when none is selected. One undo step; returns { summary }.
// args.collapse (else the builder's last setting) collapses transformations on the new precomp layer.

function main(args) {
  if (!app.project) return creativelinkError("NO_DOCUMENT", "Open an After Effects project first.");
  var comp = aeActiveComp();
  if (!comp) return creativelinkError("NO_DOCUMENT", "Open a composition in After Effects first.");
  var tool = String(args.tool || "").toLowerCase();
  var labels = { precomp: "Precomp group layers", decomp: "Decompose group layers", toggle: "Toggle group layers", "delete": "Delete group layers" };
  if (!labels[tool]) return creativelinkError("BAD_ARGS", 'Unknown tool "' + args.tool + '" (precomp, decomp, toggle, delete).');
  app.beginUndoGroup("CreativeLink: " + labels[tool]);
  try {
    if (tool === "precomp") return precompTool(comp, collapseSetting(args));
    if (tool === "decomp") return decompTool(comp);
    if (tool === "toggle") return toggleTool(comp);
    return deleteTool(comp);
  } finally {
    app.endUndoGroup();
  }
}

function collapseSetting(args) {
  if (typeof args.collapse === "boolean") return args.collapse;
  try {
    if (app.settings.haveSetting("CreativeLink", "collapse")) return app.settings.getSetting("CreativeLink", "collapse") === "1";
  } catch (e) {}
  return false;
}

function errorText(e) {
  try {
    return e && e.message !== undefined ? String(e.message) : String(e);
  } catch (x) {
    return "error";
  }
}

function plural(n, word) {
  return n + " " + word + (n === 1 ? "" : "s");
}

// ---- precomp ---------------------------------------------------------------------------------------

function precompTool(comp, collapse) {
  var sel = comp.selectedLayers;
  if (!sel.length) return creativelinkError("NO_SELECTION", "Select the layers to precompose in After Effects first.");
  var inSet = {},
    list = [];
  function add(L) {
    if (inSet[L.index]) return;
    inSet[L.index] = true;
    list.push(L);
  }
  for (var i = 0; i < sel.length; i++) {
    add(sel[i]);
    var d = aeDescendants(comp, sel[i]);
    for (var k = 0; k < d.length; k++) add(d[k]);
  }
  var single = sel.length === 1 ? sel[0] : null;
  // mattes of the moved layers move with them (a lone selected layer's own matte stays outside, see below)
  for (var m = 0; m < list.length; m++) {
    try {
      if (list[m] !== single && list[m].hasTrackMatte && list[m].trackMatteLayer && !inSet[list[m].trackMatteLayer.index]) add(list[m].trackMatteLayer);
    } catch (e0) {}
  }
  var name = single ? single.name : "";
  if (!single) {
    var names = [];
    for (var n = 0; n < sel.length; n++) names.push(sel[n].name);
    name = names.join(", ").substr(0, 30);
  }
  // a lone layer's track matte stays outside, on the precomp layer
  var matte = null,
    matteType = null;
  if (single) {
    try {
      if (single.hasTrackMatte && single.trackMatteLayer && !inSet[single.trackMatteLayer.index]) {
        matte = single.trackMatteLayer;
        matteType = single.trackMatteType;
      }
    } catch (e1) {}
  }
  // layers hanging off something outside: detach keeping their look; the precomp layer is attached instead
  var parent = null;
  for (var q = 0; q < list.length; q++) {
    var pl = list[q].parent;
    if (pl && !inSet[pl.index]) {
      if (!parent) parent = pl;
      var lk = list[q].locked;
      if (lk) list[q].locked = false;
      list[q].parent = null;
      if (lk) list[q].locked = true;
    }
  }
  var t0 = Infinity,
    t1 = -Infinity;
  for (var r = 0; r < list.length; r++) {
    t0 = Math.min(t0, list[r].inPoint);
    t1 = Math.max(t1, list[r].outPoint);
  }
  var label = single ? single.label : null;
  var group = single && aeIsGroupLayer(single);
  var indices = [];
  for (var s = 0; s < list.length; s++) indices.push(list[s].index);
  indices.sort(function (a, b) {
    return a - b;
  });
  var pc = comp.layers.precompose(indices, uniqueName(name || "Precomp"), true);
  try {
    pc.parentFolder = aeFolder("CreativeLink");
  } catch (e2) {}
  var P = null;
  for (var f = 1; f <= comp.numLayers; f++) {
    if (comp.layer(f).source === pc) {
      P = comp.layer(f);
      break;
    }
  }
  if (!P) return creativelinkError("SCRIPT_ERROR", "After Effects didn't place the precomp.");
  P.name = name || pc.name;
  if (label !== null) {
    try {
      P.label = label;
    } catch (e3) {}
  }
  var lt = comp.time - P.startTime;
  var warns = trimPrecomp(P, pc, group, lt);
  try {
    if (t1 > t0) {
      P.inPoint = t0;
      P.outPoint = t1;
    }
  } catch (e4) {}
  if (parent) P.parent = parent;
  if (matte) {
    try {
      P.setTrackMatte(matte, matteType);
    } catch (e5) {}
  }
  if (collapse) {
    try {
      P.collapseTransformation = true;
    } catch (e6) {}
  }
  aeDeselectAll(comp);
  P.selected = true;
  for (var w = 0; w < warns.length; w++) creativelinkWarn(warns[w]);
  return { summary: 'Precomposed ' + plural(list.length, "layer") + ' into "' + pc.name + '" (' + pc.width + " x " + pc.height + ")" };
}

function uniqueName(base) {
  var names = {};
  for (var i = 1; i <= app.project.numItems; i++) names[app.project.item(i).name] = true;
  if (!names[base]) return base;
  for (var n = 2; n < 10000; n++) if (!names[base + " " + n]) return base + " " + n;
  return base;
}

// Fits the new precomp (still the size of the parent comp, its layer an identity placement) to its content.
// A lone group layer that is animated first hands its position, rotation and scale animation to the precomp
// layer (it is then still at the comp centre), so the trimmed comp doesn't cut the motion off. Group
// layers with a "Bounds" rectangle give the size; otherwise the content's bounds at the current time do (effects and layer
// styles aren't measured).
function trimPrecomp(P, pc, group, lt) {
  var warns = [];
  var c = [pc.width / 2, pc.height / 2];
  var roots = [];
  for (var i = 1; i <= pc.numLayers; i++) if (!pc.layer(i).parent) roots.push(pc.layer(i));
  var G = group && roots.length === 1 && aeIsGroupLayer(roots[0]) ? roots[0] : null;
  var hoisted = false;
  if (G) {
    var gt = G.property("ADBE Transform Group");
    var anim = aeAnimated(gt.property("ADBE Position")) || aeAnimated(gt.property("ADBE Rotate Z")) || aeAnimated(gt.property("ADBE Scale"));
    if (gt.property("ADBE Position").dimensionsSeparated) anim = anim || aeAnimated(gt.property("ADBE Position_0")) || aeAnimated(gt.property("ADBE Position_1"));
    if (anim) {
      // P(t) = T(pos_G(t)) R_G(t) S_G(t) T(-c) and G static at c: the same picture
      aeCopyTransform(G, P, null, false);
      aeSet(P.property("ADBE Transform Group"), "ADBE Anchor Point", c);
      var lock = G.locked;
      if (lock) G.locked = false;
      var tg = G.property("ADBE Transform Group");
      clearAnimation(tg.property("ADBE Rotate Z"), 0);
      clearAnimation(tg.property("ADBE Scale"), [100, 100, 100]);
      if (tg.property("ADBE Position").dimensionsSeparated) {
        clearAnimation(tg.property("ADBE Position_0"), c[0]);
        clearAnimation(tg.property("ADBE Position_1"), c[1]);
      } else clearAnimation(tg.property("ADBE Position"), c);
      if (lock) G.locked = true;
      hoisted = true;
    }
  }
  var b = null;
  var bounds = G ? aeBoundsRect(G) : null;
  if (bounds) {
    var sz = bounds.property("ADBE Vector Rect Size").valueAtTime(lt, false);
    var rp = bounds.property("ADBE Vector Rect Position").valueAtTime(lt, false);
    var M = aeLayerMatrix(G, lt);
    var cs = [aeMatApply(M, rp[0] - sz[0] / 2, rp[1] - sz[1] / 2), aeMatApply(M, rp[0] + sz[0] / 2, rp[1] - sz[1] / 2), aeMatApply(M, rp[0] + sz[0] / 2, rp[1] + sz[1] / 2), aeMatApply(M, rp[0] - sz[0] / 2, rp[1] + sz[1] / 2)];
    for (var k = 0; k < 4; k++) b = aeUnionBounds(b, [cs[k][0], cs[k][1], cs[k][0], cs[k][1]]);
  } else {
    var fx = false;
    for (var j = 1; j <= pc.numLayers; j++) {
      var L = pc.layer(j);
      if (L.nullLayer || L.guideLayer || L.adjustmentLayer || L instanceof CameraLayer || L instanceof LightLayer) continue;
      if (!L.enabled && !L.isTrackMatte) continue;
      if (L.isTrackMatte) continue; // what it clips is measured instead
      b = aeUnionBounds(b, aeLayerBounds(L, lt));
      try {
        if (L.property("ADBE Effect Parade").numProperties || (L.property("ADBE Layer Styles") && L.property("ADBE Layer Styles").enabled)) fx = true;
      } catch (e) {}
    }
    if (fx) warns.push("Effects and layer styles aren't measured; the precomp was trimmed to the layers' content.");
  }
  if (!b || !isFinite(b[0])) {
    warns.push("Nothing to measure; the precomp keeps the comp's size.");
    return warns;
  }
  var x0 = Math.floor(b[0]),
    y0 = Math.floor(b[1]);
  var w = Math.max(4, Math.ceil(b[2]) - x0),
    h = Math.max(4, Math.ceil(b[3]) - y0);
  for (var r = 0; r < roots.length; r++) {
    var lk = roots[r].locked;
    if (lk) roots[r].locked = false;
    if (!aeOffsetPosition(roots[r], -x0, -y0)) warns.push('"' + roots[r].name + '" has a position expression; check its place in the precomp.');
    if (lk) roots[r].locked = true;
  }
  pc.width = w;
  pc.height = h;
  var tr = P.property("ADBE Transform Group");
  if (hoisted) aeSet(tr, "ADBE Anchor Point", [c[0] - x0, c[1] - y0]);
  else {
    aeSet(tr, "ADBE Anchor Point", [w / 2, h / 2]);
    var pos = tr.property("ADBE Position");
    if (pos.dimensionsSeparated) {
      aeSet(tr, "ADBE Position_0", x0 + w / 2);
      aeSet(tr, "ADBE Position_1", y0 + h / 2);
    } else aeSet(tr, "ADBE Position", [x0 + w / 2, y0 + h / 2]);
  }
  return warns;
}

function clearAnimation(p, v) {
  for (var k = p.numKeys; k >= 1; k--) p.removeKey(k);
  try {
    if (p.expression) p.expression = "";
  } catch (e) {}
  var cur = p.value;
  if (cur instanceof Array && v instanceof Array && cur.length !== v.length) {
    var out = [];
    for (var i = 0; i < cur.length; i++) out.push(i < v.length ? v[i] : cur[i]);
    v = out;
  }
  p.setValue(v);
}

// ---- decomp ----------------------------------------------------------------------------------------

function decompTool(comp) {
  var sel = comp.selectedLayers;
  var targets = [];
  for (var i = 0; i < sel.length; i++) if (sel[i] instanceof AVLayer && sel[i].source instanceof CompItem) targets.push(sel[i]);
  if (!targets.length) return creativelinkError("NO_SELECTION", "Select precomp layers to decompose in After Effects first.");
  var made = [],
    names = [];
  for (var t = 0; t < targets.length; t++) {
    var P = targets[t];
    var lock = P.locked;
    if (lock) {
      creativelinkWarn('"' + P.name + '" is locked; skipped.');
      continue;
    }
    names.push(P.name);
    var res = aeDecompose(P, { preserveSource: false, warn: creativelinkWarn });
    if (res) for (var k = 0; k < res.layers.length; k++) made.push(res.layers[k]);
  }
  aeDeselectAll(comp);
  for (var s = 0; s < made.length; s++) {
    try {
      made[s].selected = true;
    } catch (e) {}
  }
  return { summary: "Decomposed " + (names.length === 1 ? '"' + names[0] + '"' : plural(names.length, "precomp")) + " into " + plural(made.length - names.length, "layer") };
}

// ---- toggle / delete ---------------------------------------------------------------------------------

function groupLayers(comp) {
  var sel = comp.selectedLayers,
    out = [];
  for (var i = 0; i < sel.length; i++) if (aeIsGroupLayer(sel[i])) out.push(sel[i]);
  if (out.length) return out;
  for (var j = 1; j <= comp.numLayers; j++) if (aeIsGroupLayer(comp.layer(j))) out.push(comp.layer(j));
  return out;
}

function toggleTool(comp) {
  var gs = groupLayers(comp);
  if (!gs.length) return creativelinkError("NO_SELECTION", "This comp has no group layers.");
  var bottom = gs[0];
  for (var i = 1; i < gs.length; i++) if (gs[i].index > bottom.index) bottom = gs[i];
  var on = !bottom.enabled;
  for (var k = 0; k < gs.length; k++) {
    var lk = gs[k].locked;
    try {
      if (lk) gs[k].locked = false;
      gs[k].enabled = on;
      if (lk) gs[k].locked = true;
    } catch (e) {}
  }
  return { summary: "Switched " + plural(gs.length, "group layer") + (on ? " on" : " off") };
}

function deleteTool(comp) {
  var gs = groupLayers(comp);
  if (!gs.length) return creativelinkError("NO_SELECTION", "This comp has no group layers.");
  var removed = 0,
    locked = 0;
  // top to bottom, so a nested group's children follow its parent group first
  gs.sort(function (a, b) {
    return a.index - b.index;
  });
  for (var i = 0; i < gs.length; i++) {
    var G = gs[i];
    if (G.locked) {
      locked++;
      continue;
    }
    var gt = G.property("ADBE Transform Group");
    if (aeAnimated(gt.property("ADBE Position")) || aeAnimated(gt.property("ADBE Rotate Z")) || aeAnimated(gt.property("ADBE Scale"))) {
      creativelinkWarn('"' + G.name + '" was animated; its children keep where they are now.');
    }
    for (var j = 1; j <= comp.numLayers; j++) {
      var c = comp.layer(j);
      if (!c.parent || c.parent.index !== G.index) continue;
      var lk = c.locked;
      if (lk) c.locked = false;
      c.parent = G.parent; // keeps the child's look
      if (lk) c.locked = true;
    }
    G.remove();
    removed++;
  }
  var msg = "Deleted " + plural(removed, "group layer");
  if (locked) msg += " (" + locked + " locked, kept)";
  return { summary: msg };
}
