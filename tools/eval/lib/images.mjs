// Shared 8-bit corpus helpers for the eval tools. These used to be copy-pasted
// in bench-photos.mjs and check-noise.mjs (and box-downsampling a third time in
// run-golden.mjs): two copies of a metric or a decoder silently make the gates
// report numbers on different scales.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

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

// --- resampling kernels (shared with bench-photos' fixed-kernel legs) -------

function sinc(x) { if (x === 0) return 1; const px = Math.PI * x; return Math.sin(px) / px; }
export const lanczos3W = (x) => (Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0);
export function bicubicW(x) {
  const ax = Math.abs(x), a = -0.5;
  if (ax < 1) return (a + 2) * ax * ax * ax - (a + 3) * ax * ax + 1;
  if (ax < 2) return a * ax * ax * ax - 5 * a * ax * ax + 8 * a * ax - 4 * a;
  return 0;
}
export function mitchellW(x) {
  const ax = Math.abs(x), B = 1 / 3, C = 1 / 3;
  if (ax < 1) return ((12 - 9 * B - 6 * C) * ax ** 3 + (-18 + 12 * B + 6 * C) * ax * ax + (6 - 2 * B)) / 6;
  if (ax < 2) return ((-B - 6 * C) * ax ** 3 + (6 * B + 30 * C) * ax * ax + (-12 * B - 48 * C) * ax + (8 * B + 24 * C)) / 6;
  return 0;
}
export const mirror = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);

/** Separable upscale by integer s with mirror edges and weight normalization. */
export function resample(src, w, h, s, radius, wf, ch) {
  const ow = w * s, oh = h * s;
  const out = new Float64Array(ow * oh * ch), tmp = new Float64Array(ow * h * ch);
  const taps = (c, n) => {
    const lo = Math.floor(c - radius) + 1, hi = Math.ceil(c + radius) - 1;
    const list = []; let sum = 0;
    for (let i = lo; i <= hi; i++) { const t = wf(c - i); if (t !== 0) { list.push([i, t]); sum += t; } }
    return sum === 0 ? [] : list.map(([i, t]) => [mirror(i, n), t / sum]);
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < ow; x++) {
      const ts = taps((x + 0.5) / s - 0.5, w);
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (const [ix, t] of ts) acc += src[(y * w + ix) * ch + c] * t;
        tmp[(y * ow + x) * ch + c] = acc;
      }
    }
  for (let y = 0; y < oh; y++) {
    const ts = taps((y + 0.5) / s - 0.5, h);
    for (let x = 0; x < ow; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (const [iy, t] of ts) acc += tmp[(iy * ow + x) * ch + c] * t;
        out[(y * ow + x) * ch + c] = acc;
      }
  }
  return out;
}

/**
 * Anti-aliased kernel downsample by integer s. The kernel is stretched by s
 * (support radius·s) and its argument divided by s, then renormalized: a
 * bicubic/sinc low-pass before decimation, not point sampling.
 */
export function downsampleKernel(src, w, h, s, radius, wf, ch) {
  if (s <= 0 || w % s !== 0 || h % s !== 0) throw new Error("downsampleKernel: not divisible");
  const lw = w / s, lh = h / s, out = new Float64Array(lw * lh * ch);
  const tmp = new Float64Array(lw * h * ch);
  const support = radius * s;
  const taps = (c, n) => {
    const lo = Math.floor(c - support) + 1, hi = Math.ceil(c + support) - 1;
    const list = []; let sum = 0;
    for (let i = lo; i <= hi; i++) {
      const t = wf((c - i) / s);
      if (t !== 0) { list.push([i, t]); sum += t; }
    }
    return sum === 0 ? [] : list.map(([i, t]) => [mirror(i, n), t / sum]);
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < lw; x++) {
      const ts = taps((x + 0.5) * s - 0.5, w);
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (const [ix, t] of ts) acc += src[(y * w + ix) * ch + c] * t;
        tmp[(y * lw + x) * ch + c] = acc;
      }
    }
  for (let y = 0; y < lh; y++) {
    const ts = taps((y + 0.5) * s - 0.5, h);
    for (let x = 0; x < lw; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (const [iy, t] of ts) acc += tmp[(iy * lw + x) * ch + c] * t;
        out[(y * lw + x) * ch + c] = acc;
      }
  }
  return out;
}

/** Bicubic low-pass downsample (Catmull-Rom), anti-aliased by s. */
export function bicubicDown(src, w, h, s, ch) {
  return downsampleKernel(src, w, h, s, 2, bicubicW, ch);
}

/** Deterministic center crop to the largest multiple of s in each axis. */
export function cropToMultiple(src, w, h, ch, s) {
  const cw = Math.floor(w / s) * s, chh = Math.floor(h / s) * s;
  if (cw === w && chh === h) return { data: src, w, h, x0: 0, y0: 0, cropped: false };
  if (cw === 0 || chh === 0) throw new Error("cropToMultiple: image smaller than scale");
  const x0 = Math.floor((w - cw) / 2), y0 = Math.floor((h - chh) / 2);
  const data = new Uint8Array(cw * chh * ch);
  for (let y = 0; y < chh; y++)
    data.set(src.subarray(((y0 + y) * w + x0) * ch, ((y0 + y) * w + x0 + cw) * ch), y * cw * ch);
  return { data, w: cw, h: chh, x0, y0, cropped: true };
}

/** Gaussian blur in linear light (camera PSF before sampling). */
export function gaussBlurLinear(src, w, h, ch, sigma) {
  if (!(sigma > 0)) return Uint8Array.from(src);
  const r = Math.ceil(sigma * 3), k = [];
  for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  const ks = k.reduce((a, b) => a + b, 0);
  for (let i = 0; i < k.length; i++) k[i] /= ks;
  const lin = new Float64Array(w * h * ch);
  const enc = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const dec = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  for (let i = 0; i < w * h * ch; i++) lin[i] = enc(src[i] / 255) * 255;
  const tmp = new Float64Array(w * h * ch), out = new Uint8Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (let t = -r; t <= r; t++) {
          const xx = Math.min(w - 1, Math.max(0, x + t));
          acc += lin[(y * w + xx) * ch + c] * k[t + r];
        }
        tmp[(y * w + x) * ch + c] = acc;
      }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (let t = -r; t <= r; t++) {
          const yy = Math.min(h - 1, Math.max(0, y + t));
          acc += tmp[(yy * w + x) * ch + c] * k[t + r];
        }
        out[(y * w + x) * ch + c] = Math.min(255, Math.max(0, dec(acc / 255) * 255));
      }
  return out;
}

/** Simulate 4:2:0 chroma subsampling: average Cb/Cr over each 2×2 block. */
export function chromaSubsample420(src, w, h, ch) {
  if (ch < 3) throw new Error("chromaSubsample420 needs RGB(A)");
  const out = Uint8Array.from(src);
  const cb = new Float64Array(w * h), cr = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = src[i * ch], g = src[i * ch + 1], b = src[i * ch + 2];
    cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
    cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
  }
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      let scb = 0, scr = 0, n = 0;
      for (let dy = 0; dy < 2 && y + dy < h; dy++)
        for (let dx = 0; dx < 2 && x + dx < w; dx++) {
          const i = (y + dy) * w + x + dx;
          scb += cb[i]; scr += cr[i]; n++;
        }
      const mcb = scb / n, mcr = scr / n;
      for (let dy = 0; dy < 2 && y + dy < h; dy++)
        for (let dx = 0; dx < 2 && x + dx < w; dx++) {
          const i = (y + dy) * w + x + dx;
          cb[i] = mcb; cr[i] = mcr;
        }
    }
  for (let i = 0; i < w * h; i++) {
    const yy = 0.299 * src[i * ch] + 0.587 * src[i * ch + 1] + 0.114 * src[i * ch + 2];
    const r = yy + 1.402 * (cr[i] - 128);
    const g = yy - 0.344136 * (cb[i] - 128) - 0.714136 * (cr[i] - 128);
    const b = yy + 1.772 * (cb[i] - 128);
    out[i * ch] = Math.max(0, Math.min(255, Math.round(r)));
    out[i * ch + 1] = Math.max(0, Math.min(255, Math.round(g)));
    out[i * ch + 2] = Math.max(0, Math.min(255, Math.round(b)));
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function writePng8(file, data, w, h, ch) {
  const colorType = ch === 1 ? 0 : ch === 3 ? 2 : 6;
  const raw = Buffer.alloc((w * ch + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * ch + 1)] = 0;
    raw.set(data.subarray(y * w * ch, (y + 1) * w * ch), y * (w * ch + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]));
}

/**
 * JPEG round-trip (encode at ffmpeg q:v quality, decode to RGB) for realistic
 * compression artifacts. Optional: requires ffmpeg on PATH. Returns RGB bytes
 * and ch=3; callers with alpha must drop it before calling.
 */
export function jpegRoundtrip(src, w, h, ch, quality = 8) {
  if (ch !== 3) throw new Error("jpegRoundtrip supports RGB (ch=3) only");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vice-jpeg-"));
  const png = path.join(dir, "in.png"), jpg = path.join(dir, "out.jpg"), rawFile = path.join(dir, "out.raw");
  try {
    writePng8(png, src, w, h, ch);
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", png, "-q:v", String(quality), jpg]);
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", jpg, "-f", "rawvideo", "-pix_fmt", "rgb24", rawFile]);
    const raw = fs.readFileSync(rawFile);
    if (raw.length !== w * h * 3) throw new Error("jpegRoundtrip: decoded size mismatch");
    return Uint8Array.from(raw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether ffmpeg is available (for optional JPEG degradation). */
export function hasFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
