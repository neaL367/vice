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
import { encodePng16, decodePng, peekPngHeader, pngColorProfileIssue } from "../../web/lib/png.ts";
import { encodePrecisePng, toDisplayRgba, orientPrecise } from "../../web/lib/precise.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "../../web/public/wasm/core.js");
const core = await (await import(pathToFileURL(WASM).href)).default();

if (core._vice_abi_version() !== 11) {
  console.error("ABI mismatch: got " + core._vice_abi_version() + ", want 11");
  process.exit(1);
}

// Gray+alpha (colorType 4) is a legal 16-bit PNG the studio cannot carry:
// the engine and the exporter take 1/3/4 channels. It used to fail as
// "Truncated PNG data" (the 2-channel stride was read as 4), which hid the real
// cause. It must now be refused by name — a clear message, not a stride bug.
{
  const { deflateSync } = await import("node:zlib");
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  // 2x1, 16-bit, colorType 4: four samples (two per pixel).
  const raw = Buffer.from([0, 0x03, 0xe8, 0xff, 0xff, 0x07, 0xd0, 0x75, 0x30]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 16;
  ihdr[9] = 4;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  let msg = null;
  try {
    await decodePng(new Uint8Array(png));
  } catch (e) {
    msg = String(e.message);
  }
  if (!msg || !/gray\+alpha/i.test(msg)) {
    console.error("  FAIL gray+alpha PNG should be refused by name, got: " + msg);
    process.exit(1);
  }
  console.log("  ok   gray+alpha PNG refused with a clear message");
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
// Corrupt one IDAT data byte: the chunk CRC must catch it instead of decoding
// plausible-but-wrong pixels.
let crcCaught = false;
{
  const bad = Uint8Array.from(png);
  const idat = Buffer.from(bad).indexOf("IDAT");
  if (idat < 0) throw new Error("encoded PNG has no IDAT");
  bad[idat + 4] ^= 0x01;
  try {
    await decodePng(bad);
  } catch (e) {
    crcCaught = /CRC/i.test(String(e.message));
  }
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

// A non-sRGB gAMA chunk must be detected so the precise path can refuse the
// file instead of silently shifting its colours.
const badGamma = new Uint8Array(8 + 12 + 4);
badGamma.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
new DataView(badGamma.buffer).setUint32(8, 4);
badGamma.set([0x67, 0x41, 0x4d, 0x41], 12); // "gAMA"
new DataView(badGamma.buffer).setUint32(16, 233000);

const checks = [
  ["non-sRGB gamma is detected", pngColorProfileIssue(badGamma) === "non-sRGB gamma"],
  [
    "EXIF orientation 6 rotates full-depth samples",
    (() => {
      const r = orientPrecise({ w: 2, h: 1, ch: 1, samples: Uint16Array.from([100, 200]) }, 6);
      return r.w === 1 && r.h === 2 && r.samples[0] === 100 && r.samples[1] === 200;
    })(),
  ],
  ["corrupt IDAT is rejected by CRC", crcCaught],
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