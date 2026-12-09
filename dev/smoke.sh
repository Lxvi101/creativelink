#!/bin/zsh
# Cross-app smoke test through the real CLI (src/transfer.mjs):
#   Illustrator fixture -> After Effects -> Photoshop -> Illustrator, dumping each stage,
#   then artboard and guides transfers. Needs Ai, Ps and Ae running. Creates its own documents,
#   comps and project items and closes them without saving.
set -e
HERE=${0:A:h}
ROOT=$HERE/..
OUT=$(mktemp -d /tmp/creativelink-smoke.XXXXXX)
L() { node "$ROOT/bin/creativelink.mjs" "$@"; }
RUN() { node "$HERE/run-script.mjs" "$@"; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
ai() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.illustrator\" to do javascript \"$1\"" -e 'end timeout'; }
ps() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.Photoshop\" to do javascript \"$1\"" -e 'end timeout'; }
ae() { printf 'function main(a){ %s }\n' "$1" > $OUT/ae-snippet.jsx; RUN ae $OUT/ae-snippet.jsx; }
closeai() { osascript -e 'with timeout of 5 seconds' -e "tell application id \"com.adobe.illustrator\" to close (every document whose name is \"$1\") saving no" -e 'end timeout' >/dev/null 2>&1 || true; }
psdocs() { ps 'var o=[]; for (var i=0;i<app.documents.length;i++) o.push(app.documents[i].name); o.join(\"|\")'; }
pssel() { ps 'var d=new ActionDescriptor(); var r=new ActionReference(); r.putEnumerated(charIDToTypeID(\"Lyr \"), charIDToTypeID(\"Ordn\"), charIDToTypeID(\"Trgt\")); d.putReference(charIDToTypeID(\"null\"), r); executeAction(stringIDToTypeID(\"selectAllLayers\"), d, DialogModes.NO); 1' >/dev/null; }
aesel() { ae 'var c=app.project.activeItem; for (var i=1;i<=c.numLayers;i++) c.layer(i).selected=true; return {comp:c.name, layers:c.numLayers};' | json '["comp"]'; }

PS_BEFORE=$(psdocs)
# project item ids before the test (Ae orders items by name, so indexes can't tell new items apart)
AE_BEFORE=$(ae 'var o=[]; for (var i=1;i<=app.project.numItems;i++) o.push(app.project.item(i).id); return {ids: o.join(",")};' | json '["ids"]')
FIX= RT=
cleanup() {
  for d in ${(s:|:)$(psdocs)}; do
    [[ "|$PS_BEFORE|" == *"|$d|"* ]] || ps "for (var i=app.documents.length-1;i>=0;i--) if (app.documents[i].name==\\\"$d\\\") app.documents[i].close(SaveOptions.DONOTSAVECHANGES); 1" >/dev/null
  done
  [ -n "$RT" ] && closeai "$RT"
  [ -n "$FIX" ] && closeai "$FIX"
  # remove the project items this test added (Ae has no "close without the prompt" for the default project)
  ae "var keep=',$AE_BEFORE,'; for (var i=app.project.numItems;i>=1;i--) { var it=app.project.item(i); if (keep.indexOf(','+it.id+',')<0) try { it.remove(); } catch (e) {} } return {left: app.project.numItems};" >/dev/null || true
  echo "dumps in $OUT"
}
trap cleanup EXIT

echo "== layers: Ai -> Ae -> Ps -> Ai"
FIX=$(RUN ai $HERE/ai-fixture.jsx | json '["doc"]')
L dump ai $OUT/1-ai.json 2>/dev/null
L ai2ae
echo "   Ae comp: $(aesel)"
L dump ae $OUT/2-ae.json 2>/dev/null
L ae2ps
pssel
L dump ps $OUT/3-ps.json 2>/dev/null
RT=$(ai 'app.documents.add(DocumentColorSpace.RGB, 600, 400).name')
L ps2ai
ai 'app.activeDocument.selectObjectsOnActiveArtboard(); 1' >/dev/null
L dump ai $OUT/4-ai.json 2>/dev/null
python3 $HERE/compare.py $OUT/1-ai.json $OUT/2-ae.json $OUT/3-ps.json $OUT/4-ai.json --labels illustrator,aftereffects,photoshop,roundtrip || true

echo "== artboards and guides"
ai 'var d=app.activeDocument; var g=d.pathItems.add(); var r=d.artboards[0].artboardRect; g.setEntirePath([[r[0],r[1]-100],[r[2],r[1]-100]]); g.guides=true; d.selectObjectsOnActiveArtboard(); 1' >/dev/null
L ai2ae --what artboard
L ae2ps --what artboard
echo "   Ps docs now: $(psdocs)"
L ai2ae --what guides
ae 'var c=app.project.activeItem; var o=[]; for (var i=0;i<c.guides.length;i++) o.push(c.guides[i].orientationType+":"+c.guides[i].position); return {comp:c.name, guides:o.join(",")};' | json '' | sed 's/^/   Ae guides: /'
