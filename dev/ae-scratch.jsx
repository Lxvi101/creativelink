// Test helper for After Effects (dev/ae-roundtrip.mjs). Never saves anything.
// args.action:
//   "snapshot"  -> ids of every project item (to know what a test created)
//   "comp"      -> new comp { name, width, height } opened in the viewer; returns its id
//   "selectAll" -> select every layer of comp { id } and open it in the viewer
//   "render"    -> render comp { id } at its current time to args.png (straight alpha)
//   "layers"    -> describe the layers of comp { id }
//   "cleanup"   -> remove every project item whose id isn't in args.keep
//   "close"     -> close the project without saving (only for a project the test created)

function findItem(id) {
  for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).id === id) return app.project.item(i);
  return null;
}

function main(args) {
  var a = args.action;
  if (a === "close") {
    app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
    return { closed: true };
  }
  if (!app.project) app.newProject();
  if (a === "snapshot") {
    var ids = [];
    for (var i = 1; i <= app.project.numItems; i++) ids.push(app.project.item(i).id);
    return { ids: ids, saved: !!app.project.file, version: app.version };
  }
  if (a === "comp") {
    var c = app.project.items.addComp(args.name || "CreativeLink test", args.width || 600, args.height || 400, 1, 10, 30);
    c.openInViewer();
    return { id: c.id, name: c.name };
  }
  var comp = findItem(args.id);
  if (a === "selectAll") {
    comp.openInViewer();
    for (var j = 1; j <= comp.numLayers; j++) comp.layer(j).selected = true;
    return { selected: comp.selectedLayers.length };
  }
  if (a === "render") {
    var f = new File(args.png);
    aeRenderPng(comp, comp.time, f, args.tmpDir);
    return { png: f.fsName, exists: f.exists };
  }
  if (a === "layers") {
    var out = [];
    for (var k = 1; k <= comp.numLayers; k++) {
      var L = comp.layer(k);
      out.push({
        index: k,
        name: L.name,
        parent: L.parent ? L.parent.name : null,
        matte: L.hasTrackMatte && L.trackMatteLayer ? L.trackMatteLayer.name : null,
        enabled: L.enabled,
        opacity: L.property("ADBE Transform Group").property("ADBE Opacity").value,
        blend: aeLayerBlendName(L.blendingMode),
      });
    }
    return { layers: out };
  }
  if (a === "cleanup") {
    var keep = {};
    for (var q = 0; q < (args.keep || []).length; q++) keep[args.keep[q]] = true;
    var removed = 0;
    // comps first (they reference footage), then footage, then folders
    var passes = [CompItem, FootageItem, FolderItem];
    for (var p = 0; p < passes.length; p++) {
      for (var r = app.project.numItems; r >= 1; r--) {
        var it = app.project.item(r);
        if (keep[it.id] || !(it instanceof passes[p])) continue;
        try {
          it.remove();
          removed++;
        } catch (e) {}
      }
    }
    return { removed: removed, left: app.project.numItems };
  }
  return creativelinkError("SCRIPT_ERROR", "unknown action " + a);
}
