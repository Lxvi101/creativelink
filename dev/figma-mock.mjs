// A small in-memory stand-in for the Figma plugin API, enough to run figma/code.js under Node.
// It mimics the behaviours the plugin relies on: transforms relative to the nearest non-group
// ancestor, fillGeometry only when there are fills, strict vectorPaths data, network
// re-normalisation, fonts that must be loaded before text edits, and frozen-looking getters.
import vm from "node:vm";
import { readFileSync } from "node:fs";

const MIXED = Symbol("figma.mixed");
const ID = () => [[1, 0, 0], [0, 1, 0]];
const copy = (v) => (v === undefined || typeof v === "symbol" ? v : JSON.parse(JSON.stringify(v)));
const mul = (A, B) => [
  [A[0][0] * B[0][0] + A[0][1] * B[1][0], A[0][0] * B[0][1] + A[0][1] * B[1][1], A[0][0] * B[0][2] + A[0][1] * B[1][2] + A[0][2]],
  [A[1][0] * B[0][0] + A[1][1] * B[1][0], A[1][0] * B[0][1] + A[1][1] * B[1][1], A[1][0] * B[0][2] + A[1][1] * B[1][2] + A[1][2]],
];
const apply = (M, x, y) => [M[0][0] * x + M[0][1] * y + M[0][2], M[1][0] * x + M[1][1] * y + M[1][2]];

export function makePng(w, h) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}

function rectPath(w, h) {
  return `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} L 0 0 Z`;
}
function ellipsePath(w, h) {
  const k = 0.5522847498, rx = w / 2, ry = h / 2;
  return `M ${w} ${ry} C ${w} ${ry + k * ry} ${rx + k * rx} ${h} ${rx} ${h} C ${rx - k * rx} ${h} 0 ${ry + k * ry} 0 ${ry} C 0 ${ry - k * ry} ${rx - k * rx} 0 ${rx} 0 C ${rx + k * rx} 0 ${w} ${ry - k * ry} ${w} ${ry} Z`;
}

// Minimal JPEG (SOI, APP0, SOF0 with the size, EOI): enough for size sniffing.
export function makeJpeg(w, h) {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

// Minimal WebP header (RIFF … WEBP VP8X with the canvas size).
export function makeWebp(w, h) {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0]);
  b[24] = (w - 1) & 255; b[25] = ((w - 1) >> 8) & 255; b[26] = ((w - 1) >> 16) & 255;
  b[27] = (h - 1) & 255; b[28] = ((h - 1) >> 8) & 255; b[29] = ((h - 1) >> 16) & 255;
  return b;
}

// Pixel size of the mock's encoded images (PNG IHDR, JPEG SOF0, WebP VP8X), or null.
function sniffSize(b) {
  if (b[0] === 0x89 && b[1] === 0x50) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let o = 2; o + 9 < b.length; ) {
      const m = b[o + 1], len = (b[o + 2] << 8) | b[o + 3];
      if (m === 0xc0 || m === 0xc2) return { width: (b[o + 7] << 8) | b[o + 8], height: (b[o + 5] << 8) | b[o + 6] };
      o += 2 + len;
    }
    return null;
  }
  if (b[0] === 0x52 && b[8] === 0x57 && b.length >= 30) {
    return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  }
  return null;
}

// Figma's polygons and stars put their corners on the ellipse inscribed in the box, the first at the
// top (which is why a triangle leaves room below it); a star alternates outer and inner corners.
function polyPath(w, h, n, ratio) {
  const count = ratio === undefined ? n : 2 * n, out = [];
  for (let i = 0; i < count; i++) {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / count, r = ratio !== undefined && i % 2 ? ratio : 1;
    out.push(i ? "L" : "M", +(w / 2 + (r * Math.cos(a) * w) / 2).toFixed(4), +(h / 2 + (r * Math.sin(a) * h) / 2).toFixed(4));
  }
  return out.join(" ") + " Z";
}

// Maps the coordinate pairs of mock path data ("M x y L x y C … Z") through M.
function mapPathData(data, M) {
  const tok = data.split(" "), out = [];
  for (let i = 0; i < tok.length; ) {
    if (/^[A-Z]$/.test(tok[i])) { out.push(tok[i++]); continue; }
    const p = apply(M, +tok[i], +tok[i + 1]);
    out.push(+p[0].toFixed(4), +p[1].toFixed(4));
    i += 2;
  }
  return out.join(" ");
}

// Paint validation in the spirit of Figma's: unknown keys, bad enums and out-of-range values throw.
const PAINT_KEYS = {
  SOLID: ["type", "color", "opacity", "visible", "blendMode", "boundVariables"],
  GRADIENT: ["type", "gradientTransform", "gradientStops", "opacity", "visible", "blendMode"],
  IMAGE: ["type", "scaleMode", "imageHash", "imageTransform", "scalingFactor", "rotation", "filters", "opacity", "visible", "blendMode"],
};
const FILTER_KEYS = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"];
function checkPaints(list, what) {
  if (!Array.isArray(list)) throw new Error(`${what} must be an array`);
  for (const p of list) {
    const kind = p.type === "SOLID" ? "SOLID" : /^GRADIENT_(LINEAR|RADIAL|ANGULAR|DIAMOND)$/.test(p.type) ? "GRADIENT" : p.type === "IMAGE" ? "IMAGE" : null;
    if (!kind) {
      if (p.type === "VIDEO" || p.type === "PATTERN") continue;
      throw new Error(`${what}: unknown paint type ${p.type}`);
    }
    const bad = Object.keys(p).filter((k) => !PAINT_KEYS[kind].includes(k));
    if (bad.length) throw new Error(`${what}: Unrecognized key(s) in object: ${bad.map((k) => `'${k}'`).join(", ")}`);
    if ("opacity" in p && !(p.opacity >= 0 && p.opacity <= 1)) throw new Error(`${what}: opacity out of range`);
    if (kind === "SOLID") {
      const c = p.color || {};
      if (Object.keys(c).some((k) => !["r", "g", "b"].includes(k)) || ["r", "g", "b"].some((k) => !(c[k] >= 0 && c[k] <= 1))) throw new Error(`${what}: bad solid colour ${JSON.stringify(c)}`);
    } else if (kind === "GRADIENT") {
      if (!Array.isArray(p.gradientTransform) || !Array.isArray(p.gradientStops)) throw new Error(`${what}: gradient needs gradientTransform and gradientStops`);
    } else {
      if (!["FILL", "FIT", "CROP", "TILE"].includes(p.scaleMode)) throw new Error(`${what}: bad scaleMode ${p.scaleMode}`);
      if (!(typeof p.imageHash === "string" || p.imageHash === null)) throw new Error(`${what}: imageHash must be a string`);
      if ("scalingFactor" in p && !(p.scalingFactor > 0)) throw new Error(`${what}: bad scalingFactor`);
      if ("imageTransform" in p && !(Array.isArray(p.imageTransform) && p.imageTransform.length === 2)) throw new Error(`${what}: bad imageTransform`);
      for (const [k, v] of Object.entries(p.filters || {})) {
        if (!FILTER_KEYS.includes(k)) throw new Error(`${what}: Unrecognized key(s) in object: '${k}'`);
        if (!(v >= -1 && v <= 1)) throw new Error(`${what}: filter ${k} out of range`);
      }
    }
  }
}

export function createFigma(options = {}) {
  let seq = 1;
  const events = []; // timeline of interesting calls
  const fonts = options.fonts || [
    { family: "Inter", style: "Regular" },
    { family: "Inter", style: "Bold" },
    { family: "Roboto", style: "Regular" },
    { family: "Helvetica Neue", style: "Bold" },
  ];
  const loaded = new Set();
  const REF_KEYS = ["_main", "_src"]; // node references, copied by reference on clone()
  const images = new Map(); // hash → { bytes, width, height }
  const storage = new Map(); // figma.clientStorage
  const fkey = (f) => `${f.family}|${f.style}`;
  const isLoaded = (f) => loaded.has(fkey(f));
  const needFont = (f) => {
    if (!isLoaded(f)) throw new Error(`in set_characters: Cannot write to node with unloaded font "${f.family} ${f.style}"`);
  };

  class Node {
    constructor(type) {
      this.type = type;
      this.id = `${seq++}:${seq % 7}`;
      this.name = type.charAt(0) + type.slice(1).toLowerCase();
      this.parent = null;
      this.removed = false;
      this.visible = true;
      this.opacity = 1;
      this.blendMode = "NORMAL";
      this.isMask = false;
      this.maskType = "ALPHA";
      this._rt = ID();
      this._w = 100;
      this._h = 100;
      this._effects = [];
      this.fills = [];
      this.strokes = [];
      this.strokeWeight = 1;
      this.strokeAlign = "CENTER";
      this.strokeJoin = "MITER";
      this.strokeCap = "NONE";
      this.strokeMiterLimit = 4;
      this.dashPattern = [];
      this.layoutPositioning = "AUTO";
      events.push(["create", type, this.id]);
    }
    get fills() { return copy(this._fills); }
    set fills(list) {
      checkPaints(list, "fills");
      this._fills = copy(list);
    }
    get strokes() { return copy(this._strokes); }
    set strokes(list) {
      checkPaints(list, "strokes");
      this._strokes = copy(list);
    }
    get maskType() { return this._maskType; }
    set maskType(v) {
      if (!["ALPHA", "VECTOR", "LUMINANCE"].includes(v)) throw new Error("bad maskType " + v);
      this._maskType = v;
    }
    get width() { return this._w; }
    get height() { return this._h; }
    resize(w, h) {
      if (!(w >= 0.01) || !(h >= 0.01)) throw new Error("resize: size must be >= 0.01");
      this._w = w;
      this._h = h;
    }
    get relativeTransform() { return copy(this._rt); }
    set relativeTransform(m) {
      if (!Array.isArray(m) || m.length !== 2 || m.some((r) => r.length !== 3 || r.some((v) => !Number.isFinite(v)))) throw new Error("bad transform");
      this._rt = copy(m);
    }
    get x() { return this._rt[0][2]; }
    set x(v) { this._rt[0][2] = v; }
    get y() { return this._rt[1][2]; }
    set y(v) { this._rt[1][2] = v; }
    get rotation() { return (-Math.atan2(this._rt[1][0], this._rt[0][0]) * 180) / Math.PI; }
    container() {
      let p = this.parent;
      while (p && (p.type === "GROUP" || p.type === "BOOLEAN_OPERATION")) p = p.parent;
      return p;
    }
    get absoluteTransform() {
      const c = this.container();
      return c && c.type !== "PAGE" ? mul(c.absoluteTransform, this._rt) : copy(this._rt);
    }
    get absoluteBoundingBox() {
      const M = this.absoluteTransform;
      const pts = [apply(M, 0, 0), apply(M, this._w, 0), apply(M, this._w, this._h), apply(M, 0, this._h)];
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    }
    get absoluteRenderBounds() {
      if (!this.visible) return null;
      const b = this.absoluteBoundingBox;
      const pad = this._effects.some((e) => e.type === "DROP_SHADOW") ? 10 : 0;
      return { x: b.x - pad, y: b.y - pad, width: b.width + 2 * pad, height: b.height + 2 * pad };
    }
    get effects() { return copy(this._effects); }
    set effects(list) {
      for (const e of list) {
        if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
          for (const k of ["color", "offset", "radius", "visible", "blendMode"]) if (!(k in e)) throw new Error(`effect missing ${k}`);
        } else if (e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR") {
          if (options.rejectBlurType && "blurType" in e) throw new Error("Unrecognized key blurType");
        } else throw new Error("unknown effect " + e.type);
      }
      this._effects = copy(list);
    }
    get fillGeometry() {
      return this.fills.length ? this._geometry() : [];
    }
    _geometry() { return [{ windingRule: "NONZERO", data: rectPath(this._w, this._h) }]; }
    remove() {
      if (this.parent) this.parent._detach(this);
      this.removed = true;
      events.push(["remove", this.type, this.id]);
    }
    clone() {
      const c = new this.constructor(this.type);
      for (const k of Object.keys(this)) {
        if (["id", "parent", "removed", "children"].includes(k)) continue;
        c[k] = REF_KEYS.includes(k) ? this[k] : copy(this[k]);
      }
      if (this.children) for (const ch of this.children) c.appendChild(ch.clone());
      if (this.parent) this.parent.insertChild(this.parent.children.indexOf(this) + 1, c);
      return c;
    }
    async exportAsync(settings) {
      events.push(["export", this.type, this.id, settings]);
      const rb = this.absoluteRenderBounds || this.absoluteBoundingBox;
      const s = settings && settings.constraint ? settings.constraint.value : 1;
      if (options.maxExportScale && s > options.maxExportScale) throw new Error("Export scale too large");
      return makePng(Math.max(1, Math.ceil(rb.width * s)), Math.max(1, Math.ceil(rb.height * s)));
    }
    outlineStroke() {
      if (!this.strokes.length) return null;
      const v = new VectorNode();
      const w = this._w, h = this._h, t = typeof this.strokeWeight === "number" ? this.strokeWeight : 2;
      v._paths = [{ windingRule: "EVENODD", data: `M ${-t / 2} ${-t / 2} L ${w + t / 2} ${-t / 2} L ${w + t / 2} ${h + t / 2} L ${-t / 2} ${h + t / 2} Z M ${t / 2} ${t / 2} L ${t / 2} ${h - t / 2} L ${w - t / 2} ${h - t / 2} L ${w - t / 2} ${t / 2} Z` }];
      v._w = w + t;
      v._h = h + t;
      v._rt = copy(this._rt);
      v.fills = copy(this.strokes);
      this.parent.insertChild(this.parent.children.indexOf(this) + 1, v);
      return v;
    }
  }

  class ParentMixin extends Node {
    constructor(type) {
      super(type);
      this.children = [];
    }
    appendChild(n) { this.insertChild(this.children.length, n); }
    insertChild(i, n) {
      if (n.parent) n.parent._detach(n);
      this.children.splice(Math.min(i, this.children.length), 0, n);
      n.parent = this;
    }
    _detach(n) {
      const i = this.children.indexOf(n);
      if (i >= 0) this.children.splice(i, 1);
      n.parent = null;
    }
    findAll(fn) {
      const out = [];
      const walk = (p) => p.children.forEach((c) => { if (!fn || fn(c)) out.push(c); if (c.children) walk(c); });
      walk(this);
      return out;
    }
  }

  class PageNode extends ParentMixin {
    constructor() {
      super("PAGE");
      this.name = "Page 1";
      this._selection = [];
      this.guides = [];
    }
    get selection() { return this._selection.slice(); }
    set selection(list) {
      for (const n of list) if (n.removed) throw new Error("selection contains a removed node");
      this._selection = list.slice();
      events.push(["select", list.map((n) => n.id)]);
    }
  }

  class FrameNode extends ParentMixin {
    constructor(type = "FRAME") {
      super(type);
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 1, g: 1, b: 1 } }];
      this.clipsContent = true;
      this.guides = [];
      this.layoutMode = "NONE";
      this.cornerRadius = 0;
      this.cornerSmoothing = 0;
      this.blendMode = "PASS_THROUGH";
    }
  }
  class SectionNode extends ParentMixin {
    constructor() { super("SECTION"); this.blendMode = "PASS_THROUGH"; }
  }

  class GroupNode extends ParentMixin {
    constructor(type = "GROUP") { super(type); this.blendMode = "PASS_THROUGH"; }
    _fit() {
      const c = this.container();
      const inv = c && c.type !== "PAGE" ? invert(c.absoluteTransform) : ID();
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const ch of this.children) {
        const b = ch.absoluteBoundingBox;
        for (const [px, py] of [[b.x, b.y], [b.x + b.width, b.y + b.height]]) {
          const [lx, ly] = apply(inv, px, py);
          x0 = Math.min(x0, lx); y0 = Math.min(y0, ly); x1 = Math.max(x1, lx); y1 = Math.max(y1, ly);
        }
      }
      this._rt = [[1, 0, x0], [0, 1, y0]];
      this._w = Math.max(0.01, x1 - x0);
      this._h = Math.max(0.01, y1 - y0);
    }
    // A group draws its children: its render bounds include their shadows and strokes.
    get absoluteRenderBounds() {
      if (!this.visible) return null;
      let b = null;
      for (const ch of this.children) {
        const r = ch.absoluteRenderBounds;
        if (!r) continue;
        if (!b) b = { x0: r.x, y0: r.y, x1: r.x + r.width, y1: r.y + r.height };
        else b = { x0: Math.min(b.x0, r.x), y0: Math.min(b.y0, r.y), x1: Math.max(b.x1, r.x + r.width), y1: Math.max(b.y1, r.y + r.height) };
      }
      return b ? { x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 } : null;
    }
    get x() { return this._rt[0][2]; }
    set x(v) { const d = v - this._rt[0][2]; this._shift(d, 0); }
    get y() { return this._rt[1][2]; }
    set y(v) { const d = v - this._rt[1][2]; this._shift(0, d); }
    _shift(dx, dy) {
      this._rt[0][2] += dx; this._rt[1][2] += dy;
      for (const ch of this.children) {
        if (ch instanceof GroupNode) ch._shift(dx, dy);
        else { ch._rt[0][2] += dx; ch._rt[1][2] += dy; }
      }
    }
  }

  // Booleans are group-like (children keep their parent's coordinate space) but paint like shapes.
  // The mock's fillGeometry is the children's outlines side by side, not real path arithmetic.
  class BooleanOperationNode extends GroupNode {
    constructor() {
      super("BOOLEAN_OPERATION");
      this.booleanOperation = "UNION";
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0.85, g: 0.85, b: 0.85 } }];
    }
    _geometry() {
      const inv = invert(this.absoluteTransform), parts = [];
      for (const ch of this.children) {
        if (ch.visible === false) continue;
        const M = mul(inv, ch.absoluteTransform);
        for (const g of ch._geometry()) parts.push(mapPathData(g.data, M));
      }
      return [{ windingRule: "NONZERO", data: parts.join(" ") }];
    }
  }

  // Instance sublayer ids: "I<instance id>;<id in the main component>", nesting as "I1:2;5:6;3:4".
  const strip = (id) => (id.charAt(0) === "I" ? id.slice(1) : id);
  const sublayerId = (instanceId, mainId) => `I${strip(instanceId)};${strip(mainId)}`;

  class InstanceNode extends FrameNode {
    constructor() {
      super("INSTANCE");
      this._main = null;
    }
    get mainComponent() { throw new Error("in dynamic-page documents, use getMainComponentAsync"); }
    async getMainComponentAsync() {
      await new Promise((r) => setTimeout(r, 1));
      return this._main;
    }
    // Direct overrides: sublayers whose characters or fills differ from the node they reflect.
    get overrides() {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          const src = c._src, fields = [];
          if (src && c.type === "TEXT" && c.characters !== src.characters) fields.push("characters");
          if (src && JSON.stringify(c.fills) !== JSON.stringify(src.fills)) fields.push("fills");
          if (fields.length) out.push({ id: c.id, overriddenFields: fields });
          if (c.type !== "INSTANCE") walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  class ComponentNode extends FrameNode {
    constructor() { super("COMPONENT"); }
    createInstance() {
      const inst = new InstanceNode();
      inst._main = this;
      inst._w = this._w;
      inst._h = this._h;
      inst.fills = this.fills;
      inst.clipsContent = this.clipsContent;
      const relabel = (copyNode, src) => {
        copyNode.id = sublayerId(inst.id, src.id);
        copyNode._src = src;
        (copyNode.children || []).forEach((ch, i) => relabel(ch, src.children[i]));
      };
      for (const ch of this.children) {
        const c = ch.clone();
        inst.appendChild(c);
        relabel(c, ch);
      }
      page.appendChild(inst);
      return inst;
    }
  }

  class RectangleNode extends Node {
    constructor() {
      super("RECTANGLE");
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0.85, g: 0.85, b: 0.85 } }];
      this.topLeftRadius = 0; this.topRightRadius = 0; this.bottomRightRadius = 0; this.bottomLeftRadius = 0;
      this.cornerSmoothing = 0;
    }
    get cornerRadius() {
      const r = [this.topLeftRadius, this.topRightRadius, this.bottomRightRadius, this.bottomLeftRadius];
      return r.every((v) => v === r[0]) ? r[0] : MIXED;
    }
    set cornerRadius(v) { this.topLeftRadius = this.topRightRadius = this.bottomRightRadius = this.bottomLeftRadius = v; }
  }

  class EllipseNode extends Node {
    constructor() {
      super("ELLIPSE");
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0.85, g: 0.85, b: 0.85 } }];
      this.arcData = { startingAngle: 0, endingAngle: 2 * Math.PI, innerRadius: 0 };
    }
    _geometry() { return [{ windingRule: "NONZERO", data: ellipsePath(this._w, this._h) }]; }
  }

  class PolygonNode extends Node {
    constructor(type = "POLYGON") {
      super(type);
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0.85, g: 0.85, b: 0.85 } }];
      this._points = type === "STAR" ? 5 : 3;
      this.cornerRadius = 0;
      this.cornerSmoothing = 0;
    }
    get pointCount() { return this._points; }
    set pointCount(v) {
      if (!Number.isInteger(v) || v < 3) throw new Error("pointCount must be an integer >= 3");
      this._points = v;
    }
    _geometry() { return [{ windingRule: "NONZERO", data: polyPath(this._w, this._h, this._points) }]; }
  }

  class StarNode extends PolygonNode {
    constructor() {
      super("STAR");
      this._inner = 0.382;
    }
    get innerRadius() { return this._inner; }
    set innerRadius(v) {
      if (!(v >= 0 && v <= 1)) throw new Error("innerRadius must be between 0 and 1");
      this._inner = v;
    }
    _geometry() { return [{ windingRule: "NONZERO", data: polyPath(this._w, this._h, this._points, this._inner) }]; }
  }

  const STRICT_PATH = /^(?:[MLCQZ]|-?\d+(?:\.\d+)?)(?: (?:[MLCQZ]|-?\d+(?:\.\d+)?))*$/;
  class VectorNode extends Node {
    constructor(type = "VECTOR") {
      super(type);
      this._paths = [];
      this.cornerRadius = 0;
      this.strokes = [];
    }
    get vectorPaths() { return copy(this._paths); }
    set vectorPaths(list) {
      for (const p of list) {
        if (!["NONZERO", "EVENODD", "NONE"].includes(p.windingRule)) throw new Error("bad windingRule " + p.windingRule);
        if (!STRICT_PATH.test(p.data)) throw new Error("Invalid path data: " + p.data);
      }
      // Figma re-normalises the network to its bounds and moves the node to compensate. The mock
      // uses control-point bounds so callers can't rely on their own bounds matching.
      const nums = [];
      for (const p of list) {
        const t = p.data.split(" ");
        let k = 0;
        for (const tok of t) if (!/[A-Z]/.test(tok)) nums.push([k++ % 2, parseFloat(tok)]);
      }
      const xs = nums.filter((n) => n[0] === 0).map((n) => n[1]), ys = nums.filter((n) => n[0] === 1).map((n) => n[1]);
      const minX = xs.length ? Math.min(...xs) : 0, minY = ys.length ? Math.min(...ys) : 0;
      const maxX = xs.length ? Math.max(...xs) : 0, maxY = ys.length ? Math.max(...ys) : 0;
      this._paths = list.map((p) => {
        let k = 0;
        return {
          windingRule: p.windingRule,
          data: p.data.split(" ").map((tok) => (/[A-Z]/.test(tok) ? tok : String(+(parseFloat(tok) - (k++ % 2 === 0 ? minX : minY)).toFixed(4)))).join(" "),
        };
      });
      const [dx, dy] = [this._rt[0][0] * minX + this._rt[0][1] * minY, this._rt[1][0] * minX + this._rt[1][1] * minY];
      this._rt[0][2] += dx;
      this._rt[1][2] += dy;
      this._w = Math.max(0.01, maxX - minX);
      this._h = Math.max(0.01, maxY - minY);
    }
    _geometry() { return this._paths.filter((p) => p.windingRule !== "NONE"); }
    // Per-vertex stroke caps: strokeCap reads figma.mixed when the vertices differ.
    get strokeCap() {
      if (this._caps && this._caps.length) return this._caps.every((c) => c === this._caps[0]) ? this._caps[0] : MIXED;
      return this._cap === undefined ? "NONE" : this._cap;
    }
    set strokeCap(v) {
      this._cap = v;
      this._caps = null;
    }
    // Vertices are the path's anchors in order (M/L/C end points); segments join consecutive ones and Z
    // closes back to the subpath start.
    get vectorNetwork() {
      const vertices = [], segments = [];
      for (const p of this._paths) {
        const tok = p.data.split(" ");
        let i = 0, start = -1, prev = -1;
        const vtx = (x, y) => {
          vertices.push({ x, y, strokeCap: this._caps ? this._caps[vertices.length] || "NONE" : this.strokeCap === MIXED ? "NONE" : this.strokeCap });
          return vertices.length - 1;
        };
        while (i < tok.length) {
          const c = tok[i++];
          if (c === "M") { prev = start = vtx(+tok[i], +tok[i + 1]); i += 2; }
          else if (c === "L") { const v = vtx(+tok[i], +tok[i + 1]); segments.push({ start: prev, end: v }); prev = v; i += 2; }
          else if (c === "C") { const v = vtx(+tok[i + 4], +tok[i + 5]); segments.push({ start: prev, end: v }); prev = v; i += 6; }
          else if (c === "Z") { if (prev !== start) segments.push({ start: prev, end: start }); prev = start; }
        }
      }
      return { vertices, segments, regions: [] };
    }
    set vectorNetwork(net) {
      throw new Error("in dynamic-page documents, use setVectorNetworkAsync");
    }
    async setVectorNetworkAsync(net) {
      events.push(["setVectorNetwork", this.id]);
      this._caps = net.vertices.map((v) => v.strokeCap || "NONE");
    }
  }

  class TextNode extends Node {
    constructor() {
      super("TEXT");
      this._chars = "";
      this._st = [];
      this._def = this._style({ family: "Inter", style: "Regular" });
      this.textAutoResize = "WIDTH_AND_HEIGHT";
      this.textAlignHorizontal = "LEFT";
      this.textAlignVertical = "TOP";
      this.leadingTrim = "NONE";
      this.fills = [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0, g: 0, b: 0 } }];
    }
    _style(font) {
      return {
        fontName: { ...font }, fontSize: 12, fills: [{ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0, g: 0, b: 0 } }],
        letterSpacing: { unit: "PERCENT", value: 0 }, lineHeight: { unit: "AUTO" }, textCase: "ORIGINAL", textDecoration: "NONE", openTypeFeatures: {},
      };
    }
    _fontsIn(a, b) {
      const list = a === b ? [this._def.fontName] : this._st.slice(a, b).map((s) => s.fontName);
      return list.length ? list : [this._def.fontName];
    }
    get characters() { return this._chars; }
    set characters(v) {
      this._fontsIn(0, this._chars.length).forEach(needFont);
      const base = this._st[0] || this._def;
      this._chars = String(v);
      this._st = Array.from({ length: this._chars.length }, () => copy(base));
      events.push(["characters", this.id]);
    }
    _whole(key) {
      if (!this._st.length) return copy(this._def[key]);
      const first = JSON.stringify(this._st[0][key]);
      return this._st.every((s) => JSON.stringify(s[key]) === first) ? copy(this._st[0][key]) : MIXED;
    }
    _setWhole(key, v, font) {
      if (font) needFont(v);
      else this._fontsIn(0, this._chars.length).forEach(needFont);
      this._def[key] = copy(v);
      this._st.forEach((s) => (s[key] = copy(v)));
    }
    get fontName() { return this._whole("fontName"); }
    set fontName(v) { this._setWhole("fontName", v, true); }
    get fontSize() { return this._whole("fontSize"); }
    set fontSize(v) { this._setWhole("fontSize", v); }
    get lineHeight() { return this._whole("lineHeight"); }
    set lineHeight(v) { this._setWhole("lineHeight", v); }
    get letterSpacing() { return this._whole("letterSpacing"); }
    set letterSpacing(v) { this._setWhole("letterSpacing", v); }
    get fills() { return this._st ? this._whole("fills") : []; }
    set fills(v) { if (this._st) { this._def.fills = copy(v); this._st.forEach((s) => (s.fills = copy(v))); } }
    _range(a, b, key, v, font) {
      if (!(a >= 0 && b <= this._chars.length && a < b)) throw new Error(`bad range ${a}-${b}`);
      if (font) needFont(v);
      else this._fontsIn(a, b).forEach(needFont);
      for (let i = a; i < b; i++) this._st[i][key] = copy(v);
      events.push(["setRange", key, this.id]);
    }
    setRangeFontName(a, b, v) { this._range(a, b, "fontName", v, true); }
    setRangeFontSize(a, b, v) { this._range(a, b, "fontSize", v); }
    setRangeFills(a, b, v) { this._range(a, b, "fills", v.map((p) => ({ visible: true, blendMode: "NORMAL", ...p }))); }
    setRangeLetterSpacing(a, b, v) { this._range(a, b, "letterSpacing", v); }
    setRangeLineHeight(a, b, v) { this._range(a, b, "lineHeight", v); }
    setRangeTextCase(a, b, v) { this._range(a, b, "textCase", v); }
    setRangeTextDecoration(a, b, v) { this._range(a, b, "textDecoration", v); }
    getStyledTextSegments(fields) {
      const known = ["fontName", "fontSize", "fills", "letterSpacing", "lineHeight", "textCase", "textDecoration", "openTypeFeatures"];
      for (const f of fields) if (!known.includes(f)) throw new Error("unknown field " + f);
      const out = [];
      for (let i = 0; i < this._chars.length; i++) {
        const key = JSON.stringify(fields.map((f) => this._st[i][f]));
        const last = out[out.length - 1];
        if (last && last._key === key) { last.end = i + 1; last.characters += this._chars[i]; continue; }
        const seg = { _key: key, start: i, end: i + 1, characters: this._chars[i] };
        for (const f of fields) seg[f] = copy(this._st[i][f]);
        out.push(seg);
      }
      return out.map(({ _key, ...s }) => s);
    }
    _lineHeight(s) {
      const lh = s.lineHeight;
      if (lh.unit === "PIXELS") return lh.value;
      if (lh.unit === "PERCENT") return (s.fontSize * lh.value) / 100;
      return s.fontSize * 1.2;
    }
    get width() {
      if (this.textAutoResize !== "WIDTH_AND_HEIGHT") return this._w;
      const s = this._st[0] || this._def;
      const lines = this._chars.split(/\n|\u2028/);
      return Math.max(1, Math.max(...lines.map((l) => l.length)) * s.fontSize * 0.6);
    }
    get height() {
      if (this.textAutoResize === "NONE" || this.textAutoResize === "TRUNCATE") return this._h;
      const s = this._st[0] || this._def;
      return this._chars.split(/\n|\u2028/).length * this._lineHeight(s);
    }
    get absoluteRenderBounds() {
      const s = this._st[0] || this._def;
      const L = this._lineHeight(s);
      const baseline = (L - 1.2 * s.fontSize) / 2 + 0.95 * s.fontSize;
      const cap = 0.7 * s.fontSize;
      const M = this.absoluteTransform;
      return { x: M[0][2], y: M[1][2] + baseline - cap, width: this.width, height: cap };
    }
    get hasMissingFont() { return false; }
  }

  function invert(M) {
    const [[a, c, e], [b, d, f]] = M;
    const det = a * d - b * c;
    return [[d / det, -c / det, (c * f - d * e) / det], [-b / det, a / det, (b * e - a * f) / det]];
  }

  const page = new PageNode();
  const document = { type: "DOCUMENT", name: options.fileName || "Mock file", children: [page] };
  page.parent = null;
  const styles = [];
  const uiOut = [];
  const notes = [];
  let uiHandler = null;

  function adopt(n) {
    page.appendChild(n);
    return n;
  }

  function booleanOf(op, nodes, parent, index) {
    if (!nodes.length) throw new Error("boolean: no nodes");
    const b = new BooleanOperationNode();
    b.booleanOperation = op;
    parent.insertChild(index === undefined ? parent.children.length : index, b);
    const ordered = nodes.slice().sort((a, c) => a.parent.children.indexOf(a) - c.parent.children.indexOf(c));
    for (const n of ordered) {
      const abs = n.absoluteTransform;
      b.appendChild(n);
      const ct = n.container();
      n._rt = ct && ct.type !== "PAGE" ? mul(invert(ct.absoluteTransform), abs) : abs;
    }
    b._fit();
    events.push(["boolean", op, b.id]);
    return b;
  }

  // Test hook: an image already in the file (e.g. a fill's hash).
  function addImage(hash, bytes) {
    images.set(hash, { bytes, ...(sniffSize(bytes) || { width: 1, height: 1 }) });
  }

  const figma = {
    mixed: MIXED,
    root: document,
    currentPage: page,
    showUI(html, opts) { events.push(["showUI", opts]); },
    ui: {
      postMessage(msg) { uiOut.push(msg); },
      set onmessage(fn) { uiHandler = fn; },
      get onmessage() { return uiHandler; },
      resize(w, h) { events.push(["resize", w, h]); },
    },
    on(ev, fn) { events.push(["on", ev]); },
    notify(text, opts) { notes.push({ text, ...(opts || {}) }); },
    viewport: { scrollAndZoomIntoView(nodes) { events.push(["scroll", nodes.map((n) => n.id)]); } },
    commitUndo() { events.push(["commitUndo"]); },
    createRectangle: () => adopt(new RectangleNode()),
    createEllipse: () => adopt(new EllipseNode()),
    createVector: () => adopt(new VectorNode()),
    createText: () => adopt(new TextNode()),
    createFrame: () => adopt(new FrameNode()),
    createPolygon: () => adopt(new PolygonNode()),
    createStar: () => adopt(new StarNode()),
    createComponent: () => adopt(new ComponentNode()),
    union: (nodes, parent, index) => booleanOf("UNION", nodes, parent, index),
    subtract: (nodes, parent, index) => booleanOf("SUBTRACT", nodes, parent, index),
    intersect: (nodes, parent, index) => booleanOf("INTERSECT", nodes, parent, index),
    exclude: (nodes, parent, index) => booleanOf("EXCLUDE", nodes, parent, index),
    getImageByHash(hash) {
      const img = images.get(hash);
      if (!img) return null;
      return {
        hash,
        async getBytesAsync() { await new Promise((r) => setTimeout(r, 1)); return img.bytes.slice(); },
        async getSizeAsync() { await new Promise((r) => setTimeout(r, 1)); return { width: img.width, height: img.height }; },
      };
    },
    clientStorage: {
      async getAsync(key) { await new Promise((r) => setTimeout(r, 1)); return storage.has(key) ? copy(storage.get(key)) : undefined; },
      async setAsync(key, value) { await new Promise((r) => setTimeout(r, 1)); storage.set(key, copy(value)); },
      async deleteAsync(key) { storage.delete(key); },
      async keysAsync() { return [...storage.keys()]; },
    },
    createImage(bytes) {
      if (!(bytes instanceof Uint8Array)) throw new Error("createImage expects bytes");
      const size = sniffSize(bytes) || { width: 1, height: 1 };
      if (size.width > 4096 || size.height > 4096) throw new Error("Image is too large");
      events.push(["createImage", bytes.length]);
      const hash = "hash" + seq++;
      images.set(hash, { bytes: bytes.slice(), ...size });
      return { hash };
    },
    group(nodes, parent, index) {
      if (!nodes.length) throw new Error("group: no nodes");
      const g = new GroupNode();
      parent.insertChild(index === undefined ? parent.children.length : index, g);
      const ordered = nodes.slice().sort((a, b) => a.parent.children.indexOf(a) - b.parent.children.indexOf(b));
      for (const n of ordered) {
        const abs = n.absoluteTransform;
        g.appendChild(n);
        const c = n.container();
        n._rt = c && c.type !== "PAGE" ? mul(invert(c.absoluteTransform), abs) : abs;
      }
      g._fit();
      return g;
    },
    flatten(nodes, parent) {
      const v = new VectorNode();
      const src = nodes[0];
      v._paths = src._paths && src._paths.length ? copy(src._paths) : src._geometry();
      v._rt = src.absoluteTransform;
      v._w = src.width;
      v._h = src.height;
      (parent || page).appendChild(v);
      nodes.forEach((n) => n.remove());
      return v;
    },
    base64Encode: (bytes) => Buffer.from(bytes).toString("base64"),
    base64Decode: (s) => new Uint8Array(Buffer.from(s, "base64")),
    async loadFontAsync(f) {
      events.push(["loadFont", fkey(f)]);
      await new Promise((r) => setTimeout(r, 1)); // really async, so un-awaited loads would be caught
      if (!fonts.some((x) => fkey(x) === fkey(f))) throw new Error(`Font ${f.family} ${f.style} not found`);
      loaded.add(fkey(f));
    },
    async listAvailableFontsAsync() {
      return fonts.map((f) => ({ fontName: { ...f } }));
    },
    async getLocalPaintStylesAsync() { return styles.slice(); },
    createPaintStyle() {
      const s = { id: "S:" + seq++, name: "Style", paints: [] };
      styles.push(s);
      return s;
    },
  };

  const classes = { Node, FrameNode, GroupNode, RectangleNode, EllipseNode, VectorNode, TextNode, SectionNode, PageNode, PolygonNode, StarNode, BooleanOperationNode, ComponentNode, InstanceNode };
  return { figma, page, events, uiOut, notes, styles, loaded, classes, images, storage, addImage, uiHandler: () => uiHandler };
}

// Runs figma/code.js in a fresh context with the mock. Top-level functions become properties of
// the returned context, so tests can call them directly.
export function loadPlugin(codePath, options = {}) {
  const mock = createFigma(options);
  const context = vm.createContext({
    figma: mock.figma,
    __html__: "<html></html>",
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Uint8Array,
  });
  vm.runInContext(readFileSync(codePath, "utf8"), context, { filename: "code.js" });
  return { mock, plugin: context };
}
