// Photoshop-native fixture at 300 ppi: pixel layer, styled paragraph text, a shape with a drop shadow (effect),
// a group of shapes (inside stroke, subtract op), a clipping mask (shape base + clipped pixels), a gradient
// stroke, a faded fill (fill opacity) and caps/underlined point text. Selects all layers.
function domPath(doc, subs) {
  var infos = [];
  for (var s = 0; s < subs.length; s++) {
    var arr = [];
    for (var i = 0; i < subs[s].pts.length; i++) {
      var info = new PathPointInfo();
      info.kind = PointKind.CORNERPOINT;
      info.anchor = subs[s].pts[i];
      info.leftDirection = subs[s].pts[i];
      info.rightDirection = subs[s].pts[i];
      arr.push(info);
    }
    var sp = new SubPathInfo();
    sp.closed = true;
    sp.operation = subs[s].op;
    sp.entireSubPath = arr;
    infos.push(sp);
  }
  return doc.pathItems.add("fixture-tmp", infos);
}
function gradientContent(a, b) {
  var g = new ActionDescriptor();
  g.putEnumerated(cID("Type"), cID("GrdT"), cID("Lnr "));
  g.putUnitDouble(cID("Angl"), cID("#Ang"), 0);
  var grad = new ActionDescriptor();
  grad.putString(cID("Nm  "), "fixture");
  grad.putEnumerated(cID("GrdF"), cID("GrdF"), cID("CstS"));
  grad.putDouble(cID("Intr"), 4096);
  var colors = new ActionList(),
    alphas = new ActionList();
  var stops = [[a, 0], [b, 4096]];
  for (var i = 0; i < 2; i++) {
    var cs = new ActionDescriptor();
    cs.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(stops[i][0]));
    cs.putEnumerated(cID("Type"), cID("Clry"), cID("UsrS"));
    cs.putInteger(cID("Lctn"), stops[i][1]);
    cs.putInteger(cID("Mdpn"), 50);
    colors.putObject(cID("Clrt"), cs);
    var ts = new ActionDescriptor();
    ts.putUnitDouble(cID("Opct"), cID("#Prc"), 100);
    ts.putInteger(cID("Lctn"), stops[i][1]);
    ts.putInteger(cID("Mdpn"), 50);
    alphas.putObject(cID("TrnS"), ts);
  }
  grad.putList(cID("Clrs"), colors);
  grad.putList(cID("Trns"), alphas);
  g.putObject(cID("Grad"), cID("Grdn"), grad);
  return g;
}
// stroke: null, or { width, align, gradient: [rgbA, rgbB] | rgb }
function shape(doc, subs, rgb, stroke) {
  var p = domPath(doc, subs);
  var m = new ActionDescriptor();
  var cr = new ActionReference();
  cr.putClass(sID("contentLayer"));
  m.putReference(cID("null"), cr);
  var using = new ActionDescriptor();
  var type = new ActionDescriptor();
  type.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(rgb));
  using.putObject(cID("Type"), sID("solidColorLayer"), type);
  if (stroke) {
    var s = new ActionDescriptor();
    s.putInteger(sID("strokeStyleVersion"), 2);
    s.putBoolean(sID("strokeEnabled"), true);
    s.putBoolean(sID("fillEnabled"), true);
    s.putUnitDouble(sID("strokeStyleLineWidth"), cID("#Pxl"), stroke.width);
    s.putEnumerated(sID("strokeStyleLineAlignment"), sID("strokeStyleLineAlignment"), sID(stroke.align));
    if (stroke.gradient) s.putObject(sID("strokeStyleContent"), sID("gradientLayer"), gradientContent(stroke.gradient[0], stroke.gradient[1]));
    else {
      var content = new ActionDescriptor();
      content.putObject(cID("Clr "), cID("RGBC"), psRgbDesc(stroke.rgb));
      s.putObject(sID("strokeStyleContent"), sID("solidColorLayer"), content);
    }
    using.putObject(sID("strokeStyle"), sID("strokeStyle"), s);
  }
  m.putObject(cID("Usng"), sID("contentLayer"), using);
  executeAction(cID("Mk  "), m, DialogModes.NO);
  p.remove();
  return app.activeDocument.activeLayer;
}
function rect(x, y, w, h, op) {
  var k = 72 / 300; // path coordinates are points at 300 ppi
  return { op: op || ShapeOperation.SHAPEADD, pts: [[x * k, y * k], [(x + w) * k, y * k], [(x + w) * k, (y + h) * k], [x * k, (y + h) * k]] };
}
function pixels(doc, name, x, y, w, h, r, g, b) {
  var l = doc.artLayers.add();
  l.name = name;
  doc.selection.select([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  var c = new SolidColor();
  c.rgb.red = r;
  c.rgb.green = g;
  c.rgb.blue = b;
  doc.selection.fill(c);
  doc.selection.deselect();
  return l;
}
function main(args) {
  app.preferences.rulerUnits = Units.PIXELS;
  var doc = app.documents.add(1600, 1000, 300, "ps-fixture", NewDocumentMode.RGB, DocumentFill.WHITE);
  pixels(doc, "Pixels", 60, 60, 400, 240, 255, 180, 0);
  // group of shapes
  var a = shape(doc, [rect(600, 60, 500, 300)], [40, 120, 220], { width: 20, align: "strokeStyleAlignInside", rgb: [10, 10, 60] });
  a.name = "Inside stroke box";
  var b = shape(doc, [rect(600, 420, 200, 200), rect(650, 470, 100, 100, ShapeOperation.SHAPESUBTRACT)], [220, 40, 90], null);
  b.name = "Frame (subtract)";
  var set = doc.layerSets.add();
  set.name = "Shapes";
  b.move(set, ElementPlacement.INSIDE);
  a.move(set, ElementPlacement.INSIDE);
  // paragraph text
  var t = doc.artLayers.add();
  t.kind = LayerKind.TEXT;
  t.name = "Body copy";
  var ti = t.textItem;
  ti.kind = TextType.PARAGRAPHTEXT;
  ti.contents = "Paragraph text\rsecond line";
  ti.position = [new UnitValue(60, "px"), new UnitValue(380, "px")];
  // the DOM reads these as points at the document resolution: 115.2 x 72 gives a 480 x 300 px box at 300 ppi
  ti.width = new UnitValue(115.2, "px");
  ti.height = new UnitValue(72, "px");
  ti.size = new UnitValue(12, "pt");
  try {
    ti.font = "Helvetica";
  } catch (e) {}
  // caps + underline point text
  var t2 = doc.artLayers.add();
  t2.kind = LayerKind.TEXT;
  t2.name = "Caps";
  var t2i = t2.textItem;
  t2i.contents = "Small caps";
  t2i.position = [new UnitValue(60, "px"), new UnitValue(800, "px")];
  t2i.size = new UnitValue(10, "pt");
  t2i.capitalization = TextCase.ALLCAPS;
  t2i.underline = UnderlineType.UNDERLINERIGHT;
  // shape with a drop shadow -> effects
  var fx = shape(doc, [rect(900, 450, 220, 250)], [30, 180, 90], null);
  fx.name = "Has shadow";
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(cID("Prpr"), cID("Lefx"));
  r.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  d.putReference(cID("null"), r);
  var fxd = new ActionDescriptor();
  fxd.putUnitDouble(cID("Scl "), cID("#Prc"), 100);
  var ds = new ActionDescriptor();
  ds.putBoolean(cID("enab"), true);
  ds.putEnumerated(cID("Md  "), cID("BlnM"), cID("Mltp"));
  ds.putObject(cID("Clr "), cID("RGBC"), psRgbDesc([0, 0, 0]));
  ds.putUnitDouble(cID("Opct"), cID("#Prc"), 75);
  ds.putBoolean(cID("uglg"), false);
  ds.putUnitDouble(cID("lagl"), cID("#Ang"), 120);
  ds.putUnitDouble(cID("Dstn"), cID("#Pxl"), 20);
  ds.putUnitDouble(cID("blur"), cID("#Pxl"), 20);
  fxd.putObject(cID("DrSh"), cID("DrSh"), ds);
  d.putObject(cID("T   "), cID("Lefx"), fxd);
  executeAction(cID("setd"), d, DialogModes.NO);
  // clipping mask: pixels clipped to a shape
  var base = shape(doc, [rect(1200, 60, 300, 300)], [90, 90, 90], null);
  base.name = "Clip base";
  var clipped = pixels(doc, "Clipped pixels", 1100, 200, 500, 300, 250, 60, 160);
  clipped.grouped = true;
  // gradient stroke
  var gs = shape(doc, [rect(1200, 450, 300, 200)], [250, 250, 250], { width: 16, align: "strokeStyleAlignCenter", gradient: [[255, 0, 0], [0, 0, 255]] });
  gs.name = "Gradient stroke";
  // fill opacity
  var fo = shape(doc, [rect(1200, 720, 300, 200)], [0, 150, 200], null);
  fo.name = "Faded fill";
  fo.fillOpacity = 50;
  // select all layers
  var sd = new ActionDescriptor();
  var sr = new ActionReference();
  sr.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  sd.putReference(cID("null"), sr);
  executeAction(sID("selectAllLayers"), sd, DialogModes.NO);
  return { doc: doc.name, layers: doc.layers.length };
}
