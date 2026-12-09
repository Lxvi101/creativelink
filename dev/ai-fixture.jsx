// Test fixture: a new Illustrator document with one of each supported kind, all selected.
function rgb(r, g, b) {
  var c = new RGBColor();
  c.red = r;
  c.green = g;
  c.blue = b;
  return c;
}

function main(args) {
  // without this, an alert raised by a property set waits for the user (Illustrator in the background stalls)
  app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
  var doc = app.documents.add(DocumentColorSpace.RGB, 600, 400);
  var L = doc.layers[0];
  var ab = doc.artboards[0].artboardRect; // [l, t, r, b]
  var l = ab[0],
    t = ab[1];

  // 1. rectangle, solid fill + dashed stroke
  var r = L.pathItems.rectangle(t - 30, l + 30, 160, 100);
  r.name = "Rect";
  r.fillColor = rgb(230, 60, 60);
  r.stroked = true;
  r.strokeColor = rgb(20, 20, 120);
  r.strokeWidth = 6;
  r.strokeJoin = StrokeJoin.ROUNDENDJOIN;
  r.strokeDashes = [12, 6];

  // 2. circle, linear gradient
  var e = L.pathItems.ellipse(t - 30, l + 230, 120, 120);
  e.name = "Gradient circle";
  var g = doc.gradients.add();
  g.type = GradientType.LINEAR;
  g.gradientStops[0].color = rgb(255, 200, 0);
  g.gradientStops[1].color = rgb(0, 120, 255);
  var gc = new GradientColor();
  gc.gradient = g;
  e.fillColor = gc;
  e.stroked = false;
  e.opacity = 80;
  e.blendingMode = BlendModes.MULTIPLY;

  // 3. donut compound path (hole)
  var cp = L.compoundPathItems.add();
  cp.name = "Donut";
  var outer = cp.pathItems.ellipse(t - 30, l + 400, 140, 140);
  var inner = cp.pathItems.ellipse(t - 70, l + 440, 60, 60);
  inner.polarity = PolarityValues.NEGATIVE;
  outer.fillColor = rgb(40, 170, 90);
  outer.stroked = false;

  // 4. clip group: star clipped by a rectangle
  var grp = L.groupItems.add();
  grp.name = "Clipped star";
  var star = grp.pathItems.star(l + 100, t - 280, 70, 30, 5);
  star.fillColor = rgb(250, 150, 30);
  star.stroked = false;
  var clip = grp.pathItems.rectangle(t - 220, l + 40, 120, 60);
  clip.clipping = true;
  grp.clipped = true;

  // 5. point text with two styles
  var tf = L.textFrames.pointText([l + 220, t - 260]);
  tf.contents = "Hello CreativeLink";
  tf.name = "Title";
  var a = tf.textRange.characterAttributes;
  a.size = 36;
  a.fillColor = rgb(20, 20, 20);
  try {
    a.textFont = app.textFonts.getByName("Helvetica-Bold");
  } catch (err) {}
  var w = tf.characters;
  for (var i = 6; i < w.length; i++) {
    w[i].characterAttributes.fillColor = rgb(200, 30, 120);
  }

  // 6. rotated text
  var tf2 = L.textFrames.pointText([l + 460, t - 330]);
  tf2.contents = "rotated";
  tf2.textRange.characterAttributes.size = 24;
  tf2.textRange.characterAttributes.fillColor = rgb(0, 90, 160);
  tf2.rotate(30);

  // 7. 45-degree linear gradient, radial gradient, raster item
  function grad(type, a, b) {
    var gg = doc.gradients.add();
    gg.type = type;
    gg.gradientStops[0].color = a;
    gg.gradientStops[1].color = b;
    var c = new GradientColor();
    c.gradient = gg;
    return c;
  }
  var sq = L.pathItems.rectangle(t - 300, l + 30, 70, 70);
  sq.name = "Diagonal gradient";
  sq.stroked = false;
  sq.fillColor = grad(GradientType.LINEAR, rgb(255, 0, 80), rgb(20, 0, 120));
  sq.rotate(45, false, false, true, false, Transformation.CENTER); // gradient only
  var rc = L.pathItems.ellipse(t - 300, l + 120, 70, 70);
  rc.name = "Radial";
  rc.stroked = false;
  rc.fillColor = grad(GradientType.RADIAL, rgb(255, 255, 255), rgb(0, 160, 120));
  var src = L.pathItems.star(l + 560, t - 40, 30, 12, 6);
  src.fillColor = rgb(120, 60, 200);
  src.stroked = false;
  var ro = new RasterizeOptions();
  ro.resolution = 144;
  ro.transparency = true;
  var ras = doc.rasterize(src, src.visibleBounds, ro);
  ras.name = "Raster star";

  doc.selectObjectsOnActiveArtboard();
  app.userInteractionLevel = UserInteractionLevel.DISPLAYALERTS;
  return { doc: doc.name, selected: doc.selection.length };
}
