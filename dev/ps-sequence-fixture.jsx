// Frame-animation fixture: a 200x200 px document with a group "Anim" holding a red and a blue square, and a
// 3-frame animation (red, blue, both) at 0.1 s per frame. Selects the group.
function solid(doc, name, x, y, rgb) {
  var l = doc.artLayers.add();
  l.name = name;
  doc.selection.select([[x, y], [x + 80, y], [x + 80, y + 80], [x, y + 80]]);
  var c = new SolidColor();
  c.rgb.red = rgb[0];
  c.rgb.green = rgb[1];
  c.rgb.blue = rgb[2];
  doc.selection.fill(c);
  doc.selection.deselect();
  return l;
}
function frameDelay(seconds) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putEnumerated(sID("animationFrameClass"), cID("Ordn"), cID("Trgt"));
  d.putReference(cID("null"), r);
  var t = new ActionDescriptor();
  t.putDouble(sID("animationFrameDelay"), seconds);
  d.putObject(cID("T   "), sID("animationFrameClass"), t);
  executeAction(cID("setd"), d, DialogModes.NO);
}
function duplicateFrame() {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putEnumerated(sID("animationFrameClass"), cID("Ordn"), cID("Trgt"));
  d.putReference(cID("null"), r);
  executeAction(cID("Dplc"), d, DialogModes.NO);
}
function main(args) {
  app.preferences.rulerUnits = Units.PIXELS;
  var doc = app.documents.add(200, 200, 72, "ps-sequence", NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
  var red = solid(doc, "Red", 20, 20, [230, 30, 30]);
  var blue = solid(doc, "Blue", 100, 100, [30, 30, 230]);
  var set = doc.layerSets.add();
  set.name = "Anim";
  blue.move(set, ElementPlacement.INSIDE);
  red.move(set, ElementPlacement.INSIDE);
  var how = "makeFrameAnimation";
  try {
    executeAction(sID("makeFrameAnimation"), new ActionDescriptor(), DialogModes.NO);
  } catch (e) {
    how = "make animationClass";
    var d = new ActionDescriptor();
    var r = new ActionReference();
    r.putClass(sID("animationClass"));
    d.putReference(cID("null"), r);
    executeAction(cID("Mk  "), d, DialogModes.NO);
  }
  // frame 1: red only
  blue.visible = false;
  frameDelay(0.1);
  // frame 2: blue only
  duplicateFrame();
  red.visible = false;
  blue.visible = true;
  // frame 3: both
  duplicateFrame();
  red.visible = true;
  doc.activeLayer = set;
  return { doc: doc.name, how: how };
}
