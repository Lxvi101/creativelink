#!/bin/zsh
# Round trip test: fixture in a new Illustrator doc -> new Photoshop doc -> new Illustrator doc,
# then diff the three creativelink/2 dumps. Creates its own documents and closes them without saving.
# Needs Illustrator and Photoshop running. Talks to the engines through dev/run-script.mjs, so it
# doesn't depend on the CLI.
set -e
HERE=${0:A:h}
ROOT=$HERE/..
OUT=$(mktemp -d /tmp/creativelink-rt.XXXXXX)
RUN() { node "$HERE/run-script.mjs" "$@"; }
ai() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.illustrator\" to do javascript \"$1\"" -e 'end timeout'; }
ps() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.Photoshop\" to do javascript \"$1\"" -e 'end timeout'; }
# Illustrator closes the document but its AppleEvent reply can hang, so don't wait for it.
closeai() { osascript -e 'with timeout of 5 seconds' -e "tell application id \"com.adobe.illustrator\" to close (every document whose name is \"$1\") saving no" -e 'end timeout' >/dev/null 2>&1 || true; }
closeps() { ps "for (var i=app.documents.length-1;i>=0;i--) if (app.documents[i].name==\\\"$1\\\") app.documents[i].close(SaveOptions.DONOTSAVECHANGES); 1" >/dev/null; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
FIX= PSDOC= RT=
cleanup() {
  [ -n "$PSDOC" ] && closeps "$PSDOC"
  [ -n "$RT" ] && closeai "$RT"
  [ -n "$FIX" ] && closeai "$FIX"
  echo "dumps in $OUT"
}
trap cleanup EXIT

FIX=$(RUN ai $HERE/ai-fixture.jsx | json '["doc"]')
RUN ai $ROOT/jsx/ai-read.jsx '{"rasterScale":1,"target":"ps"}' > $OUT/original.json
PSDOC=$(ps 'app.documents.add(600, 400, 72, \"creativelink-rt\", NewDocumentMode.RGB, DocumentFill.TRANSPARENT).name')
RUN ps $ROOT/jsx/ps-build.jsx "{\"input\":\"$OUT/original.json\",\"mode\":\"physical\"}" | json '["created"]' | sed 's/^/photoshop built: /'
ps 'var d=new ActionDescriptor(); var r=new ActionReference(); r.putEnumerated(charIDToTypeID(\"Lyr \"), charIDToTypeID(\"Ordn\"), charIDToTypeID(\"Trgt\")); d.putReference(charIDToTypeID(\"null\"), r); executeAction(stringIDToTypeID(\"selectAllLayers\"), d, DialogModes.NO); 1' >/dev/null
RUN ps $ROOT/jsx/ps-read.jsx '{"mode":"physical","target":"ai"}' > $OUT/photoshop.json
RT=$(ai 'app.documents.add(DocumentColorSpace.RGB, 600, 400).name')
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/photoshop.json\",\"mode\":\"physical\"}" | json '["created"]' | sed 's/^/illustrator built: /'
ai 'app.activeDocument.selectObjectsOnActiveArtboard(); 1' >/dev/null
RUN ai $ROOT/jsx/ai-read.jsx '{"rasterScale":1,"target":"ps"}' > $OUT/roundtrip.json
python3 $HERE/compare.py $OUT/original.json $OUT/photoshop.json $OUT/roundtrip.json
