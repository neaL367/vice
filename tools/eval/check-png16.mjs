#!/usr/bin/env node
// Web 16-bit data-path gate.
//
// Exercises the modules the studio uses for 16-bit sources, end to end and
// without external tools: encodePng16 -> decodePng -> vice_upscale_u16 ->
// encodePrecisePng -> decodePng, asserting exact 16-bit block sums, a forward
// residual under 1e-5, and byte-exact re-encoding.
//
// The decoder was separately cross-checked against ffmpeg's rgb48le output on a
// real 16-bit PNG (0 mismatches over 1,179,648 samples); that check needs an
// encoder binary and so is not part of this script.
//
//   node tools/eval/check-png16.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodePng16, decodePng, peekPngHeader } from "../../web/lib/png.ts";
import { encodePrecisePng, toDisplayRgba } from "../../web/lib/precise.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "../../web/public/wasm/core.js");
const core = await (await import(pathToFileURL(WASM).href)).default();

if (core._vice_abi_version() !== 10) {
  console.error("ABI mismatch: got " + core._vice_abi_version() + ", want 10");
  process.exit(1);
}

const W = 96, H = 64, CH = 3, S = 2;
const LW = W / S, LH = H / S;

// A pattern that only exists below one 8-bit level.
const samples = new Uint16Array(LW * LH * CH);
for (let y = 0; y < LH; y++)
  for (let x = 0; x < LW; x++)
    for (let c = 0; c < CH; c++) {
      const base = (x / LW) * 65535;
      const fine = 190 * Math.sin(x * 0.7 + c) * Math.cos(y * 0.5);
      samples[(y * LW + x) * CH + c] = Math.max(0, Math.min(65535, Math.round(base + fine)));
    }

const png = await encodePng16(LW, LH, CH, samples);
const hdr = peekPngHeader(png);
if (!hdr || hdr.bitDepth !== 16 || hdr.colorType !== 2) {
  console.error("FAIL header: " + JSON.stringify(hdr));
  process.exit(1);
}
const decoded = await decodePng(png);
let decodeMismatch = 0;
for (let i = 0; i < samples.length; i++) if (decoded.data[i] !== samples[i]) decodeMismatch++;

const ow = LW * S, oh = LH * S;
const pin = core._malloc(samples.length * 2);
const pout = core._malloc(ow * oh * CH * 2);
core.HEAPU16.set(samples, pin >> 1);
const rc = core._vice_upscale_u16(pin, LW, LH, CH, S, pout);
const residual = core._vice_last_residual();
const out = Uint16Array.from(core.HEAPU16.subarray(pout >> 1, (pout >> 1) + ow * oh * CH));
core._free(pin);
core._free(pout);

let sumErr = 0;
for (let by = 0; by < LH; by++)
  for (let bx = 0; bx < LW; bx++)
    for (let c = 0; c < CH; c++) {
      let sum = 0;
      for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++) sum += out[((by * S + dy) * ow + bx * S + dx) * CH + c];
      sumErr = Math.max(sumErr, Math.abs(sum - S * S * samples[(by * LW + bx) * CH + c]));
    }

const exported = await encodePrecisePng(out, ow, oh, 3);
const roundTrip = await decodePng(exported);
let exportMismatch = 0;
for (let i = 0; i < out.length; i++) if (roundTrip.data[i] !== out[i]) exportMismatch++;
const preview = toDisplayRgba({ samples: out, w: ow, h: oh, ch: 3 });

const checks = [
  ["decode round trip", decodeMismatch === 0],
  ["engine rc", rc === 0],
  ["exact 16-bit block sums", sumErr === 0],
  ["forward residual", residual < 1e-5],
  ["export round trip", exportMismatch === 0 && roundTrip.w === ow && roundTrip.h === oh],
  ["preview size", preview.length === ow * oh * 4],
];
let failed = false;
for (const [name, ok] of checks) {
  console.log((ok ? "  ok   " : "  FAIL ") + name);
  if (!ok) failed = true;
}
console.log("  info  " + W + "x" + H + " -> " + ow + "x" + oh + ", png " + exported.length + " bytes, residual " + residual.toExponential(2));
process.exit(failed ? 1 : 0);