# CreativeLink

Move artwork between **Illustrator, Photoshop, After Effects and Figma** as native, editable objects. Paths become shape layers, type stays live type, and groups, masks, gradients, strokes, layer styles, adjustment layers and effects carry over. Every pair works in both directions, Illustrator ↔ Photoshop included.

![The CreativeLink panel inside Illustrator, sending artwork to Photoshop](docs/images/creativelink-panel.png)

```
$ creativelink send ae            # from whichever app is in front, into After Effects
Illustrator -> After Effects: 10 layer(s) (6 shape, 2 text, 1 image, 1 group) in 3.5s
```

## Install

On a Mac with any of Illustrator, Photoshop, After Effects (2024 or later; tested with the 2027 releases) or the Figma desktop app, paste this into Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/Lxvi101/creativelink/main/install.sh | bash
```

The installer puts CreativeLink in `~/.creativelink` (using your Node.js 18+ if you have one, or a private copy if not), adds the `creativelink` command, and starts the onboarding:

| Step | What happens |
| --- | --- |
| Find your apps | Illustrator, Photoshop, After Effects and Figma in /Applications |
| Permission | macOS asks once whether CreativeLink may control each running app. Allow it |
| After Effects | turns on *Allow Scripts to Write Files and Access Network* |
| Panels | a CreativeLink panel in After Effects and Illustrator (*Window › Extensions › CreativeLink*, after a restart of the app) and a plugin in Photoshop (*Plugins › CreativeLink*) |
| Figma | Figma doesn't let other programs install plugins, so you import it once: the onboarding opens Figma, copies the plugin's path and shows the three clicks |
| Background service | runs CreativeLink's hub at login, so the panels and the Figma plugin always find it, and installs updates |

Run `creativelink setup` again whenever you add an app. `creativelink uninstall` removes everything except your settings.

**Updates** install themselves: the background service checks GitHub every few hours, downloads a new release next to the current one, switches over and restarts. `creativelink update` does it now; `creativelink config set autoUpdate false` turns it off. Releases are listed on the [Releases page](https://github.com/Lxvi101/creativelink/releases).

**From source:** `git clone https://github.com/Lxvi101/creativelink && cd creativelink && npm link && creativelink setup`. A checkout reports updates but never replaces itself.

## Use

| Command | What it does |
| --- | --- |
| `creativelink send [to]` | Sends from the frontmost app to `to`, or to that app's default target (`~/.config/creativelink/config.json`) |
| `creativelink <from>2<to>` | Any pair: `ai2ps ps2ai ai2ae ae2ai ps2ae ae2ps ai2figma figma2ai ps2figma figma2ps ae2figma figma2ae` |
| `creativelink hub` | Runs the hub: the web panel at http://127.0.0.1:61813/ and the Figma bridge |
| `creativelink status` | Shows which apps are running, whether Figma is connected, the background service and the version |
| `creativelink setup` | The onboarding (above); safe to run again |
| `creativelink update [--check]` | Installs the newest release now, or only checks |
| `creativelink service <start\|stop\|status>` | The background service |
| `creativelink uninstall` | Removes the panels, the service and the app (settings stay) |
| `creativelink dump <app> [file]` | Writes what an app would send, as CreativeLink JSON |
| `creativelink ae <tool>` | After Effects group tools on the selected layers: `precomp`, `decomp`, `toggle` (group visibility), `delete` (group layers, children stay in place) |
| `creativelink config [set <key> <value>]` | Shows or changes the settings, e.g. `creativelink config set ae.groupMode single` or `creativelink config set scale 2` |

| Option | |
| --- | --- |
| `--what <kind>` | `layers` (default), `artboard` (artboard ↔ comp ↔ document ↔ frame), `guides`, `swatches`, `file` (a saved .ai or .psd imported into Ae), `sequence` (Photoshop frame animation → Ae image sequence) |
| `--raster` | send layers as images |
| `--pixel` / `--physical` | Photoshop units: 1 pt = 1 px, or keep print size. The default is physical for Ai ↔ Ps and pixel whenever Ae or Figma is involved |
| `--scale <n>` | raster export scale (default: the `scale` setting, 1) |
| `--flatten` | send the whole selection as one image |
| `--merge` / `--split` / `--single` | After Effects group mode: one shape layer per top-level group (default), one layer per shape with a null for each group, or everything in one shape layer |
| `--update` | After Effects: restyle the selected layers and properties from the source selection instead of adding layers |
| `--switch` | bring the target app forward afterwards |
| `--keep` / `--json` | keep the temp folder, or print the result as JSON |

- **Undo:** each build is one undo step where the app allows it, and the new items stay selected.
- **No document open:** CreativeLink creates one the size of the source artboard, comp or frame.
- **Settings** (`~/.config/creativelink/config.json`, also editable in the web panel): default `send` targets, export `scale`, `switch`, and for After Effects `groupMode`, `scaleToComp` (fit the artboard to the comp width), `collapse` (collapse transformations on precomps), `placeholders` (hidden fill and stroke on shapes without one), `assets` (footage folder, relative to the saved project or absolute) and `comps` (Figma frames and components as precomps).

### Hotkeys and the web panel

Bind `creativelink send ae --switch`, `send ai`, `send ps` and `send figma` to keys. Ready-made Raycast scripts and instructions for Shortcuts.app and Keyboard Maestro are in [extras/](extras/README.md).

While `creativelink hub` runs, http://127.0.0.1:61813/ shows live app status and a button for every pair and kind, with options: export scale, switching to the target app, "One image" (rasterize the selection as one image), After Effects Merge / Split / Single, "Update selected in Ae", the four Ae group tools and the shared settings. The Figma plugin has its own Send/Pull buttons.

### Panels inside After Effects, Illustrator and Photoshop

`creativelink setup` installs them. By hand: `panels/install.sh install` (After Effects, Illustrator: restart them, then *Window › Extensions › CreativeLink*) and `panels/install.sh install-uxp` (Photoshop: *Plugins › CreativeLink*).

The After Effects and Illustrator panel is an unsigned CEP panel, so `install` also allows unsigned panels for the apps' CEP version. It shows the web panel's in-app layout (`/?host=ae|ai|ps`). It has a card per other app with its receive and send buttons first, then the Ae group tools, options and settings. When the hub isn't running, the panel offers **Start CreativeLink**. Photoshop 2027 no longer loads third-party CEP panels, so it gets a small UXP plugin instead. `uninstall` and `uninstall-uxp` revert both. Details and the Windows steps are in [extras/README.md](extras/README.md#in-app-panels).

## What carries over

| Model | Illustrator | Photoshop | After Effects | Figma |
| --- | --- | --- | --- | --- |
| Paths, compound paths, holes | paths, compound paths | shape layer (vector mask ops) | shape layer (Merge Paths for ops) | vector (winding rule) |
| Live rectangle/ellipse, polygon/star | detected (`hint`) | live rectangle and ellipse shape layers | native Rectangle/Ellipse/Polystar, Round Corners | native shapes |
| Live booleans (`boolean`), intersect | live Pathfinder group; intersect via Effect › Pathfinder | shape operations, intersect included | operand groups + Merge Paths | boolean operations |
| Fills and strokes, several per shape | stacked duplicates | extra shape layers | native | native |
| Linear/radial gradients | full vector | gradient fill | built via generated `.ffx` preset; read by measuring a rendered ramp | native |
| Stroke caps, joins, dashes, alignment | yes (alignment → center) | yes | yes | yes |
| Arrowheads (stroke `arrows`) | shapes grouped with the line | shapes grouped with the line | live heads that follow the path and its trim | native caps |
| Text: runs, fonts, size, tracking, leading, caps, super/subscript, underline/strike, alignment, rotation, point/area | yes | yes | yes (`characterRange`) | yes (no super/subscript in the API) |
| Text stroke, kerning, right-to-left, gradient fill | character stroke, kerning, RTL; gradient fill as text clipping a gradient rectangle | Stroke style, kerning, RTL, Gradient Overlay | per-character stroke, kerning, RTL; gradient rectangle matted by the text | text strokes and gradient fills (no kerning or RTL in the API) |
| Text on a path | path type (start/end brackets) | sent as an image; built as straight text | text with a mask path (margins) | sent as an image; built as straight text |
| Variable-font instances (`Inter_650wght`) | nearest named style (scripts can't set axes) | `fontDesignAxes` | native instance, else a "Font Axes" animator | nearest weight style |
| Groups, clip groups, masks | groups / clip groups | groups / vector masks / clipping stacks | merged shape layers (default), null parents (split) or one layer (single) / track mattes | groups / masks / clipping frames |
| Mattes (`matte`: alpha or luma, inverted, visible) | clip groups (text, compound and group clips); luma becomes alpha | clipping masks, vector and pixel masks | track mattes of any layer kind | mask layers (alpha, luminance) |
| Precomps / components (`comp`) | clipped group | masked group | precomp; a Figma component becomes one reused precomp with Essential Graphics text and per-instance overrides | clipping frame |
| Shadows, blur, layer styles (glow, bevel, stroke, satin, overlays) | drop shadow, inner and outer glow (live effects) | native layer styles | native layer styles; Drop Shadow and Gaussian Blur effects; background blur as an adjustment layer | shadows and blurs; glows as shadows |
| Adjustment layers (12 types) | skipped | native | adjustment layers with the matching effects | skipped |
| Opacity, blend modes, names, order | yes | yes | yes | yes |
| Images, unsupported art, layer effects | embedded image; linked files keep their original (`source`) | smart object | footage copied to the assets folder, reused and reloaded on re-transfer; linked originals imported; Figma fill/fit/crop/tile with a crop matte and image filters | image fill with its scale mode |
| Artboard / guides / swatches | artboard / guides / swatches | document / guides / swatches | comp / guides / swatch layer | frame / guides / paint styles |

## Known limits

- **After Effects can't hand gradient colours to scripts.** When the project is saved and unchanged, CreativeLink reads the exact stops from the saved `.aep`. Otherwise it measures them: each gradient is rendered once as a flat ramp and the stops are fitted from the pixels (exact for the usual 8-bit stops). Gradients with a highlight, or with Ae's gradient Scale/Rotation set, still travel as images. Copying a gradient to the clipboard doesn't help: Ae 27 puts no gradient data there.
- **Illustrator scripting sees only an object's basic fill and stroke.** Extra appearance-panel fills, strokes and live effects are invisible to it, so CreativeLink expands a copy of symbols, blends and appearance groups to read them. Scripts can't set gradient character fills (gradient text is built as live text clipping a gradient rectangle), opacity masks (luma mattes become alpha clips) or stroke alignment.
- **Photoshop:** adjustment layers and layer styles go natively to After Effects and Photoshop; other targets get styled layers as images and skip adjustment layers. Pattern overlays always travel as images, and Brightness/Contrast's new "Light" values aren't sent. Inside/outside strokes become centered in Illustrator, with a warning.
- **Figma:** the plugin API can't set superscript, subscript, baseline shift or text scale, and has no kerning or paragraph direction. Elliptical radial gradients become circular, with a warning. The plugin is tested against a mock of the Figma API, not yet in Figma itself.
- **Untested:** importing an `.ai` file into After Effects (a layered PSD is tested), Illustrator envelopes, Live Paint and repeats for auto-expand.
- **Fonts** are matched by PostScript name, with fallbacks by family and style. Fonts an app can't see (for example Myriad Pro in Ae) fall back with a warning. Illustrator and Figma scripts can't set variable-font axes, so instances become the nearest named style, with a warning.
- **Text on a path** only exists in Illustrator and After Effects. Sent to Photoshop or Figma, it travels as an image.
- **Windows:** the Ai/Ps paths are wired up but untested; After Effects and Figma aren't wired up on Windows yet.

## How it works

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the transfer format in [SCHEMA.md](SCHEMA.md).

```
CLI / hub ──osascript──► Illustrator, Photoshop, After Effects   (ExtendScript: jsx/<app>-read.jsx, jsx/<app>-build.jsx)
    └────WebSocket─────► Figma plugin                             (figma/code.js + figma/ui.html)
```

A reader turns the selection into one JSON document (points, y-down, artboard-relative, back to front) plus PNGs for anything rendered. A builder turns that document into native objects. Readers and builders only share the format, so every pair works.

The hard parts, with what CreativeLink does about each (details in the source comments):

- **Photoshop:**
  - Action Manager `set workPath` is refused from ExtendScript. Paths go in through the DOM (points at document resolution; `leftDirection` is the outgoing handle).
  - A layer made while a group is targeted lands inside that group, so leaves are created flat and grouped afterwards.
  - Name, opacity and blend mode need separate `set` calls.
  - Default gradient keys are omitted from descriptors.
  - Intersect reads back as `interfaceIconFrameDimmed`, a stringID collision.
- **Illustrator:**
  - Chained `?:` mis-evaluates (in every ExtendScript host: `a ? b : c ? d : e` runs as `(a ? b : c) ? d : e`).
  - Gradient-only transforms live in `GradientColor.matrix`, and only the first per object applies, so gradients are fitted with one matrix.
  - Opening a scratch document invalidates DOM references.
  - Scripts that don't suppress alerts can stall for minutes.
- **After Effects:**
  - Gradient colours can't be set or read. CreativeLink writes a RIFX `.ffx` preset with correct chunk sizes to set them, and reads them by rendering each gradient as a ramp in a scratch comp and fitting stops to the pixels (`src/gradients.mjs`).
  - Fonts Ae doesn't have (Myriad Pro ships only with Ai and Ps) and group blend modes or effects a null can't hold are noted in the layer comment, so the next transfer sends the original values on.
  - There's no comp-space API, so transforms are baked by hand.
  - `saveFrameToPng` writes premultiplied alpha, which CreativeLink un-premultiplies.
  - Footage is linked, not embedded, so images are copied to "CreativeLink Assets".
  - The comp in the viewer redraws after every scripted change, so builds show an empty stand-in comp with rendering off (about twice as fast).
  - Adding a property invalidates references to its siblings, so the builder keeps property paths instead.
- **Figma:** fonts must be awaited; `figma.mixed` values are split into runs; strokes are outlined where needed; images over 4096 px are scaled down.

## Tests

| Script | Covers |
| --- | --- |
| `dev/roundtrip.sh` | Ai fixture → Ps → Ai, 10/10 objects identical |
| `dev/smoke.sh` | Ai → Ae → Ps → Ai through the CLI (10/10 identical), plus artboards and guides |
| `dev/ps-roundtrip.sh`, `dev/ai-ps-features.sh`, `dev/ai-kinds.sh` | Photoshop-native content, features and kinds |
| `dev/ae-roundtrip.mjs` | After Effects build and read, native Ae content |
| `node dev/features-live.mjs` | arrowheads, text on a path and variable-font instances, built and read back in Ae, Ai and Ps |
| `node dev/ae-parity-live.mjs`, `node dev/ae-workflow-live.mjs` | After Effects: adjustment layers, layer styles, image fit/filters/footage reuse, text stroke/kerning/RTL/gradient fills, polystars, booleans, mattes; group modes, update mode, group tools, components and Essential Graphics, settings, file import, guide nodes |
| `node dev/ai-parity-live.mjs`, `node dev/ps-parity-live.mjs` | Illustrator and Photoshop parity features, built in scratch documents and read back |
| `node dev/parity-cross.mjs [ps] [ai] [figma]` | across apps through the transfer engine: Ps → Ae → Ps, Ai → Ae → Ai, and a Figma scene (mock API) → Ae, Ps and Ai |
| `node dev/hub-test.mjs`, `node dev/cli-test.mjs`, `node --test dev/settings-test.mjs` | hub, WebSocket server, bridge, transfer engine, CLI, settings and the target capability tables |
| `node dev/figma-test.mjs`, `node dev/figma-ui-test.mjs` | Figma plugin logic against a mock API, and its socket client |
| `node dev/web-panel-test.mjs`, `node dev/panels-test.mjs` | the web panel (full and in-app layouts) against a mock hub; the CEP panel, `panels/install.sh` and the UXP plugin |
| `node dev/common-test.mjs` | shared JSX helpers: curve lengths, path-text positions, trimming, arrowheads, font names |
| `node dev/gradients-test.mjs` | PNG decoding and fitting gradient stops to rendered ramps |
| `npm test` | every test above that doesn't need an Adobe app |

The app tests create their own scratch documents and close them without saving. `dev/run-script.mjs <app> <file.jsx> '<json>'` runs any JSX file in an app with the CreativeLink libraries loaded.

## License

MIT. Adobe, Illustrator, Photoshop and After Effects are trademarks of Adobe; Figma is a trademark of Figma, Inc. CreativeLink isn't affiliated with either.
