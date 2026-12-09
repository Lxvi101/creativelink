#!/bin/zsh
# Feature smoke test for the v2 builders: builds a synthetic creativelink/2 document (multi-paint shapes, paint
# opacity, effects, a comp, a rotated image, text extras, a sequence, pass-through/normal groups) into a new
# Illustrator document and a new Photoshop document, reads both back and compares them with the source.
# Differences that are expected (Illustrator can't read effects back, comps come back as clip groups, ...) are
# printed; this test is for eyeballing, not pass/fail. Closes the documents it creates without saving.
set -e
HERE=${0:A:h}
ROOT=$HERE/..
OUT=$(mktemp -d /tmp/creativelink-feat.XXXXXX)
RUN() { node "$HERE/run-script.mjs" "$@"; }
ai() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.illustrator\" to do javascript \"$1\"" -e 'end timeout'; }
ps() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.Photoshop\" to do javascript \"$1\"" -e 'end timeout'; }
closeai() { osascript -e 'with timeout of 5 seconds' -e "tell application id \"com.adobe.illustrator\" to close (every document whose name is \"$1\") saving no" -e 'end timeout' >/dev/null 2>&1 || true; }
closeps() { ps "for (var i=app.documents.length-1;i>=0;i--) if (app.documents[i].name==\\\"$1\\\") app.documents[i].close(SaveOptions.DONOTSAVECHANGES); 1" >/dev/null; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
PSDOC= AIDOC=
cleanup() {
  if [ -z "$KEEP" ]; then
    [ -n "$PSDOC" ] && closeps "$PSDOC"
    [ -n "$AIDOC" ] && closeai "$AIDOC"
  fi
  echo "dumps in $OUT"
}
trap cleanup EXIT

python3 - "$OUT" <<'EOF'
import json, struct, sys, zlib
out = sys.argv[1]

def png(path, w, h, rgba):
    raw = b"".join(b"\x00" + bytes(rgba) * w for _ in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

png(f"{out}/img.png", 80, 40, (30, 140, 230, 255))
png(f"{out}/seq-0001.png", 60, 60, (240, 120, 20, 255))
png(f"{out}/seq-0002.png", 60, 60, (20, 120, 240, 255))

def rect(x, y, w, h):
    return [{"closed": True, "op": "add", "points": [[x, y, x, y, x, y], [x + w, y, x + w, y, x + w, y], [x + w, y + h, x + w, y + h, x + w, y + h], [x, y + h, x, y + h, x, y + h]]}]

def solid(rgb, op=1, bm="normal"):
    return {"type": "solid", "rgb": rgb, "opacity": op, "blendMode": bm}

def stroke(paint, w):
    return {"paint": paint, "width": w, "cap": "butt", "join": "miter", "miterLimit": 4, "dashes": [], "dashOffset": 0, "align": "center"}

def run(fr, to, **kw):
    r = {"from": fr, "to": to, "font": "Helvetica", "family": "Helvetica", "style": "Regular", "size": 24, "rgb": [20, 20, 20], "opacity": 1, "tracking": 0, "leading": None, "baselineShift": 0, "hScale": 100, "vScale": 100, "caps": "normal", "baseline": "normal", "underline": False, "strike": False}
    r.update(kw)
    return r

grad = {"type": "gradient", "gradient": "linear", "start": [20, 20], "end": [140, 20], "stops": [{"at": 0, "mid": 0.5, "rgb": [255, 255, 0], "opacity": 1}, {"at": 1, "mid": 0.5, "rgb": [0, 0, 255], "opacity": 1}], "opacity": 0.6, "blendMode": "multiply"}
nodes = [
    {"kind": "shape", "name": "Multi", "opacity": 1, "blendMode": "normal", "subpaths": rect(20, 20, 120, 80),
     "fills": [solid([230, 40, 40]), grad], "strokes": [stroke(solid([0, 0, 0]), 6), stroke(solid([255, 255, 255], 0.5), 2)]},
    {"kind": "shape", "name": "Faded", "opacity": 1, "blendMode": "normal", "subpaths": rect(170, 20, 100, 80),
     "fills": [solid([40, 160, 90], 0.5)], "strokes": [stroke(solid([10, 60, 30], 0.8), 4)]},
    {"kind": "shape", "name": "Shadowed", "opacity": 1, "blendMode": "normal", "subpaths": rect(300, 20, 100, 80),
     "fills": [solid([250, 200, 60])], "strokes": [],
     "effects": [{"type": "dropShadow", "rgb": [0, 0, 0], "opacity": 0.5, "blendMode": "multiply", "x": 4, "y": 6, "blur": 10, "spread": 0},
                 {"type": "innerShadow", "rgb": [80, 0, 0], "opacity": 0.6, "blendMode": "multiply", "x": 0, "y": 3, "blur": 4, "spread": 0}]},
    {"kind": "comp", "name": "_Comp", "opacity": 1, "blendMode": "normal", "x": 430, "y": 20, "width": 120, "height": 80,
     "background": solid([220, 220, 240]),
     "children": [{"kind": "shape", "name": "Overflow", "opacity": 1, "blendMode": "normal", "subpaths": rect(60, 40, 100, 100), "fills": [solid([120, 40, 200])], "strokes": []}]},
    {"kind": "image", "name": "Rotated", "opacity": 0.9, "blendMode": "normal", "file": f"{out}/img.png", "x": 30, "y": 150, "width": 80, "height": 40, "rotation": 30},
    {"kind": "text", "name": "Extras", "opacity": 1, "blendMode": "normal", "text": "Caps sup strike", "align": "left", "rotation": 0,
     "frame": {"type": "point", "x": 170, "y": 180},
     "runs": [run(0, 5, caps="allCaps", underline=True), run(5, 9, baseline="superscript"), run(9, 15, strike=True, font="NoSuchFont-Bold", family="Helvetica", style="Bold")]},
    {"kind": "sequence", "name": "Seq", "opacity": 1, "blendMode": "normal", "files": [f"{out}/seq-0001.png", f"{out}/seq-0002.png"], "frameRate": 12, "x": 430, "y": 150, "width": 60, "height": 60},
    {"kind": "group", "name": "Pass", "opacity": 1, "blendMode": "passThrough", "children": [
        {"kind": "shape", "name": "Screened", "opacity": 1, "blendMode": "screen", "subpaths": rect(30, 250, 80, 60), "fills": [solid([200, 50, 50])], "strokes": []}]},
    {"kind": "group", "name": "Isolated", "opacity": 0.8, "blendMode": "normal", "children": [
        {"kind": "shape", "name": "Linear burn", "opacity": 1, "blendMode": "linearBurn", "subpaths": rect(150, 250, 80, 60), "fills": [solid([50, 50, 200])], "strokes": []}]},
]
doc = {"format": "creativelink/2", "kind": "layers", "source": "figma", "unit": "pt", "mode": "pixel", "document": "features",
       "artboard": {"name": "Features", "width": 600, "height": 340, "background": None}, "nodes": nodes, "warnings": []}
json.dump(doc, open(f"{out}/source.json", "w"), indent=1)
EOF

# ONLY=ai or ONLY=ps runs one side
if [ "$ONLY" != "ps" ]; then
AIDOC=$(ai 'app.documents.add(DocumentColorSpace.RGB, 600, 340).name')
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/source.json\",\"mode\":\"pixel\"}" > $OUT/ai-build.json
ai 'app.activeDocument.selectObjectsOnActiveArtboard(); 1' >/dev/null
RUN ai $ROOT/jsx/ai-read.jsx '{"rasterScale":1,"target":"ps"}' > $OUT/illustrator.json
else cp $OUT/source.json $OUT/illustrator.json; echo '{}' > $OUT/ai-build.json; fi
if [ "$ONLY" != "ai" ]; then
PSDOC=$(ps 'app.documents.add(600, 340, 72, \"creativelink-feat\", NewDocumentMode.RGB, DocumentFill.TRANSPARENT).name')
RUN ps $ROOT/jsx/ps-build.jsx "{\"input\":\"$OUT/source.json\",\"mode\":\"pixel\"}" > $OUT/ps-build.json
ps 'var d=new ActionDescriptor(); var r=new ActionReference(); r.putEnumerated(charIDToTypeID(\"Lyr \"), charIDToTypeID(\"Ordn\"), charIDToTypeID(\"Trgt\")); d.putReference(charIDToTypeID(\"null\"), r); executeAction(stringIDToTypeID(\"selectAllLayers\"), d, DialogModes.NO); 1' >/dev/null
RUN ps $ROOT/jsx/ps-read.jsx '{"mode":"pixel","target":"ai"}' > $OUT/photoshop.json
else cp $OUT/source.json $OUT/photoshop.json; echo '{}' > $OUT/ps-build.json; fi
set +e
echo "== builds"; cat $OUT/ai-build.json; cat $OUT/ps-build.json
echo "== source vs illustrator vs photoshop"
python3 $HERE/compare.py --labels source,illustrator,photoshop $OUT/source.json $OUT/illustrator.json $OUT/photoshop.json
