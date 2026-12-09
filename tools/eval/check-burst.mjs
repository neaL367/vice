#!/usr/bin/env node
// E6 burst-local-weighting gate. Synthetic multi-frame LR from one truth:
// subpixel-shifted, noisy captures of the same scene. Scores the fused 2x
// result against truth and checks exact block sums against frame 0.
//
//   node tools/eval/check-burst.mjs
//   node tools/eval/check-burst.mjs --engine .scratch/probe/out/e6-local/core.js
//   NIMG=12 node tools/eval/check-burst.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readPNG, boxDown } from "./lib/images.mjs";
import { psnr, toY } from "./lib/metrics.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const argv = process.argv.slice(2);
const engineArg = argv[argv.indexOf("--engine") + 1];
const ENGINE = argv.includes("--engine") && engineArg && !engineArg.startsWith("--")
  ? path.resolve(engineArg) : path.join(ROOT, "web/public/wasm/core.js");
const NIMG = Number(process.env.NIMG || 12);
const SCALE = 2;
const SHIFTS = [0, 0.5, -0.5];

const core = await (await import(pathToFileURL(ENGINE).href)).default();
if (core._vice_abi_version() !== 11) {
  console.error("ABI mismatch: " + core._vice_abi_version());
  process.exit(1);
}

function shiftFrame(src, w, h, ch, dx, dy) {
  const out = new Float64Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = Math.min(w - 1, Math.max(0, x - dx));
      const sy = Math.min(h - 1, Math.max(0, y - dy));
      const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
      const fx = sx - x0, fy = sy - y0;
      for (let c = 0; c < ch; c++) {
        const a = src[(y0 * w + x0) * ch + c], b = src[(y0 * w + x1) * ch + c];
        const d = src[(y1 * w + x0) * ch + c], e = src[(y1 * w + x1) * ch + c];
        out[(y * w + x) * ch + c] =
          a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + d * (1 - fx) * fy + e * fx * fy;
      }
    }
  return out;
}

function fuse(lrs, w, h, ch) {
  const n = lrs.length, ow = w * SCALE, oh = h * SCALE;
  const pins = [];
  for (const f of lrs) {
    const p = core._malloc(f.length);
    core.HEAPU8.set(f, p);
    pins.push(p);
  }
  const tab = core._malloc(n * 4);
  const tv = new DataView(core.HEAPU8.buffer, tab, n * 4);
  pins.forEach((p, i) => tv.setUint32(i * 4, p, true));
  const pout = core._malloc(ow * oh * ch);
  const rc = core._vice_upscale_burst(tab, n, w, h, ch, SCALE, pout, 0);
  if (rc !== 0) throw new Error("burst rc=" + rc);
  const out = Uint8Array.from(core.HEAPU8.subarray(pout, pout + ow * oh * ch));
  core._free(pout); core._free(tab);
  for (const p of pins) core._free(p);
  return { out, ow, oh };
}

const DIR = path.join(HERE, "data/photos");
const files = fs.readdirSync(DIR).filter((f) => /\.png$/i.test(f)).sort().slice(0, NIMG);
const rows = [];
for (const file of files) {
  const img = readPNG(path.join(DIR, file));
  if (img.ch !== 3) continue;
  const truth = toY(img.data, img.ch);
  const lrs = SHIFTS.map((dx) => {
    const shifted = shiftFrame(img.data, img.w, img.h, img.ch, dx, 0);
    const down = boxDown(shifted, img.w, img.h, SCALE, img.ch);
    return Uint8Array.from(down, (x) => Math.max(0, Math.min(255, Math.round(x))));
  });
  const lw = img.w / SCALE, lh = img.h / SCALE;
  const r = fuse(lrs, lw, lh, img.ch);
  let sumErr = 0;
  for (let by = 0; by < lh; by++)
    for (let bx = 0; bx < lw; bx++)
      for (let c = 0; c < img.ch; c++) {
        let acc = 0;
        for (let dy = 0; dy < SCALE; dy++)
          for (let dx = 0; dx < SCALE; dx++)
            acc += r.out[((by * SCALE + dy) * r.ow + bx * SCALE + dx) * img.ch + c];
        sumErr = Math.max(sumErr, Math.abs(acc - SCALE * SCALE * lrs[0][(by * lw + bx) * img.ch + c]));
      }
  rows.push({ file, psnr: psnr(toY(r.out, img.ch), truth), sumErr });
}

const mean = (f) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
console.log(`burst gate: ${rows.length} images, 3 frames, ${SCALE}x`);
console.log(`  mean PSNR ${mean((r) => r.psnr).toFixed(3)} dB | worst sumError ${Math.max(...rows.map((r) => r.sumErr))}`);
