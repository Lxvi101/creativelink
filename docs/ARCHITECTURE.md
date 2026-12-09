# CreativeLink architecture (v2)

CreativeLink moves artwork between **Illustrator, Photoshop, After Effects and Figma** as native, editable objects. It covers every pairing, Ai ↔ Ps included. The data format is [SCHEMA.md](../SCHEMA.md).

```
            ┌──────────── creativelink CLI (bin/creativelink.mjs) ─────────────┐
            │  transfer engine (src/transfer.mjs)                     │
            │   read(from) → creativelink/2 JSON (+PNGs) → build(to)       │
            └───────┬──────────────┬──────────────┬──────────┬───────┘
     osascript      │              │              │          │  HTTP /api/transfer
  do javascript     ▼              ▼              ▼          ▼  (auto-starts hub)
              Illustrator     Photoshop     After Effects   CreativeLink hub (src/hub)
              jsx/ai-*.jsx    jsx/ps-*.jsx  jsx/ae-*.jsx    ws://127.0.0.1:61813/ws
                                                            http://127.0.0.1:61813/ (web panel)
                                                                 │ WebSocket
                                                                 ▼
                                                            Figma plugin (figma/)
                                                            ui.html ⇄ code.js
```

- **Adobe apps** are driven from outside through their scripting engines. Nothing gets installed in them.
- **Figma** can only be reached through a plugin. The plugin's UI iframe keeps a WebSocket to the hub and relays requests to the main thread.
- **The hub** is a small local Node server: a WebSocket endpoint for the plugin, an HTTP API, and a web panel with buttons for every pairing. It runs the same transfer engine as the CLI. The CLI uses the hub only when Figma is involved, starting it in the background if needed.

## Engine contract (Ai, Ps, Ae: ExtendScript)

Every app has two entry scripts, run by `src/host.mjs` `runScript(app, script, args, workDir)`. The runner prepends `jsx/lib/json.jsx`, `jsx/lib/common.jsx` and `jsx/lib/<app>.jsx`, injects `CREATIVELINK_ARGS`, calls `main(args)` and reads the result file. Return `creativelinkError(code, message)` for expected failures and `creativelinkWarn(msg)` for warnings.

**`jsx/<app>-read.jsx`**: `main(args)`

| arg | meaning |
| --- | --- |
| `what` | `"layers"` (default), `"artboard"`, `"guides"`, `"swatches"`, `"file"` or `"sequence"` |
| `raster` | rasterize each top-level selected item instead of reading vectors and text |
| `rasterScale` | target pixels per model unit for rendered PNGs (≥ 1, e.g. 4.17 for a 300 ppi Photoshop target) |
| `mode` | `"physical"` or `"pixel"` (Photoshop only; see SCHEMA units) |
| `comps` | emit `comp` nodes for components/precomps where the app distinguishes them |
| `textOnPath` | `false` when the target can't build text on a path (Photoshop, Figma): readers send path text as an image. Absent or `true` otherwise (`TEXT_ON_PATH` in `src/transfer.mjs`) |
| `target` | the target app (`ai`, `ps`, `ae`, `figma`), absent for `creativelink dump`. Readers send richer data only to targets that can build it: `creativelinkTargetCan(args, cap)` in `jsx/lib/common.jsx`, table in SCHEMA.md ("Reader arguments that depend on the target") |
| `flatten` | with `raster`: render the whole selection as one image node |
| `tmpDir` | per-transfer folder; write PNGs here |

It returns a `creativelink/2` document of that `kind`. Error codes: `NO_DOCUMENT`, `NO_SELECTION`, `UNSUPPORTED` (this app can't read that kind), `UNSAVED` (a `file` read on a document that was never saved), `MODAL` (app busy with a dialog), `SCRIPT_ERROR` (including syntax errors, which the runner catches so no modal alert is left behind).

The Photoshop reader always exports pixels at the document's native resolution and ignores `rasterScale`.

**`jsx/<app>-build.jsx`**: `main(args)` with `{ input: "<path to document json>", mode, groupMode }`. It dispatches on `doc.kind` and returns `{ created: <count>, document: "<target doc name>" }`.

After Effects only:

| arg | meaning |
| --- | --- |
| `groupMode` | `"merge"` (default: one shape layer per top-level group), `"split"` (one layer per shape, groups as parent nulls) or `"single"` (everything in one shape layer) |
| `update` | restyle the selected layers and properties from the document instead of adding layers; returns `{ created: 0, updated: <count> }` |
| `scaleToComp` | scale the incoming artboard to the comp's width |
| `collapse` | collapse transformations on precomp layers |
| `placeholders` | add a disabled fill and stroke to shapes that have none |
| `assets` | footage folder: relative to the saved project (default `"./CreativeLink Assets"`), or absolute; an unsaved project uses `~/Documents/CreativeLink Assets` |

`jsx/ae-tools.jsx` `main({ tool })` runs a group tool on the selected layers: `precomp`, `decomp`, `toggle` or `delete`, and returns `{ summary }`. `collapse` (optional) collapses the new precomp layer; without it the tool uses the last `collapse` a build received (saved in Ae's settings).

Build rules:

- one undo step where the app allows it
- the new items end up selected
- nothing is ever saved
- never launch dialogs; if there's no document, create one sized to `doc.artboard`
- After Effects links footage instead of embedding it, so the Ae builder copies every image and sequence into a "CreativeLink Assets" folder (next to the saved project, otherwise in `~/Documents`) before importing
- the Ae builder shows an empty stand-in comp ("CreativeLink: building...") and sets `app.disableRendering` while it builds, then removes the stand-in before applying gradient presets (which need the target comp in the viewer). Nothing may rely on the active comp during a build. `args.standIn: false` turns this off for timing
- stroke `arrows`: Ae builds live heads (see SCHEMA.md); Ai and Ps expand them into shapes with `creativelinkExpandArrows` (`jsx/lib/common.jsx`); Figma writes vector-network caps
- text on a path: Ai and Ae build it natively; Ps and Figma make point text at the path's start (`creativelinkPathTextAsPoint`) and warn

**Support matrix** (R = read, B = build; "first frame" = builds the sequence's first frame as an image):

| kind | Ai | Ps | Ae | Figma |
| --- | --- | --- | --- | --- |
| layers | R B | R B | R B | R B |
| artboard | R B (new artboard) | R B (new document) | R (active comp) B (new comp) | R (frame) B (new frame) |
| guides | R B | R B | R B | R B (frame guides) |
| swatches | R B | R B | B (swatch layer) | R B (paint styles) |
| file | R (saved .ai) B (place) | R (saved .psd) B (place embedded) | B (import as comp) | — |
| sequence | B (first frame) | R (timeline frames → PNGs) B (first frame) | B (image sequence layer) | B (first frame) |

## Figma bridge protocol (hub ⇄ plugin)

The bridge is a WebSocket at `ws://127.0.0.1:61813/ws` carrying JSON text messages. Messages may be large (inline PNGs), up to 256 MB.

| direction | message |
| --- | --- |
| plugin → hub | `{ "type": "hello", "app": "figma", "name": "<file name>", "version": "1.0.3" }` |
| hub → plugin | `{ "type": "welcome", "version": "1.0.3" }` |
| hub → plugin | `{ "type": "request", "id": "r1", "op": "read", "args": { "what", "raster", "rasterScale", "mode", "comps", "textOnPath", "target", "flatten" } }` (`comps`: nested frames, components and instances become comps; `target` picks image `fit`, mattes and live booleans per `CREATIVELINK_TARGETS`; `flatten` with `raster`: one image of the whole selection) |
| hub → plugin | `{ "type": "request", "id": "r2", "op": "build", "doc": { …creativelink/2… } }` (images carry `data` + `ext`) |
| plugin → hub | `{ "type": "response", "id": "r1", "ok": true, "result": { … } }` or `{ "type": "response", "id": "r1", "ok": false, "error": { "code", "message" } }` |
| plugin → hub | `{ "type": "command", "id": "c1", "action": "transfer", "from": "figma", "to": "ae", "what": "layers", "raster": false, "scale": 2, "flatten": true, "groupMode": "merge", "comps": false, "switch": true }` (UI buttons). The plugin always sends its own settings: `scale` (export scale 1–4) for `what: "layers"`; `flatten: true` with `raster` when "Raster: one image of the whole selection" is on; `groupMode` (`"merge"` \| `"split"` \| `"single"`) and `comps` ("Figma frames to Ae precomps") for layers sent to After Effects; `switch` ("Switch to the target app after sending") on sends. Defaults: merge, no frame precomps, 2×, switch on, flatten on |
| plugin → hub | `{ "type": "command", "id": "c2", "action": "switch", "to": "ae" }` (clicking an app in the plugin header): bring that app to the front; answered with a `result` like a transfer |
| hub → plugin | `{ "type": "result", "id": "c1", "ok": true, "summary": "…", "warnings": [] }` (reply to a command) |
| hub → plugin | `{ "type": "apps", "apps": { "ai": { "running": true }, "ps": {…}, "ae": {…}, "figma": { "connected": true, "name": "…" } } }` (on connect and when it changes) |
| hub → plugin | `{ "type": "status", "level": "info" \| "warn" \| "error", "text": "…" }` |

The hub sends WebSocket pings every 20 s. The plugin reconnects every 1.5 s while disconnected. Only one Figma connection is active at a time; the newest wins.

Inside the plugin, the UI iframe and the main thread (`code.js`) talk with `postMessage`: `request`/`response` relay the hub's requests, `init` carries the file name and the window's saved settings, and `{ "type": "settings", "settings": { groupMode, comps, scale, switch, flatten } }` from the UI stores them with `figma.clientStorage` (key `creativelink.settings`, per user and machine).

**HTTP API** (same port):
- `GET /` serves the web panel (`web/index.html`).
- `GET /api/apps` returns the apps object.
- `POST /api/transfer` takes `{ from, to, what, raster, flatten, mode, scale, groupMode, update, switch, comps }` and returns `{ ok, summary, created, warnings }` or `{ ok: false, error: { code, message } }`. Options left out come from the settings (below). `switch: true` brings the target app forward afterwards when it's running.
- `POST /api/tool` takes `{ app: "ae", tool: "precomp" | "decomp" | "toggle" | "delete" }` and returns `{ ok, summary, warnings }`.
- `GET /api/settings` returns `{ ok, settings, file }`; `POST /api/settings` takes `{ settings }` (a partial update) and returns the result. Settings live in `~/.config/creativelink/config.json` (`src/settings.mjs`): `{ targets: { ai, ps, ae, figma }, scale, switch, ae: { groupMode, scaleToComp, collapse, placeholders, assets, comps } }`. The CLI uses the same file (`creativelink config`, `creativelink config set ae.groupMode single`).
- `GET /api/support` returns the support matrix (used by the web panel).
- `POST /api/read` takes `{ app, what, raster }` and returns a document with images written to disk (used by `creativelink dump figma`).
- The hub only accepts browser and WebSocket origins from localhost, `null` (the Figma plugin iframe) and `*.figma.com`.
- Sequences sent to Figma carry the first frame as `data`/`ext` plus `frameCount`.

## Transfer engine

`src/transfer.mjs` exports `transfer({ from, to, what = "layers", raster, mode, scale = 1, keep })`.

1. **Mode:** use `mode` if given. Otherwise `"pixel"` when Ae or Figma is involved, else `"physical"`.
2. **rasterScale:** for a Photoshop target in physical mode, ask Photoshop for the active document's ppi (`ps-info.jsx`) and use ppi / 72. Otherwise use `scale`.
3. **Read:** call the source engine, or for Figma send a bridge `request` with `op: "read"`, with `textOnPath` set from the target. Upgrade `creativelink/1` documents to `creativelink/2`.
4. **Images:** for a Figma target, inline them (`file` → `data`/`ext`). For a Figma source, write `data` to PNGs in the work dir and set `file`. After Effects gradients arrive with `stopsFrom: {file, y, x0, x1, premultiplied}` (a row of a rendered ramp) instead of stops; `resolveGradientStrips` (`src/gradients.mjs`) fits the stops before anything else sees the document.
5. **Build:** run the target engine with `{ input, mode }`, or send a bridge `request` with `op: "build"`.
6. **Result:** return the summary and the warnings from both sides.

## Repository layout and ownership

| path | contents |
| --- | --- |
| `bin/creativelink.mjs` | CLI |
| `src/host.mjs` | ExtendScript runner (Ai/Ps/Ae), app registry, frontmost app |
| `src/transfer.mjs` | transfer engine, Ae group tools (`runTool`) |
| `src/settings.mjs` | user settings shared by the CLI and the hub |
| `src/hub/` | hub server: `server.mjs` (HTTP + WebSocket), `ws.mjs` (dependency-free RFC 6455 server), `bridge.mjs` (Figma request/response) |
| `web/index.html` | web panel |
| `jsx/lib/{json,common}.jsx` | shared ExtendScript helpers |
| `jsx/lib/{ai,ps,ae}.jsx`, `jsx/{ai,ps,ae}-{read,build}.jsx`, `jsx/ps-info.jsx` | app engines |
| `figma/` | Figma plugin: `manifest.json`, `code.js` (main thread), `ui.html` (UI and socket) |
| `dev/` | fixtures, round-trip tests, script runner |
