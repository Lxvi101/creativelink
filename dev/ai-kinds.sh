#!/bin/zsh
# Smoke test for the non-layer kinds in Illustrator: artboard, guides, swatches, file (read + build).
# Works in one new document that it closes without saving. Needs Illustrator running.
set -e
HERE=${0:A:h}
ROOT=$HERE/..
OUT=$(mktemp -d /tmp/creativelink-kinds.XXXXXX)
RUN() { node "$HERE/run-script.mjs" "$@"; }
ai() { osascript -e 'with timeout of 300 seconds' -e "tell application id \"com.adobe.illustrator\" to do javascript \"$1\"" -e 'end timeout'; }
closeai() { osascript -e 'with timeout of 5 seconds' -e "tell application id \"com.adobe.illustrator\" to close (every document whose name is \"$1\") saving no" -e 'end timeout' >/dev/null 2>&1 || true; }
DOC=
trap '[ -n "$DOC" ] && closeai "$DOC"; echo "files in $OUT"' EXIT
show() { python3 -c "import json,sys; d=json.load(sys.stdin); print('$1:', json.dumps({k: d[k] for k in ('kind','artboard','guides','swatches','path','fileType','created','document','warnings') if k in d})[:400])"; }

DOC=$(ai 'app.documents.add(DocumentColorSpace.RGB, 400, 300).name')
RUN ai $ROOT/jsx/ai-read.jsx '{"what":"artboard"}' | tee $OUT/artboard.json | show "read artboard"
python3 - "$OUT" <<'EOF'
import json, struct, sys, zlib
out = sys.argv[1]
ab = {"format": "creativelink/2", "source": "photoshop", "unit": "pt", "mode": "physical", "warnings": []}
json.dump(dict(ab, kind="artboard", artboard={"name": "From Ps", "width": 200, "height": 100, "background": {"type": "solid", "rgb": [20, 40, 90], "opacity": 1, "blendMode": "normal"}}), open(f"{out}/new-artboard.json", "w"))
json.dump(dict(ab, kind="guides", artboard={"name": "x", "width": 400, "height": 300}, guides=[{"orientation": "horizontal", "position": 40}, {"orientation": "vertical", "position": 100}]), open(f"{out}/guides.json", "w"))
json.dump(dict(ab, kind="swatches", artboard={"name": "x", "width": 400, "height": 300}, swatches=[{"name": "CreativeLink red", "rgb": [230, 40, 40]}, {"name": "CreativeLink blue", "rgb": [30, 60, 200]}]), open(f"{out}/swatches.json", "w"))
raw = b"".join(b"\x00" + bytes((30, 140, 230, 255)) * 40 for _ in range(20))
chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
open(f"{out}/place.png", "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 40, 20, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
json.dump(dict(ab, kind="file", artboard={"name": "x", "width": 400, "height": 300}, path=f"{out}/place.png", fileType="psd"), open(f"{out}/file.json", "w"))
EOF
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/new-artboard.json\"}" | show "build artboard"
ai 'var d=app.activeDocument, a=[]; for (var i=0;i<d.artboards.length;i++) a.push(d.artboards[i].name + \" \" + d.artboards[i].artboardRect.join(\",\")); a.join(\" | \") + \" active=\" + d.artboards.getActiveArtboardIndex()'
ai 'app.activeDocument.artboards.setActiveArtboardIndex(0); 1' >/dev/null
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/guides.json\"}" | show "build guides"
ai 'app.activeDocument.selection = null; 1' >/dev/null
RUN ai $ROOT/jsx/ai-read.jsx '{"what":"guides"}' | show "read guides"
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/swatches.json\"}" | show "build swatches"
RUN ai $ROOT/jsx/ai-read.jsx '{"what":"swatches"}' | python3 -c "import json,sys; d=json.load(sys.stdin); print('read swatches:', len(d['swatches']), [s for s in d['swatches'] if s['name'].startswith('CreativeLink')])"
RUN ai $ROOT/jsx/ai-read.jsx '{"what":"file"}' 2>&1 | sed 's/^/read file (unsaved): /' || true
RUN ai $ROOT/jsx/ai-build.jsx "{\"input\":\"$OUT/file.json\"}" | show "build file"
ai 'var s=app.activeDocument.selection; s.length + \" \" + (s.length ? s[0].typename + \" \" + s[0].geometricBounds.join(\",\") : \"\")'
