#!/bin/zsh
# Photoshop-native round trip: dev/ps-fixture.jsx (300 ppi) -> new Illustrator doc -> new 300 ppi Photoshop doc,
# then diff the three creativelink/2 dumps. Known, expected losses are listed at the end. Creates its own documents
# and closes them without saving. Needs Illustrator and Photoshop running.
set -e
HERE=${0:A:h}
ROOT=$HERE/..
OUT=$(mktemp -d /tmp/creativelink-psrt.XXXXXX)
RUN() { node "$HERE/run-script.mjs" "$@"; }
ai() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.illustrator\" to do javascript \"$1\"" -e 'end timeout'; }
ps() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.Photoshop\" to do javascript \"$1\"" -e 'end timeout'; }
closeai() { osascript -e 'with timeout of 5 seconds' -e "tell application id \"com.adobe.illustrator\" to close (every document whose name is \"$1\") saving no" -e 'end timeout' >/dev/null 2>&1 || true; }
closeps() { ps "for (var i=app.documents.length-1;i>=0;i--) if (app.documents[i].name==\\\"$1\\\") app.documents[i].close(SaveOptions.DONOTSAVECHANGES); 1" >/dev/null; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
FIX= PSDOC= AIDOC=
cleanup() {
  [ -n "$PSDOC" ] && closeps "$PSDOC"
  [ -n "$FIX" ] && closeps "$FIX"
  [ -n "$AIDOC" ] && closeai "$AIDOC"
  echo "dumps in $OUT"
}
trap cleanup EXIT

FIX=$(RUN ps $HERE/ps-fixture.jsx | json '["doc"]')
RUN ps $ROOT/jsx/ps-read.jsx '{"mode":"physical","target":"ai"}' > $OUT/photoshop.json
AIDOC=$(ai 'app.documents.add(DocumentColorSpace.RGB, 384, 240).name')
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/photoshop.json\",\"mode\":\"physical\"}" | json '["created"]' | sed 's/^/illustrator built: /'
ai 'app.activeDocument.selectObjectsOnActiveArtboard(); 1' >/dev/null
RUN ai $ROOT/jsx/ai-read.jsx '{"rasterScale":4.1667,"target":"ps"}' > $OUT/illustrator.json
PSDOC=$(ps 'app.documents.add(1600, 1000, 300, \"creativelink-psrt\", NewDocumentMode.RGB, DocumentFill.TRANSPARENT).name')
RUN ps $ROOT/jsx/ps-build.jsx "{\"input\":\"$OUT/illustrator.json\",\"mode\":\"physical\"}" | json '["created"]' | sed 's/^/photoshop built: /'
ps 'var d=new ActionDescriptor(); var r=new ActionReference(); r.putEnumerated(charIDToTypeID(\"Lyr \"), charIDToTypeID(\"Ordn\"), charIDToTypeID(\"Trgt\")); d.putReference(charIDToTypeID(\"null\"), r); executeAction(stringIDToTypeID(\"selectAllLayers\"), d, DialogModes.NO); 1' >/dev/null
RUN ps $ROOT/jsx/ps-read.jsx '{"mode":"physical","target":"ai"}' > $OUT/roundtrip.json
echo "expected differences: inside/outside stroke alignment (Illustrator scripting can't set it), effects"
echo "(Illustrator can't read live effects back), rotated/clipped smart objects come back as their pixels."
python3 $HERE/compare.py --labels photoshop,illustrator,roundtrip $OUT/photoshop.json $OUT/illustrator.json $OUT/roundtrip.json
