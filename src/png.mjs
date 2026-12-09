// Minimal PNG decoder (8/16-bit greyscale, grey+alpha, RGB, RGBA; non-interlaced) for reading back the
// pixels After Effects renders. No dependencies.
import { inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";

const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** @returns {{width: number, height: number, rgba: (x: number, y: number) => number[]}} 0–255 values */
export function decodePng(buf) {
  if (typeof buf === "string") buf = readFileSync(buf);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let i = 8, width = 0, height = 0, depth = 8, type = 6, interlace = 0;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), t = buf.toString("latin1", i + 4, i + 8), d = buf.subarray(i + 8, i + 8 + len);
    if (t === "IHDR") {
      width = d.readUInt32BE(0);
      height = d.readUInt32BE(4);
      depth = d[8];
      type = d[9];
      interlace = d[12];
    } else if (t === "IDAT") idat.push(d);
    else if (t === "IEND") break;
    i += 12 + len;
  }
  const ch = CHANNELS[type];
  if (!ch || (depth !== 8 && depth !== 16) || interlace) throw new Error(`unsupported PNG (type ${type}, depth ${depth}, interlace ${interlace})`);
  const bpp = (ch * depth) / 8, stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], o = y * (stride + 1) + 1, row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp] : 0, b = y ? px[prev + x] : 0, c = x >= bpp && y ? px[prev + x - bpp] : 0;
      let v = raw[o + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[row + x] = v & 255;
    }
  }
  const sample = (o) => (depth === 16 ? ((px[o] << 8) | px[o + 1]) / 257 : px[o]);
  const step = depth / 8;
  return {
    width,
    height,
    rgba(x, y) {
      const o = y * stride + x * bpp;
      const v = [];
      for (let k = 0; k < ch; k++) v.push(sample(o + k * step));
      if (ch === 1) return [v[0], v[0], v[0], 255];
      if (ch === 2) return [v[0], v[0], v[0], v[1]];
      if (ch === 3) return [v[0], v[1], v[2], 255];
      return v;
    },
  };
}
