# CreativeLink transfer format (`creativelink/2`)

Every transfer is one JSON document. A **reader** produces it in the source app and a **builder** consumes it in the target app. Readers and builders never know about each other; this file is the whole contract.

## Units and coordinates

- **Unit:** the model unit is called `pt`.
  - Illustrator: 1 unit = 1 pt (times `scaleFactor` for large-canvas documents).
  - After Effects and Figma: 1 unit = 1 px. They are pixel apps and ignore `mode`.
  - Photoshop depends on `mode`. `"physical"` gives `px = unit × ppi / 72` (keeps print size; the default for Ai ↔ Ps). `"pixel"` gives `px = unit` (the default whenever Ae or Figma is involved, so pixels map 1:1).
- **Origin:** the top-left of the source **artboard**. That is the Illustrator artboard under the selection, the Photoshop artboard containing the selection or else the canvas, the active Ae comp, or the Figma top-level frame containing the selection. For a loose Figma selection it is the top-left of the selection's bounds, so the content lands on the target artboard.
- **Axes and rotation:** y points **down**. Rotation is in degrees, **clockwise positive**.
- **Geometry is absolute:** every path point, text anchor and image box is in artboard coordinates with all parent and own transforms baked in. `rotation` fields are extra information for apps that keep rotation as a property (text, images, parametric hints). The geometry already includes it.
- **Order:** `nodes`, `children`, `fills` and `strokes` run **back to front**; index 0 is bottom-most.
- **Colours:** `rgb` is 0–255 sRGB. Every opacity is 0–1.

## Envelope

```jsonc
{
  "format": "creativelink/2",
  "kind": "layers" | "artboard" | "guides" | "swatches" | "file" | "sequence", // default "layers"
  "source": "illustrator" | "photoshop" | "aftereffects" | "figma",
  "unit": "pt",
  "mode": "physical" | "pixel",            // as read; builders get the transfer's mode in args
  "document": "poster.ai",                 // informational
  "artboard": Artboard,                    // always present
  "warnings": ["..."]
  // plus kind-specific fields below
}
```

`Artboard`:
```jsonc
{ "name": "Artboard 1", "width": 1920, "height": 1080,
  "background": Paint | null,              // frame/comp/artboard background, if any
  "frameRate": 30, "duration": 10 }        // seconds; Ae comps and Ps timelines, optional elsewhere
```

| `kind` | Extra fields | Builders create |
| --- | --- | --- |
| `layers` | `nodes: Node[]` | native layers/objects at the coordinates |
| `artboard` | none (the `artboard` itself) | Ai: a new artboard right of the others. Ps: a new document. Ae: a new comp (size, fps, duration, bg colour). Figma: a new frame |
| `guides` | `guides: [{ "orientation": "horizontal" \| "vertical", "position": 120 }]`, plus optional `nodes: [Node]` for guide objects that aren't straight lines (Illustrator rectangle or path guides), each with `"guide": true` | guides on the active artboard/comp/frame (`position` from its top-left). Guide `nodes`: Ai builds them as guides, Ae as guide layers with a guide-coloured stroke (and reads those layers back as guide `nodes`); Ps and Figma skip them with a warning |
| `swatches` | `swatches: [{ "name": "Brand red", "rgb": [230, 40, 40] }]` | Ai: swatches. Ps: swatches. Ae: a "CreativeLink swatches" shape layer with one named colour per group (Ae has no swatch API). Figma: paint styles |
| `file` | `path`, `fileType: "ai" \| "psd" \| "pdf"` | Ae: imports the file as footage (layered for PSD/AI) into the active comp. Others: place/open it |
| `sequence` | `nodes: [SequenceNode]` | Ae: an image-sequence layer. Others: the first frame as an image |

## Nodes

Common fields on every node:

```jsonc
{
  "kind": "group" | "comp" | "shape" | "text" | "image" | "sequence" | "adjustment",
  "name": "Layer name",
  "id": "source-specific id",              // optional, for update/debug
  "opacity": 1,
  "fillOpacity": 1,                        // optional: Photoshop "Fill" opacity (content only, not layer styles)
  "blendMode": "normal",                   // see list below
  "effects": [Effect]                      // optional
}
```

Blend modes use the Photoshop Action Manager names:
`normal`, `dissolve`, `darken`, `multiply`, `colorBurn`, `linearBurn`, `darkerColor`, `lighten`, `screen`, `colorDodge`, `linearDodge`, `lighterColor`, `overlay`, `softLight`, `hardLight`, `vividLight`, `linearLight`, `pinLight`, `hardMix`, `difference`, `exclusion`, `subtract`, `divide`, `hue`, `saturation`, `color`, `luminosity`, `passThrough` (groups only). A builder maps unknown modes to `normal` and adds a warning.

### group
```jsonc
{ "kind": "group", "children": [Node],
  "mask": [Subpath],          // optional vector clip (Ai clip group, Ps group vector mask, Figma clipsContent/mask)
  "role": "frame" | "component" | "instance" | "artboard" }   // optional hint
```
A Figma frame with a fill becomes a group whose first child is a `shape` named `"<frame> background"`, plus `mask` = the frame rectangle when `clipsContent` is set.

**Mattes.** A group may also carry `matte`, for clipping that a vector `mask` can't express:
```jsonc
"matte": { "node": Node,                  // any node (shape, text, group, image, …) in the same coordinates
           "type": "alpha" | "luma",      // alpha: the node's coverage; luma: its luminance
           "inverted": false,
           "visible": false }             // true: the matte's own artwork is drawn too, below the children
```
- Who sends it: After Effects track mattes of any layer kind (luma, inverted, and mattes whose layer is still shown); Figma mask layers that aren't a plain shape, luminance masks, and masks whose name contains "VISIBLE" (`visible: true`); Illustrator clip groups whose clipping path is text or a group (`visible` when the clip path has a fill or stroke; a path or compound clipping path stays a vector `mask`, and when it is painted a copy of it is also sent as the group's bottom child); Photoshop clipping masks (the base layer is the matte, `visible: true`) and pixel masks on groups, text and smart objects (the mask rendered as a grey PNG `image` node, `type: "luma"`).
- Builders: Ae makes the node's layer (a precomp when the node is a group) the track matte of every child (alpha or luma, inverted); with `visible` that matte layer stays switched on below the children (Ae 2023+ draws a switched-on matte layer and still uses it as the matte, so no copy is needed). The Ae reader sends hidden plain shape alpha mattes as `mask`, as before, and every other track matte as `matte`. Ai makes a clip group (shapes, text and groups can clip; Ai scripts can't make opacity masks, so a luma matte becomes an alpha clip with a warning, an inverted shape matte an even-odd hole in a cover rectangle, and inverted non-shape or image mattes are skipped with a warning). Ps uses a clipping mask for alpha mattes with `visible`, otherwise a layer mask (a vector mask when the matte is a shape, a pixel mask for images and luma). Figma uses a mask layer (`maskType` ALPHA or LUMINANCE).
- `mask` and `matte` may both be present; both clip.

### comp
```jsonc
{ "kind": "comp", "x": 0, "y": 0, "width": 400, "height": 300, "children": [Node], "background": Paint | null }
```
- **Ae:** a precomp of that size placed at x/y. Children are in the comp's coordinates, i.e. relative to the comp's own top-left.
- **Other builders:** a group clipped to the rectangle, with children offset by x/y.
- **Components:** a Figma component or instance read as a comp carries
  `"component": { "main": "<main component id>", "name": "Button" }` and
  `"overrides": [{ "id": "<id of a text node inside the main component>", "text": "Buy now" }]`.
  Text nodes inside it carry `id` = the corresponding text node of the main component.
  After Effects builds one precomp per main component (its comment holds the main id), reuses it for every later instance (also on later transfers), adds each text layer's Source Text to the comp's Essential Graphics (named after the layer), and sets each instance's `overrides` on its layer. Its reader sends such a precomp layer back with `component`, the text nodes' `id`s and, as `overrides`, the Essential Properties that differ from the component's text. Other builders ignore `component` and build the children.
- **Who emits it:** Ae readers for precomp layers. Figma readers for nested frames, components and instances only when asked (`args.comps`, the "Figma frames to Ae precomps" setting); a component or instance read as a comp (also a `_` one) carries `component`. Any reader for names starting with `_`.

### shape
```jsonc
{
  "kind": "shape",
  "subpaths": [Subpath],
  "fills": [Paint],           // [] = no fill
  "strokes": [Stroke],        // [] = no stroke
  "hint": { "type": "rect", "x": 10, "y": 10, "width": 100, "height": 50, "radius": [4, 4, 4, 4], "rotation": 0 }
        | { "type": "ellipse", "x": 10, "y": 10, "width": 80, "height": 80, "rotation": 0 }   // optional
        | { "type": "polygon", "x": 0, "y": 0, "width": 100, "height": 100, "points": 6, "radius": 0, "rotation": 0 }
        | { "type": "star", "x": 0, "y": 0, "width": 100, "height": 100, "points": 5, "innerRatio": 0.382, "radius": 0, "rotation": 0 },
  "boolean": { "op": "add" | "subtract" | "intersect" | "xor", "operands": [Node] }   // optional live boolean
}
```
- **`Subpath`:** `{ "closed": true, "op": "add" | "subtract" | "xor" | "intersect", "points": [[ax, ay, inX, inY, outX, outY], ...] }`. Points are absolute; `in` is the incoming handle and `out` the outgoing one. `op` says how the subpath combines with everything before it.
- **`hint`:** describes the unrotated box. `x`/`y` are the box's top-left before rotation, and rotation is about the box centre. A builder that supports live shapes (Ae rect/ellipse/polystar, Figma rect/ellipse/polygon/star, Ps live rectangles and ellipses) may use it. Otherwise `subpaths` wins.
  - `polygon` and `star` (Figma's polygon and star): `points` corners; vertex *i* sits at angle −90° + *i*·360°/`points` on the ellipse inscribed in the box (a star alternates outer and inner vertices, the inner ones on the ellipse scaled by `innerRatio`). `radius` is the corner rounding (Figma `cornerRadius`, Ae Round Corners). Ae builds a live polystar (squashed by a nested group scale when the box isn't square) and Round Corners with a cut of `radius` / tan(θ/2), θ the interior angle at the outer vertices; its reader turns that back into the hint and rounds the subpath's corners with circular arcs.
  - A builder that uses a hint should check it against `subpaths` (bounds within about 1 unit) and fall back to the subpaths when they disagree.
- **`boolean`:** a live boolean (Figma boolean operation, Illustrator compound shape, Ae Merge Paths). `subpaths` is still the flattened result and the shape's `fills`/`strokes` paint it. `operands` are the inputs, back to front, as nodes with their own geometry (shapes, or nested booleans); their own paints are ignored. `op` combines each operand with everything below it, so the first operand is the base: Figma's subtract (the bottom child minus the others) is `op: "subtract"` with the bottom child first. Builders that can keep it live (Ae Merge Paths, Figma `booleanOperate`, Ai Live Pathfinder, Ps shape operations) do; others use `subpaths`. Ai builds a group of the operands with an Effect > Pathfinder effect and tags it in the group's `note` (`creativelink:boolean <op>`), which is how the Ai reader recognizes it again (scripts can't see live effects); other Ai live booleans and compound shapes are read flattened.

`Paint`:
```jsonc
{ "type": "solid", "rgb": [r, g, b], "opacity": 1, "blendMode": "normal" }
{ "type": "gradient", "gradient": "linear" | "radial",
  "start": [x, y], "end": [x, y],          // linear: full vector; radial: centre → a point on the radius
  "stops": [{ "at": 0, "mid": 0.5, "rgb": [r, g, b], "opacity": 1 }],
  "opacity": 1, "blendMode": "normal" }
```
Image fills are not a paint type. Readers turn them into a clipped group: a `group` with `mask` set to the shape and an `image` child.

`Stroke`:
```jsonc
{ "paint": Paint, "width": 2, "cap": "butt" | "round" | "square", "join": "miter" | "round" | "bevel",
  "miterLimit": 4, "dashes": [6, 3], "dashOffset": 0, "align": "center" | "inside" | "outside",
  "arrows": [Arrow, Arrow] }   // optional: [start, end]
```
- **`arrows`:** arrowheads at the ends of an open path. Each is `"none"`, `"line"` (open chevron), `"triangle"`, `"reverseTriangle"` (flat side at the tip), `"circle"` or `"diamond"`, matching Figma's stroke caps. The start head sits on the first point of the first open subpath and the end head on the last point of the last open subpath. Sizes scale with the stroke width.
  - Figma reads and writes them as stroke caps.
  - After Effects builds live heads: an "Arrowheads" group whose heads follow the line's end points and its "Arrow trim" Trim Paths, and reads that structure back as `arrows`.
  - Illustrator and Photoshop can't script arrowheads, so they get the line plus one filled (or, for `line`, stroked) shape per head, grouped. The line is shortened under triangle heads so its end doesn't show at the tip.

### text
```jsonc
{
  "kind": "text",
  "text": "Hello\rworld",                  // \r separates paragraphs
  "runs": [{
    "from": 0, "to": 5,                    // UTF-16 indices into text
    "font": "Inter-Bold",                  // PostScript name (authoritative)
    "family": "Inter", "style": "Bold",    // optional, for Figma and font fallback
    "size": 36, "rgb": [20, 20, 20], "opacity": 1,
    "tracking": 0,                         // 1/1000 em
    "leading": null,                       // null = auto
    "baselineShift": 0, "hScale": 100, "vScale": 100,
    "caps": "normal" | "allCaps" | "smallCaps",
    "baseline": "normal" | "superscript" | "subscript",
    "underline": false, "strike": false,
    "axes": { "wght": 650 },               // optional, see below
    "axisVector": [14, 650],               // optional, see below
    "stroke": { "rgb": [r, g, b], "opacity": 1, "width": 1, "overFill": true },  // optional text stroke
    "kerning": "metrics" | "optical" | "none",   // optional auto kerning; absent = "metrics"
    "kern": 0                              // optional manual kerning after each character, 1/1000 em
  }],
  "align": "left" | "center" | "right" | "justifyLeft" | "justifyCenter" | "justifyRight" | "justifyAll",
  "direction": "ltr" | "rtl",              // optional paragraph direction; absent = "ltr"
  "fills": [Paint],                        // optional glyph paint that runs can't express (a gradient)
  "rotation": 0,
  "frame": { "type": "point", "x": 220, "y": 260 }                          // first baseline anchor
         | { "type": "area", "x": 60, "y": 90, "width": 115, "height": 72 } // unrotated box top-left
         | { "type": "path", "path": Subpath, "start": 0, "end": 400 }      // text on a path
}
```
Point text rotates about its anchor, and area text about its box centre.

**Stroke, kerning, direction, gradient fills.**
- `stroke` is the character outline: Illustrator character stroke, After Effects `applyStroke`/`strokeColor`/`strokeWidth` (`overFill` = stroke over fill), Figma text strokes (one for the node; the first run's wins; `width` is a centred stroke, so Figma's OUTSIDE stroke of weight w is `width: 2w, overFill: false` and CENTER is `overFill: true`), Photoshop a Stroke layer style for the whole layer (outside with size `width`/2 when `overFill` is false, centred with size `width` when true; Photoshop's reader reads those two back as the runs' `stroke` and keeps an inside or blended Stroke style as an effect).
- `kerning` is the auto-kerning method (Ai `kerningMethod`, Ps `autoKern`, Ae `autoKernType`); `kern` is manual kerning in 1/1000 em. Figma has neither and ignores them. In Photoshop manual kerning replaces auto kerning, so a run with `kern` reads back with `kerning: "none"`.
- `direction: "rtl"` is a right-to-left paragraph (Ai, Ps and Ae paragraph direction). Figma lays out bidirectional text by itself and ignores it.
- `fills` paints the glyphs when a run colour can't (a gradient). Runs still carry `rgb`, the first stop's colour, for builders that can't use it. Ae builds a gradient rectangle with the text as its alpha matte, Ai live text clipping a gradient rectangle named "<text> gradient fill" (a gradient character fill set by script renders black in Ai 31; the Ai reader turns the pattern back into `fills`), Ps a Gradient Overlay layer style, Figma text fills.

**Text on a path.** `path` is the baseline path in the direction the text reads; a flipped text simply has the path reversed. `start` and `end` are distances along the path (model units) of the start and end brackets, defaulting to 0 and the path length. `align` places the text within them: `left` from `start`, `right` up to `end`, `center` midway. `rotation` is 0.
- Illustrator and After Effects read and build it: Illustrator's path type (its start and end brackets), After Effects' text with a mask as the Path Option (First and Last Margin).
- Photoshop and Figma can't script it. When either is the target, the reader sends path text as an image (readers get `args.textOnPath: false`). A builder that still receives one makes point text at the path's start and warns.

**Variable fonts.** A run whose font is a variable-font instance that isn't a named style has a generated PostScript name such as `Inter_650.000wght_0ital`, which is what Adobe apps report. Readers then add:
- `axes`: the axis values by tag, parsed from that name.
- `axisVector`: the complete design vector in the font's own axis order, when the source app exposes it (Illustrator `axisVector`, Photoshop `fontDesignAxes`, After Effects `designVector`).

Builders:
- After Effects resolves generated names directly. If it can't, it uses `family` + `style` and adds a "Font Axes" text animator per run (one `addVariableFontAxis` per tag).
- Photoshop sets `fontDesignAxes` from `axisVector`.
- Illustrator scripts can't set axes: the nearest named instance of the family is used (by `axisVector`), with a warning.
- Figma gets the family's named style closest to `wght`, with a warning.

### image
```jsonc
{ "kind": "image", "file": "/tmp/creativelink-x/img-1.png",   // or "data" + "ext" (see Transport)
  "x": 520, "y": 10, "width": 60, "height": 60, "rotation": 0,
  "key": "figma:12:34:0",                  // optional stable asset id (re-transfers update the same footage)
  "fit": { "mode": "fill" | "fit" | "crop" | "tile" | "stretch",   // optional: original image + scale mode
           "imageWidth": 1200, "imageHeight": 800,
           "transform": [[1, 0, 0], [0, 1, 0]],   // crop only: Figma imageTransform
           "scale": 1 },                           // tile only: Figma scalingFactor
  "filters": { "exposure": 0, "contrast": 0, "saturation": 0, "temperature": 0, "tint": 0,
               "highlights": 0, "shadows": 0 },    // optional, Figma image adjustments, −1…1
  "source": { "file": "/Users/me/art/photo.psd", "type": "psd" } }   // optional original linked file
```
- **Box:** `x`/`y`/`width`/`height` describe the unrotated box. Rotation is about its centre.
- **Baking:** pixels already include the node's own effects when the reader rasterized it. In that case the reader drops `effects` and sets `opacity: 1`.
- **`fit`:** `file` is then the original, uncropped image (`imageWidth` × `imageHeight` pixels) and the box is the frame it is shown in. `fill` scales it to cover the frame and centres it; `fit` scales it to fit inside and centres it; `stretch` squeezes it to the frame; `tile` repeats it at `scale` × its pixel size from the frame's top-left; `crop` uses `transform`, Figma's `imageTransform`: an affine map from the frame's unit square to the image's unit square (the identity shows the whole image stretched to the frame). Every mode is clipped to the frame. Ae builds the image layer scaled and positioned by mode (true cover/contain; `tile` adds Motion Tile) with a crop matte when the image leaves the frame, and the filters as effects (saturation → Color Balance (HLS), contrast → Brightness & Contrast, exposure → Exposure; temperature, tint, highlights and shadows → Lumetri Color, × 100, approximate). Figma builds an image paint with that `scaleMode`. The Figma reader sends the image paint's original bytes (WebP, HEIC and AVIF re-encoded as PNG) with `key` `figma:<node id>:<fill index>`. Readers send `fit` only to targets that can use it (see Reader arguments); other targets get the rendered, cropped PNG as before.
- **`key`:** identifies the image across transfers (source app, document, node and fill; Photoshop: `ps:<documentID>:<layerID>`, a flattened selection joins the layer ids with `-`, a layer-mask image adds `:mask`). After Effects reuses the footage item with that key and reloads it from the new file instead of importing a duplicate, so every layer using it updates.
- **`source`:** the original file behind an Illustrator linked or placed image (`psd`, `ai`, `pdf`, `png`, `jpg`, `tif`…). `file` is still a rendered PNG. After Effects imports `source.file` when it exists and scales it to the box; other builders use `file`.

### sequence
```jsonc
{ "kind": "sequence", "files": ["/tmp/creativelink-x/seq-0001.png", ...], "frameRate": 24,
  "x": 0, "y": 0, "width": 1080, "height": 1080,
  "startTime": 0,                          // optional, seconds into the comp/timeline
  "key": "ps:12:5" }                       // optional stable id; Ae reloads the existing footage
```
Photoshop sends one sequence per timeline (video or animated) layer, each rendered full-canvas, with the layer's `startTime` (the start of the timeline's work area; 0 for frame animations). After Effects reuses a sequence item with the same `key`: it reloads it and adds no second layer when one already uses it in the comp.

### adjustment
```jsonc
{ "kind": "adjustment", "name": "Levels 1", "opacity": 1, "blendMode": "normal",
  "adjustment": { "type": "levels", ... },   // see below
  "mask": [Subpath] }                         // optional vector mask (absolute coordinates)
```
An adjustment layer changes everything below it in its group or comp. Values use Photoshop's ranges:

| `type` | fields |
| --- | --- |
| `brightnessContrast` | `brightness` (−150…150), `contrast` (−50…100), `legacy` |
| `hueSaturation` | `hue` (−180…180), `saturation` (−100…100), `lightness` (−100…100), `colorize` (master channel only) |
| `levels` | `inputBlack`, `inputWhite`, `gamma`, `outputBlack`, `outputWhite` (0–255, gamma 0.1–9.99) for the composite, plus optional `red`, `green`, `blue` objects of the same shape |
| `exposure` | `exposure`, `offset`, `gamma` |
| `vibrance` | `vibrance`, `saturation` (−100…100) |
| `colorBalance` | `shadows`, `midtones`, `highlights`: each `[cyanRed, magentaGreen, yellowBlue]` (−100…100); `preserveLuminosity` |
| `photoFilter` | `rgb`, `density` (0–100), `preserveLuminosity` |
| `channelMixer` | `red`, `green`, `blue`: each `[fromRed, fromGreen, fromBlue, constant]` (−200…200); `monochrome` |
| `invert` | none |
| `posterize` | `levels` (2–255) |
| `threshold` | `level` (1–255) |
| `selectiveColor` | `method`: `"relative"` \| `"absolute"`; `reds`, `yellows`, `greens`, `cyans`, `blues`, `magentas`, `whites`, `neutrals`, `blacks`: each `[cyan, magenta, yellow, black]` (−100…100) |

- Photoshop reads them and sends them to After Effects and Photoshop only; other targets get them merged into the pixels of a flattened image or skipped, as today. A pixel mask on an adjustment layer is not sent (Photoshop's reader warns when it hides anything); a vector mask is.
- After Effects builds an adjustment layer the size of the comp with the matching effects (`ADBE Brightness & Contrast 2`, `ADBE HUE SATURATION`, `ADBE Pro Levels2`, `ADBE Exposure2`, `ADBE Vibrance`, `ADBE Color Balance 2`, `ADBE PhotoFilterPS`, `ADBE CHANNEL MIXER`, `ADBE Invert`, `ADBE Posterize`, `ADBE Threshold2`, `ADBE SelectiveColor`) and the mask as layer masks. Values outside Ae's ranges are clamped with a warning (Levels gamma ≤ 5). Photoshop builds the native adjustment layer.
- The After Effects reader sends an adjustment layer back as `adjustment` nodes (one per effect) when every effect maps exactly (also `ADBE Color Balance (HLS)` → `hueSaturation`; Photo Filter only with a custom colour) and the layer covers the comp; otherwise it skips it with a warning, as before.

### Effect
```jsonc
{ "type": "dropShadow" | "innerShadow", "rgb": [0, 0, 0], "opacity": 0.5, "blendMode": "multiply",
  "x": 0, "y": 4, "blur": 8, "spread": 0, "noise": 0 }
{ "type": "layerBlur" | "backgroundBlur", "radius": 8 }
// Photoshop layer styles (all sizes in model units, percentages 0–100):
{ "type": "outerGlow", "rgb": [255, 255, 190], "opacity": 0.75, "blendMode": "screen",
  "size": 5, "spread": 0, "range": 50, "noise": 0, "jitter": 0, "technique": "softer" | "precise",
  "gradient": Paint }                      // optional: a gradient glow instead of rgb
{ "type": "innerGlow", ...as outerGlow, "choke": 0, "source": "edge" | "center" }   // choke instead of spread
{ "type": "bevel", "style": "innerBevel" | "outerBevel" | "emboss" | "pillowEmboss" | "strokeEmboss",
  "technique": "smooth" | "chiselHard" | "chiselSoft", "depth": 100, "direction": "up" | "down",
  "size": 5, "soften": 0, "angle": 120, "altitude": 30,
  "highlight": { "rgb": [255, 255, 255], "opacity": 0.75, "blendMode": "screen" },
  "shadow": { "rgb": [0, 0, 0], "opacity": 0.75, "blendMode": "multiply" } }
{ "type": "stroke", "rgb": [0, 0, 0], "opacity": 1, "blendMode": "normal", "size": 3,
  "position": "outside" | "inside" | "center", "paint": Paint }   // optional gradient paint instead of rgb
{ "type": "satin", "rgb": [0, 0, 0], "opacity": 0.5, "blendMode": "multiply", "angle": 19,
  "distance": 11, "size": 14, "invert": true }
{ "type": "colorOverlay", "rgb": [255, 0, 0], "opacity": 1, "blendMode": "normal" }
{ "type": "gradientOverlay", "paint": Paint, "opacity": 1, "blendMode": "normal",
  "style": "linear" | "radial" | "angle" | "reflected" | "diamond", "angle": 90, "reverse": false,
  "align": true, "scale": 100, "offset": [0, 0] }   // paint: a gradient Paint; only its stops are used
```
Angles are Photoshop's (degrees, counter-clockwise, light coming from), already resolved from the global light.

- **Layer styles** (`outerGlow` … `gradientOverlay`): Photoshop reads them, and sends them as effects to After Effects and Photoshop (which apply them as native layer styles) and rasterizes the layer for other targets, as before. After Effects applies them through its Layer Styles menu commands. A second `innerShadow` becomes an Inner Glow in After Effects, which allows one Inner Shadow per layer. `backgroundBlur` becomes an adjustment layer with a Gaussian Blur below the layer in After Effects.
  - After Effects details: a `dropShadow` stays the Drop Shadow effect unless it has `spread`, `noise` or a blend mode other than normal/multiply (then it is the style). Node `fillOpacity` is the styles' Blending Options Fill Opacity (a layer without other styles gets a switched-off Color Overlay so the option exists). Gradient glows and overlays get their colours through the gradient preset writer; the Stroke style has no gradient, so a gradient `paint` uses its first colour with a warning. Scripts can't read gradient colours, so the Ae reader sends a gradient glow or overlay only when it was built by CreativeLink (the stops are noted in the layer comment) and renders the layer otherwise. The background-blur adjustment layer reads back as `backgroundBlur`.
`blur` is the shadow's blur size (Photoshop's "Size", Figma's `radius`). `spread` maps only approximately between apps.
A builder that can't apply an effect natively adds a warning. Illustrator builds `dropShadow`, `outerGlow` and `innerGlow` as live effects and `innerShadow` as an Inner Glow from the edges; it can't read effects back. The reader may also rasterize instead; readers rasterize when `args.raster` is set.

## Reader arguments that depend on the target

Readers get `args.target` (`"ai"`, `"ps"`, `"ae"`, `"figma"`, or absent for `creativelink dump`) and send richer data only to targets that can use it. With no target they send everything. The table lives in `CREATIVELINK_TARGETS` (`jsx/lib/common.jsx`, mirrored in `figma/code.js` and `src/transfer.mjs`):

| capability | targets | when missing |
| --- | --- | --- |
| `textOnPath` (path text) | ai, ae | text as an image (also passed as `args.textOnPath`) |
| `styles` (Photoshop layer styles beyond shadows) | ps, ae | layer rasterized |
| `adjustments` (`adjustment` nodes) | ps, ae | skipped, with a warning |
| `imageFit` (image `fit`, `filters`) | ae, figma | rendered, cropped PNG |
| `mattes` (group `matte` with luma, inverted or non-vector mattes) | ae, figma, ps | alpha clipping of the nearest vector equivalent, or the group rasterized |
| `alphaMattes` (group `matte`: alpha, not inverted, a shape, text or group without images) | ae, figma, ps, ai | as `mattes` (After Effects' reader uses it for Illustrator, which builds them as clip groups) |
| `liveBooleans` (shape `boolean`) | ae, figma, ai | `subpaths` only |
| `intersect` (subpath `op: "intersect"`) | ps, ae, ai | the shape as an image |

Other reader arguments: `flatten: true` (with `raster`) renders the whole selection as **one** image node instead of one per top-level item.

Photoshop's reader also: sends subpaths with `op: "intersect"` only to `ps` and `ae` (other targets get the layer's pixels); renders images at `args.rasterScale` pixels per model unit but never below the layer's own pixels; sends a vector mask on a text layer or smart object as a group `mask` around the live layer to every target, and a pixel mask on a group, text or smart object as a luma `matte` to targets with `mattes` (others get the masked pixels).

## Transport

- **Images:** between Adobe apps they are PNG files in the transfer's temp folder (`file`). To and from Figma, which has no file system, the hub converts them: `file` ↔ `{ "data": "<base64 png>", "ext": "png" }`. The Figma plugin only ever sees `data` and `ext`, and the Adobe engines only ever see `file`.
- **Version 1:** documents with `format: "creativelink/1"` (`fill`/`stroke` singular) are upgraded by the CLI before building. `fill` becomes `fills: [fill]`, and likewise for strokes.
