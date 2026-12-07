// Shared 8-bit corpus helpers for the eval tools. These used to be copy-pasted
// in bench-photos.mjs and check-noise.mjs (and box-downsampling a third time in
// run-golden.mjs): two copies of a metric or a decoder silently make the gates
// report numbers on different scales.
import fs from "node:fs";
import zlib from "node:zlib";

/** Minimal 8-bit PNG reader: gray/RGB/RGBA, non-interlaced, any row filter. */
export function readPNG(file) {
  const buf = fs.readFileSync(file);
  let off = 8, w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (interlace !== 0) throw new Error(file + ": interlaced PNG unsupported");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8) throw new Error(file + ": only 8-bit PNG supported");
  const ch = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : -1;
  if (ch < 0) throw new Error(file + ": unsupported color type " + colorType);
  if (idat.length === 0) throw new Error(file + ": no image data");

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  if (raw.length < (stride + 1) * h) throw new Error(file + ": truncated PNG");
  const out = new Uint8Array(w * h * ch);
  let prev = new Uint8Array(stride), p = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[p++];
    const cur = new Uint8Array(raw.subarray(p, p + stride));
    p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let pred = 0;
      switch (ft) {
        case 0: break;
        case 1: pred = a; break;
        case 2: pred = b; break;
        case 3: pred = (a + b) >> 1; break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: throw new Error(file + ": bad filter " + ft);
      }
      cur[i] = (cur[i] + pred) & 255;
    }
    out.set(cur, y * stride);
    prev = cur;
  }
  return { w, h, ch, data: out };
}

/** Box downsample D: every s×s block mean, interleaved channels. */
export function boxDown(src, w, h, s, ch) {
  if (s <= 0 || w % s !== 0 || h % s !== 0) throw new Error("boxDown: not divisible");
  const lw = w / s, lh = h / s, out = new Float64Array(lw * lh * ch);
  const denom = s * s;
  for (let y = 0; y < lh; y++)
    for (let x = 0; x < lw; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (let dy = 0; dy < s; dy++)
          for (let dx = 0; dx < s; dx++) acc += src[((y * s + dy) * w + x * s + dx) * ch + c];
        out[(y * lw + x) * ch + c] = acc / denom;
      }
  return out;
}
