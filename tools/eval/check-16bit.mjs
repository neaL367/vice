#!/usr/bin/env node
// 16-bit path gate (ABI v6).
//
// Proves the thing the 8-bit path cannot do: carry detail finer than one 8-bit
// level. The synthetic truth is a full-range ramp plus a fine pattern of
// amplitude 180/65535 (0.7 of an 8-bit level). Downscaled to LR and rebuilt,
// the 16-bit path keeps that structure while the 8-bit path has already
// rounded it away at the input boundary.
//
//   node tools/eval/check-16bit.mjs
//
// Exits 1 if exact 16-bit block sums break, the forward residual rises above
// 1e-5, or the 16-bit path fails to beat the 8-bit path by 1 dB.

import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "../../web/public/wasm/core.js");
const core = await (await import(pathToFileURL(WASM).href)).default();

if (core._vice_abi_version() !== 10) {
  console.error("ABI mismatch: got " + core._vice_abi_version() + ", want 10");
  process.exit(1);
}

const N = 128, S = 2, LW = N / S;

function up8(lr, w, h, s) {
  const ow = w * s, oh = h * s;
  const a = core._malloc(lr.length), b = core._malloc(ow * oh);
  core.HEAPU8.set(lr, a);
  if (core._vice_upscale(a, w, h, 1, s, b) !== 0) throw new Error("vice_upscale failed");
  const out = Uint8Array.from(core.HEAPU8.subarray(b, b + ow * oh));
  core._free(a); core._free(b);
  return out;
}

function up16(lr, w, h, s) {
  const ow = w * s, oh = h * s;
  const a = core._malloc(lr.length * 2), b = core._malloc(ow * oh * 2);
  core.HEAPU16.set(lr, a >> 1);
  const rc = core._vice_upscale_u16(a, w, h, 1, s, b);
  const out = Uint16Array.from(core.HEAPU16.subarray(b >> 1, (b >> 1) + ow * oh));
  core._free(a); core._free(b);
  if (rc !== 0) throw new Error("vice_upscale_u16 failed: " + rc);
  return out;
}

const truth = new Float64Array(N * N);
for (let y = 0; y < N; y++)
  for (let x = 0; x < N; x++) {
    const ramp = (x / (N - 1)) * 65535;
    const fine = 180 * Math.sin(x * 0.9) * Math.cos(y * 0.7);
    truth[y * N + x] = Math.max(0, Math.min(65535, Math.round(ramp + fine)));
  }

const lr16 = new Uint16Array(LW * LW);
for (let y = 0; y < LW; y++)
  for (let x = 0; x < LW; x++) {
    let acc = 0;
    for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++) acc += truth[(y * S + dy) * N + x * S + dx];
    lr16[y * LW + x] = Math.round(acc / (S * S));
  }
const lr8 = new Uint8Array(LW * LW);
for (let i = 0; i < LW * LW; i++) lr8[i] = Math.round(lr16[i] / 257);

const out8 = up8(lr8, LW, LW, S);
const out16 = up16(lr16, LW, LW, S);
const residual = core._vice_last_residual();

function psnr16(get, scale) {
  let se = 0;
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const e = get(y * N + x) * scale - truth[y * N + x];
      se += e * e;
    }
  return 10 * Math.log10((65535 * 65535) / (se / (N * N)));
}

let sumErr = 0;
for (let by = 0; by < LW; by++)
  for (let bx = 0; bx < LW; bx++) {
    let sum = 0;
    for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++) sum += out16[(by * S + dy) * LW * S + bx * S + dx];
    sumErr = Math.max(sumErr, Math.abs(sum - S * S * lr16[by * LW + bx]));
  }

const p8 = psnr16((i) => out8[i], 257);
const p16 = psnr16((i) => out16[i], 1);
const gain = p16 - p8;

console.log("16-bit pipeline, 2x, sub-8-bit detail (amplitude 180/65535):");
console.log("  8-bit path   " + p8.toFixed(2) + " dB");
console.log("  16-bit path  " + p16.toFixed(2) + " dB   (+" + gain.toFixed(2) + ")");
console.log("  block sums   worst error " + sumErr);
console.log("  residual     " + residual.toExponential(2));

let failed = false;
if (sumErr !== 0) { console.error("FAIL exact 16-bit block sums"); failed = true; }
if (!(residual < 1e-5)) { console.error("FAIL forward residual"); failed = true; }
if (!(gain > 1.0)) { console.error("FAIL 16-bit path must beat the 8-bit path by >1 dB"); failed = true; }
process.exit(failed ? 1 : 0);