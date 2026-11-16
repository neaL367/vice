#!/usr/bin/env node
// ISO -> noise calibration for the opt-in noise path.
//
//   bun tools/eval/calibrate-iso.mjs <folder-of-jpegs>
//   bun tools/eval/calibrate-iso.mjs --selftest
//
// Reads the EXIF ISO of each file, estimates the noise sigma actually present in
// FLAT regions (MAD of a 4-neighbour laplacian over the lowest-gradient blocks),
// and fits sigma = k * sqrt(ISO/100). Prints the per-file table and the fit.
//
// Why flat regions: any estimator run over a whole photo measures texture as
// noise. Restricting to the quietest blocks keeps the sample dominated by
// sensor/JPEG noise. Why the selftest: JPEG itself removes noise, so a real
// file's measured sigma is a lower bound on the capture's. --selftest measures
// that attenuation on synthetic frames with known sigma so real readings can be
// interpreted instead of taken at face value.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { readIsoFromFile } from "../../web/lib/exif.ts";

// --- minimal JPEG/RGB path: decode through ffmpeg (available in this repo's
// tooling) rather than shipping a JPEG decoder. ---------------------------------
function decodeToRgb(file) {
  const out = path.join(os.tmpdir(), "vice-calib.raw");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", file, "-f", "rawvideo",
    "-pix_fmt", "gray", out]);
  return fs.readFileSync(out);
}
function dims(file) {
  const info = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height", "-of", "csv=p=0", file]).toString().trim();
  const [w, h] = info.split(",").map(Number);
  return { w, h };
}

const MAD_TO_SIGMA = 1 / 2.04; // calibrated: a 4-neighbour laplacian's MAD is 2.04 sigma

function sigmaInFlatRegions(gray, w, h, block = 16) {
  const perBlock = [];
  for (let by = 0; by + block <= h; by += block) {
    for (let bx = 0; bx + block <= w; bx += block) {
      const lap = [];
      let energy = 0;
      for (let y = by + 2; y < by + block - 2; y++) {
        for (let x = bx + 2; x < bx + block - 2; x++) {
          // Skip samples adjacent to an 8x8 JPEG block boundary: blocking and
          // ringing there are structure, not noise, and they inflate sigma.
          if (x % 8 === 0 || x % 8 === 1 || x % 8 === 6 || x % 8 === 7) continue;
          if (y % 8 === 0 || y % 8 === 1 || y % 8 === 6 || y % 8 === 7) continue;
          const i = y * w + x;
          const v = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
          lap.push(Math.abs(v));
          energy += Math.abs(gray[i] - gray[i - 1]) + Math.abs(gray[i] - gray[i + w]);
        }
      }
      if (lap.length < 32) continue;
      lap.sort((a, b) => a - b);
      const mad = lap[Math.floor(lap.length / 2)];
      perBlock.push({ mad, energy: energy / lap.length });
    }
  }
  if (perBlock.length === 0) return null;
  // Quietest 10% of blocks: texture contributes least there.
  perBlock.sort((a, b) => a.energy - b.energy);
  const keep = perBlock.slice(0, Math.max(1, Math.floor(perBlock.length * 0.1)));
  keep.sort((a, b) => a.mad - b.mad);
  const mad = keep[Math.floor(keep.length / 2)].mad;
  return mad * MAD_TO_SIGMA;
}

async function analyse(file) {
  const { w, h } = dims(file);
  const gray = decodeToRgb(file);
  if (gray.length < w * h) return null;
  const sigma = sigmaInFlatRegions(gray, w, h);
  const iso = (await readIsoFromFile(new File([fs.readFileSync(file)], path.basename(file))))?.iso ?? null;
  return { iso, sigma, w, h };
}

// --- selftest: synthetic frames with known sigma, JPEG-compressed -------------
function pngFromGray(px, w, h) {
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    Buffer.from(px.buffer, px.byteOffset + y * w, w).copy(raw, y * (w + 1) + 1);
  }
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function selftest() {
  console.log("selftest: estimator bias on synthetic frames at known sigma");
  console.log("  sigma   measured(JPEG q=90)   measured(PNG)");
  const W = 512, H = 512;
  for (const sigma of [2, 4, 8, 16]) {
    const px = new Uint8Array(W * H);
    let st = 12345;
    const rnd = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
    for (let i = 0; i < px.length; i += 2) {
      const u1 = Math.max(1e-12, rnd()), u2 = rnd();
      const r = Math.sqrt(-2 * Math.log(u1)), th = 2 * Math.PI * u2;
      px[i] = Math.max(0, Math.min(255, Math.round(128 + sigma * r * Math.cos(th))));
      if (i + 1 < px.length) px[i + 1] = Math.max(0, Math.min(255, Math.round(128 + sigma * r * Math.sin(th))));
    }
    const png = path.join(os.tmpdir(), "vice-calib-sel.png");
    const jpg = path.join(os.tmpdir(), "vice-calib-sel.jpg");
    fs.writeFileSync(png, pngFromGray(px, W, H));
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", png, "-q:v", "3", jpg]);
    const a = sigmaInFlatRegions(decodeToRgb(png), W, H);
    const b = sigmaInFlatRegions(decodeToRgb(jpg), W, H);
    console.log("  " + String(sigma).padEnd(7) + a.toFixed(2).padStart(8) + "            " + b.toFixed(2).padStart(8));
  }
}

const arg = process.argv[2];
if (!arg || arg === "--selftest") {
  selftest();
  process.exit(0);
}
const dir = path.resolve(arg);
const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f));
if (files.length === 0) {
  console.error("no images in " + dir);
  process.exit(1);
}
const rows = [];
for (const f of files) {
  try {
    const r = await analyse(path.join(dir, f));
    if (r && r.iso && r.sigma) rows.push({ f, ...r });
  } catch (e) {
    console.log("  skip " + f + ": " + String(e).slice(0, 80));
  }
}
if (rows.length === 0) {
  console.error("no ISO-tagged files produced a sigma estimate");
  process.exit(1);
}
console.log("file".padEnd(34) + "ISO".padStart(7) + "sigma".padStart(9) + "  k = sigma/sqrt(ISO/100)");
const ks = [];
for (const r of rows) {
  const k = r.sigma / Math.sqrt(r.iso / 100);
  ks.push(k);
  console.log(r.f.slice(0, 33).padEnd(34) + String(r.iso).padStart(7) + r.sigma.toFixed(2).padStart(9) + k.toFixed(2).padStart(10));
}
ks.sort((a, b) => a - b);
const median = ks[Math.floor(ks.length / 2)];
console.log("\n  n=" + ks.length + "  median k=" + median.toFixed(2) + "  (shipped constant: 0.90)");
console.log("  eps = 0.5 * sigma = " + (0.5 * median).toFixed(2) + " * sqrt(ISO/100)");