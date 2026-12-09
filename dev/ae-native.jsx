// Test fixture for the After Effects reader (dev/ae-roundtrip.mjs): builds native Ae content in a new
// comp (group anchor/scale/rotation/skew, parenting, polystar, separated dimensions, scaled text,
// solid, even-odd fill, Trim Paths) and returns what the reader should produce, measured by Ae itself:
// sourceRectAtTime for bounds and an expression toComp() for transformed points.
// Leaves the comp open with every layer selected. Never saves.

function main(args) {
  var comp = app.project.items.addComp("CreativeLink native test", 800, 500, 1, 10, 30);
  comp.openInViewer();
  var expect = {};

  function shapeLayer(name) {
    var L = comp.layers.addShape();
    L.name = name;
    return L;
  }
  function group(contents, name) {
    var g = contents.addProperty("ADBE Vector Group");
    g.name = name;
    return g;
  }
  function fill(contents, rgb) {
    var f = contents.addProperty("ADBE Vector Graphic - Fill");
    f.property("ADBE Vector Fill Color").setValue([rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1]);
    return f;
  }
  function tr(L) {
    return L.property("ADBE Transform Group");
  }
  // comp-space bounds from Ae's own sourceRectAtTime (valid when the layer only translates)
  function boundsOf(L) {
    var r = L.sourceRectAtTime(0, false);
    var p = tr(L).property("ADBE Position").value,
      a = tr(L).property("ADBE Anchor Point").value;
    return [r.left + p[0] - a[0], r.top + p[1] - a[1], r.left + r.width + p[0] - a[0], r.top + r.height + p[1] - a[1]];
  }
  // layer space -> comp space through Ae's expression engine
  var probe = comp.layers.addNull();
  probe.name = "probe";
  var pc = probe.property("ADBE Effect Parade").addProperty("ADBE Point Control");
  function toComp(layerName, x, y) {
    var prop = probe.property("ADBE Effect Parade").property(1).property(1);
    prop.expression = 'var p = thisComp.layer("' + layerName + '").toComp([' + x + "," + y + "]); [p[0], p[1]];";
    var v = prop.valueAtTime(0, false);
    prop.expression = "";
    return [v[0], v[1]];
  }

  // 1. group transform with anchor, scale, rotation, skew; layer only translates
  var s1 = shapeLayer("Skewed group");
  var g1 = group(s1.property("ADBE Root Vectors Group"), "Skewed");
  var c1 = g1.property("ADBE Vectors Group");
  c1.addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([60, 40]);
  fill(g1.property("ADBE Vectors Group"), [200, 60, 60]);
  var t1 = g1.property("ADBE Vector Transform Group");
  t1.property("ADBE Vector Anchor").setValue([10, 5]);
  t1.property("ADBE Vector Position").setValue([20, -10]);
  t1.property("ADBE Vector Scale").setValue([150, 80]);
  t1.property("ADBE Vector Rotation").setValue(20);
  t1.property("ADBE Vector Skew").setValue(15);
  t1.property("ADBE Vector Skew Axis").setValue(30);
  tr(s1).property("ADBE Position").setValue([150, 120]);
  expect["Skewed group"] = { bounds: boundsOf(s1) };

  // 2. polygon star, no transforms besides position
  var s2 = shapeLayer("Polygon");
  var g2 = group(s2.property("ADBE Root Vectors Group"), "Polygon");
  var st = g2.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Star");
  st.property("ADBE Vector Star Type").setValue(2);
  st.property("ADBE Vector Star Points").setValue(5);
  st.property("ADBE Vector Star Outer Radius").setValue(40);
  st.property("ADBE Vector Star Rotation").setValue(10);
  fill(g2.property("ADBE Vectors Group"), [60, 160, 60]);
  tr(s2).property("ADBE Position").setValue([330, 100]);
  var s2b = shapeLayer("Star");
  var g2b = group(s2b.property("ADBE Root Vectors Group"), "Star");
  var st2 = g2b.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Star");
  st2.property("ADBE Vector Star Points").setValue(6);
  st2.property("ADBE Vector Star Outer Radius").setValue(45);
  st2.property("ADBE Vector Star Inner Radius").setValue(20);
  fill(g2b.property("ADBE Vectors Group"), [60, 60, 160]);
  tr(s2b).property("ADBE Position").setValue([450, 100]);
  expect["Polygon"] = { bounds: boundsOf(s2) };
  expect["Star"] = { bounds: boundsOf(s2b) };

  // 3. rotated, scaled, anchored layer parented to a rotated, scaled null
  var rig = comp.layers.addNull();
  rig.name = "Rig";
  tr(rig).property("ADBE Position").setValue([560, 300]);
  tr(rig).property("ADBE Rotate Z").setValue(-15);
  tr(rig).property("ADBE Scale").setValue([90, 90]);
  var s3 = shapeLayer("Parented rect");
  var g3 = group(s3.property("ADBE Root Vectors Group"), "Parented rect");
  var r3 = g3.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect");
  r3.property("ADBE Vector Rect Size").setValue([80, 50]);
  r3.property("ADBE Vector Rect Position").setValue([10, 0]);
  fill(g3.property("ADBE Vectors Group"), [240, 160, 0]);
  tr(s3).property("ADBE Anchor Point").setValue([20, 10]);
  tr(s3).property("ADBE Position").setValue([600, 320]);
  tr(s3).property("ADBE Rotate Z").setValue(30);
  tr(s3).property("ADBE Scale").setValue([120, 120]);
  s3.parent = rig; // keeps the world transform: Ae compensates the child's own values
  // reader rect points start at the top-right corner
  expect["Parented rect"] = { point0: toComp("Parented rect", 10 + 40, -25), rotation: 30, hint: true };

  // 4. scaled, rotated text parented to the rig
  var tx = comp.layers.addText("Scaled text");
  tx.name = "Scaled text";
  var tdp = tx.property("ADBE Text Properties").property("ADBE Text Document");
  var td = tdp.value;
  td.fontSize = 30;
  td.fillColor = [0.1, 0.3, 0.8];
  tdp.setValue(td);
  tr(tx).property("ADBE Position").setValue([500, 420]);
  tr(tx).property("ADBE Scale").setValue([150, 150]);
  tr(tx).property("ADBE Rotate Z").setValue(10);
  tx.parent = rig;
  tr(rig).property("ADBE Rotate Z").setValue(-5); // now move the parent: the child follows
  expect["Scaled text"] = { frame: toComp("Scaled text", 0, 0), size: 30 * 1.5, rotation: 10 + 10 };
  expect["Parented rect"].rotation = 30 + 10;
  expect["Parented rect"].point0 = toComp("Parented rect", 10 + 40, -25);

  // 5. rotated solid
  var so = comp.layers.addSolid([0.5, 0.2, 0.7], "Solid", 80, 50, 1);
  tr(so).property("ADBE Position").setValue([120, 300]);
  tr(so).property("ADBE Rotate Z").setValue(25);
  expect["Solid"] = { point0: toComp("Solid", 80, 0), hint: true };

  // 6. separated dimensions
  var s6 = shapeLayer("Separated");
  var g6 = group(s6.property("ADBE Root Vectors Group"), "Separated");
  g6.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([50, 30]);
  fill(g6.property("ADBE Vectors Group"), [0, 150, 150]);
  tr(s6).property("ADBE Position").dimensionsSeparated = true;
  tr(s6).property("ADBE Position_0").setValue(260);
  tr(s6).property("ADBE Position_1").setValue(260);
  expect["Separated"] = { bounds: boundsOf(s6) };

  // 7. even-odd fill rule with nested rects -> xor
  var s7 = shapeLayer("Even odd");
  var g7 = group(s7.property("ADBE Root Vectors Group"), "Even odd");
  g7.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([70, 70]);
  g7.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([30, 30]);
  var f7 = fill(g7.property("ADBE Vectors Group"), [100, 100, 100]);
  f7.property("ADBE Vector Fill Rule").setValue(2);
  tr(s7).property("ADBE Position").setValue([380, 260]);
  expect["Even odd"] = { bounds: boundsOf(s7), ops: "add,xor" };

  // 8. two painted groups in one layer -> a group node with two shapes
  var s8 = shapeLayer("Two groups");
  var root8 = s8.property("ADBE Root Vectors Group");
  var g8a = group(root8, "Back");
  g8a.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([40, 40]);
  fill(g8a.property("ADBE Vectors Group"), [255, 0, 0]);
  root8 = s8.property("ADBE Root Vectors Group");
  var g8b = group(root8, "Front");
  g8b.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([20, 20]);
  fill(g8b.property("ADBE Vectors Group"), [0, 0, 255]);
  tr(s8).property("ADBE Position").setValue([60, 430]);
  expect["Two groups"] = { kind: "group", children: 2 };

  // 9. Trim Paths -> rendered as an image
  var s9 = shapeLayer("Trimmed");
  var g9 = group(s9.property("ADBE Root Vectors Group"), "Trimmed");
  g9.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([60, 60]);
  var sk = g9.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");
  sk.property("ADBE Vector Stroke Width").setValue(6);
  g9.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim").property("ADBE Vector Trim End").setValue(60);
  tr(s9).property("ADBE Position").setValue([180, 430]);
  expect["Trimmed"] = { kind: "image" };

  probe.remove();
  for (var i = 1; i <= comp.numLayers; i++) comp.layer(i).selected = true;
  return { id: comp.id, expect: expect };
}
