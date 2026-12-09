// Photoshop Action Manager helpers.

function cID(s) {
  return charIDToTypeID(s);
}
function sID(s) {
  return stringIDToTypeID(s);
}

function psTargetLayerRef() {
  var r = new ActionReference();
  r.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  return r;
}

function psLayerRef(id) {
  var r = new ActionReference();
  r.putIdentifier(cID("Lyr "), id);
  return r;
}

function psGetLayer(id) {
  return executeActionGet(psLayerRef(id));
}

function psTargetLayerId() {
  var r = new ActionReference();
  r.putProperty(cID("Prpr"), sID("layerID"));
  r.putEnumerated(cID("Lyr "), cID("Ordn"), cID("Trgt"));
  return executeActionGet(r).getInteger(sID("layerID"));
}

function psSelectLayer(id, add) {
  var d = new ActionDescriptor();
  d.putReference(cID("null"), psLayerRef(id));
  if (add) d.putEnumerated(sID("selectionModifier"), sID("selectionModifierType"), sID("addToSelection"));
  d.putBoolean(cID("MkVs"), false);
  executeAction(cID("slct"), d, DialogModes.NO);
}

function psSelectedLayerIds() {
  var r = new ActionReference();
  r.putProperty(cID("Prpr"), sID("targetLayersIDs"));
  r.putEnumerated(cID("Dcmn"), cID("Ordn"), cID("Trgt"));
  var d = executeActionGet(r);
  var ids = [];
  if (d.hasKey(sID("targetLayersIDs"))) {
    var list = d.getList(sID("targetLayersIDs"));
    for (var i = 0; i < list.count; i++) ids.push(list.getReference(i).getIdentifier());
  }
  return ids;
}

function psRgbDesc(rgb) {
  var c = new ActionDescriptor();
  c.putDouble(cID("Rd  "), rgb[0]);
  c.putDouble(cID("Grn "), rgb[1]);
  c.putDouble(cID("Bl  "), rgb[2]);
  return c;
}

function psPoint(x, y, unit) {
  var p = new ActionDescriptor();
  p.putUnitDouble(cID("Hrzn"), cID(unit || "#Pxl"), x);
  p.putUnitDouble(cID("Vrtc"), cID(unit || "#Pxl"), y);
  return p;
}

// Read a unit double and convert it to pixels.
function psUnitToPx(desc, key, res) {
  var v = desc.getUnitDoubleValue(key);
  var t = desc.getUnitDoubleType(key);
  if (t === cID("#Pnt") || t === sID("pointsUnit")) return (v * res) / 72;
  if (t === cID("#Rlt") || t === sID("distanceUnit")) return (v * res) / 72;
  if (t === cID("#Mlm")) return (v * res) / 25.4;
  return v; // #Pxl
}

// Name, opacity and blend mode must be separate `set` calls: combined, Photoshop silently drops all but the name.
function psSetLayerProps(props) {
  function setOne(fill) {
    var d = new ActionDescriptor();
    d.putReference(cID("null"), psTargetLayerRef());
    var l = new ActionDescriptor();
    fill(l);
    d.putObject(cID("T   "), cID("Lyr "), l);
    executeAction(cID("setd"), d, DialogModes.NO);
  }
  if (props.name !== undefined)
    setOne(function (l) {
      l.putString(cID("Nm  "), props.name);
    });
  if (props.opacity !== undefined && props.opacity < 100)
    setOne(function (l) {
      l.putUnitDouble(cID("Opct"), cID("#Prc"), props.opacity);
    });
  if (props.mode !== undefined)
    setOne(function (l) {
      l.putEnumerated(cID("Md  "), cID("BlnM"), sID(psBlendID(props.mode)));
    });
}

// Schema blend name <-> Action Manager stringID (they match except subtract and divide).
function psBlendID(name) {
  if (name === "subtract") return "blendSubtraction";
  if (name === "divide") return "blendDivide";
  if (!name || creativelinkIndexOf(CREATIVELINK_BLEND_MODES_V2, name) < 0) {
    if (name) creativelinkWarn("Unknown blend mode " + name + "; using normal");
    return "normal";
  }
  return name;
}

function psBlendName(id) {
  if (id === "blendSubtraction") return "subtract";
  if (id === "blendDivide") return "divide";
  if (creativelinkIndexOf(CREATIVELINK_BLEND_MODES_V2, id) >= 0) return id;
  return "normal";
}

function psSetFillOpacity(pct) {
  var d = new ActionDescriptor();
  d.putReference(cID("null"), psTargetLayerRef());
  var l = new ActionDescriptor();
  l.putUnitDouble(sID("fillOpacity"), cID("#Prc"), pct);
  d.putObject(cID("T   "), cID("Lyr "), l);
  executeAction(cID("setd"), d, DialogModes.NO);
}

function psBool(d, key, dflt) {
  var k = sID(key);
  return d.hasKey(k) ? d.getBoolean(k) : dflt;
}

// The artboard (top-level artboard layer) containing a layer: { left, top, width, height, name, background } in px, or null.
function psArtboardOf(id) {
  var d = psGetLayer(id);
  var guard = 0;
  while (d.hasKey(sID("parentLayerID")) && d.getInteger(sID("parentLayerID")) > 0 && guard++ < 100) d = psGetLayer(d.getInteger(sID("parentLayerID")));
  if (!psBool(d, "artboardEnabled", false) || !d.hasKey(sID("artboard"))) return null;
  var ab = d.getObjectValue(sID("artboard"));
  var r = ab.getObjectValue(sID("artboardRect"));
  var left = r.getDouble(sID("left")),
    top = r.getDouble(sID("top"));
  var out = { left: left, top: top, width: r.getDouble(sID("right")) - left, height: r.getDouble(sID("bottom")) - top, name: d.getString(cID("Nm  ")), background: null, id: d.getInteger(sID("layerID")) };
  var type = ab.hasKey(sID("artboardBackgroundType")) ? ab.getInteger(sID("artboardBackgroundType")) : 3;
  if (type === 1) out.background = { type: "solid", rgb: [255, 255, 255], opacity: 1, blendMode: "normal" };
  else if (type === 2) out.background = { type: "solid", rgb: [0, 0, 0], opacity: 1, blendMode: "normal" };
  else if (type === 4 && ab.hasKey(cID("Clr "))) {
    var c = ab.getObjectValue(cID("Clr "));
    try {
      out.background = { type: "solid", rgb: [c.getDouble(cID("Rd  ")), c.getDouble(cID("Grn ")), c.getDouble(cID("Bl  "))], opacity: 1, blendMode: "normal" };
    } catch (e) {}
  }
  return out;
}
