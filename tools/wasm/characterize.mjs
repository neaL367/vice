// Byte-level characterization of the shipped WASM core, per ABI entry.
//
// The refactor must not move output bytes or residuals. Existing gates check
// contracts (sums, parity, fidelity); this one pins the exact bytes each entry
// produces for a fixed set of synthetic inputs, so a refactor that "still
// passes" but changes arithmetic order fails here.
//
//   node tools/wasm/characterize.mjs           # compare against the baseline
//   node tools/wasm/characterize.mjs --update  # rewrite the baseline
//
// The baseline is only meaningful for the committed WASM build (same rule as
// the photo and golden baselines): update it deliberately when the engine or
// its toolchain changes, never to hide an unexplained difference.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import createCore from "../../web/public/wasm/core.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(HERE, "characterization.json");
const UPDATE = process.argv.includes("--update");

const core = await createCore();
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);

function pattern(w, h, ch) {
  const out = new Uint8Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        const v = 40 + ((x * 7 + y * 13 + c * 29) % 97) + (x > w / 2 ? 90 : 0) +
          Math.round(24 * Math.sin((x + y) / 5));
        out[(y * w + x) * ch + c] = Math.max(0, Math.min(255, v));
      }
  return out;
}

function rangesFor(plane, ch, depth = 255) {
  const r = new Float64Array(8);
  for (let c = 0; c < ch; c++) {
    let lo = depth, hi = 0;
    for (let i = c; i < plane.length; i += ch) {
      if (plane[i] < lo) lo = plane[i];
      if (plane[i] > hi) hi = plane[i];
    }
    r[c * 2] = lo;
    r[c * 2 + 1] = hi;
  }
  return r;
}

function rangesPtr(values) {
  const p = core._malloc(64);
  const v = new DataView(core.HEAPU8.buffer, p, 64);
  for (let i = 0; i < 8; i++) v.setFloat64(i * 8, values[i], true);
  return p;
}

function run8(fn, args, outLen, postOutArgs = []) {
  const outPtr = core._malloc(outLen);
  const rc = fn(...args, outPtr, ...postOutArgs);
  const bytes = core.HEAPU8.slice(outPtr, outPtr + outLen);
  core._free(outPtr);
  return { rc, bytes, residual: core._vice_last_residual() };
}

const results = {};

// --- exact 8-bit, direct entry -------------------------------------------------
for (const [label, w, h, ch, scale] of [
  ["exact-2x-rgb", 24, 18, 3, 2],
  ["exact-3x-gray", 21, 15, 1, 3],
  ["exact-4x-rgba", 16, 16, 4, 4],
]) {
  const plane = pattern(w, h, ch);
  const pin = core._malloc(plane.length);
  core.HEAPU8.set(plane, pin);
  const r = run8(core._vice_upscale, [pin, w, h, ch, scale], w * scale * h * scale * ch);
  core._free(pin);
  results[label] = { rc: r.rc, hash: sha(r.bytes), residual: r.residual };
}

// --- progressive 8x -----------------------------------------------------------
{
  const w = 12, h = 10, ch = 3, scale = 8;
  const plane = pattern(w, h, ch);
  const pin = core._malloc(plane.length);
  core.HEAPU8.set(plane, pin);
  const r = run8(core._vice_upscale_progressive, [pin, w, h, ch, scale],
    w * scale * h * scale * ch);
  core._free(pin);
  results["progressive-8x-rgb"] = { rc: r.rc, hash: sha(r.bytes), residual: r.residual };
}

// --- tiled 8-bit (ranged) -----------------------------------------------------
{
  const w = 32, h = 20, ch = 3, scale = 2, split = 16, halo = 8;
  const plane = pattern(w, h, ch);
  const ranges = rangesFor(plane, ch);
  const px0 = Math.max(0, split - halo), px1 = Math.min(w, split + halo);
  const tw = px1 - px0;
  const tile = new Uint8Array(tw * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < tw; x++)
      for (let c = 0; c < ch; c++) tile[(y * tw + x) * ch + c] = plane[(y * w + px0 + x) * ch + c];
  const pin = core._malloc(tile.length);
  core.HEAPU8.set(tile, pin);
  const pr = rangesPtr(ranges);
  const r = run8(core._vice_upscale_ranged, [pin, tw, h, ch, scale],
    tw * scale * h * scale * ch, [pr]);
  core._free(pin);
  core._free(pr);
  results["ranged-2x-tile"] = { rc: r.rc, hash: sha(r.bytes), residual: r.residual };
}

// --- 8x tiled through the ranged progressive entry ----------------------------
{
  const w = 300, h = 200, ch = 3, scale = 8, cell = 256, halo = 16;
  const plane = pattern(w, h, ch).map((v, i) => (i % 3 === 0 ? v : (v * 3) & 255));
  const ranges = rangesFor(plane, ch);
  const tw = Math.min(w, cell + halo), th = Math.min(h, cell + halo);
  const tile = new Uint8Array(tw * th * ch);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++)
      for (let c = 0; c < ch; c++) tile[(y * tw + x) * ch + c] = plane[(y * w + x) * ch + c];
  const pin = core._malloc(tile.length);
  core.HEAPU8.set(tile, pin);
  const pr = rangesPtr(ranges);
  const r = run8(core._vice_upscale_ranged_progressive,
    [pin, tw, th, ch, scale], tw * scale * th * scale * ch, [pr]);
  core._free(pin);
  core._free(pr);
  results["ranged-progressive-8x-tile"] = { rc: r.rc, hash: sha(r.bytes), residual: r.residual };
}

// --- 16-bit -------------------------------------------------------------------
{
  const w = 16, h = 16, ch = 3, scale = 2;
  const plane = new Uint16Array(w * h * ch);
  for (let i = 0; i < plane.length; i++) plane[i] = (i * 7919 + 1234) & 65535;
  const pin = core._malloc(plane.length * 2);
  core.HEAPU16.set(plane, pin >> 1);
  const outPtr = core._malloc(w * scale * h * scale * ch * 2);
  const rc = core._vice_upscale_u16(pin, w, h, ch, scale, outPtr);
  const base = outPtr >> 1;
  const bytes = new Uint8Array(core.HEAPU16.slice(base, base + w * scale * h * scale * ch).buffer);
  core._free(pin);
  core._free(outPtr);
  results["u16-2x-rgb"] = { rc, hash: sha(bytes), residual: core._vice_last_residual() };
}

// --- 16-bit tiled -------------------------------------------------------------
{
  const w = 40, h = 24, ch = 3, scale = 3, split = 20, halo = 8;
  const plane = new Uint16Array(w * h * ch);
  for (let i = 0; i < plane.length; i++) plane[i] = (i * 3571 + 17) & 65535;
  const ranges = rangesFor(plane, ch, 65535);
  const px0 = Math.max(0, split - halo), px1 = Math.min(w, split + halo);
  const tw = px1 - px0;
  const tile = new Uint16Array(tw * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < tw; x++)
      for (let c = 0; c < ch; c++) tile[(y * tw + x) * ch + c] = plane[(y * w + px0 + x) * ch + c];
  const pin = core._malloc(tile.length * 2);
  core.HEAPU16.set(tile, pin >> 1);
  const pr = rangesPtr(ranges);
  const outPtr = core._malloc(tw * scale * h * scale * ch * 2);
  const rc = core._vice_upscale_ranged_u16(pin, tw, h, ch, scale, outPtr, pr);
  const base = outPtr >> 1;
  const bytes = new Uint8Array(core.HEAPU16.slice(base, base + tw * scale * h * scale * ch).buffer);
  core._free(pin);
  core._free(pr);
  core._free(outPtr);
  results["ranged-u16-3x-tile"] = { rc, hash: sha(bytes), residual: core._vice_last_residual() };
}

// --- noisy (whole + tiled) ----------------------------------------------------
for (const [label, tiled] of [["noisy-2x", false], ["ranged-noisy-2x-tile", true]]) {
  const w = 32, h = 24, ch = 3, scale = 2;
  const plane = pattern(w, h, ch);
  const ranges = rangesFor(plane, ch);
  const px0 = tiled ? 8 : 0;
  const px1 = tiled ? 24 : w;
  const tw = px1 - px0;
  const sub = new Uint8Array(tw * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < tw; x++)
      for (let c = 0; c < ch; c++) sub[(y * tw + x) * ch + c] = plane[(y * w + px0 + x) * ch + c];
  const pin = core._malloc(sub.length);
  core.HEAPU8.set(sub, pin);
  const outLen = tw * scale * h * scale * ch;
  const outPtr = core._malloc(outLen);
  let rc;
  if (tiled) {
    const pr = rangesPtr(ranges);
    rc = core._vice_upscale_ranged_noisy(pin, tw, h, ch, scale, outPtr, 3.0, pr, 0, 0, 0);
    core._free(pr);
  } else {
    rc = core._vice_upscale_noisy(pin, tw, h, ch, scale, outPtr, 3.0);
  }
  const bytes = core.HEAPU8.slice(outPtr, outPtr + outLen);
  core._free(pin);
  core._free(outPtr);
  results[label] = { rc, hash: sha(bytes), residual: core._vice_last_residual() };
}

// --- PSF ----------------------------------------------------------------------
{
  const w = 32, h = 24, ch = 3, scale = 2;
  const plane = pattern(w, h, ch);
  const pin = core._malloc(plane.length);
  core.HEAPU8.set(plane, pin);
  const outLen = w * scale * h * scale * ch;
  const outPtr = core._malloc(outLen);
  const rc = core._vice_upscale_psf(pin, w, h, ch, scale, outPtr, 0.45, 24, 0.5);
  const bytes = core.HEAPU8.slice(outPtr, outPtr + outLen);
  core._free(pin);
  core._free(outPtr);
  results["psf-2x-s045"] = { rc, hash: sha(bytes), residual: core._vice_psf_last_residual() };
}

// --- burst --------------------------------------------------------------------
{
  const w = 24, h = 18, ch = 4, scale = 2;
  const planes = [0, 1, 2].map((k) => {
    const p = pattern(w, h, ch);
    return p.map((v, i) => (v + k * 3 + ((i * 5) % 7)) & 255);
  });
  const ptrs = planes.map((p) => {
    const ptr = core._malloc(p.length);
    core.HEAPU8.set(p, ptr);
    return ptr;
  });
  const table = core._malloc(ptrs.length * 4);
  const tv = new DataView(core.HEAPU8.buffer, table, ptrs.length * 4);
  ptrs.forEach((p, i) => tv.setUint32(i * 4, p, true));
  const outLen = w * scale * h * scale * ch;
  const outPtr = core._malloc(outLen);
  const rc = core._vice_upscale_burst(table, ptrs.length, w, h, ch, scale, outPtr, 0);
  const bytes = core.HEAPU8.slice(outPtr, outPtr + outLen);
  for (const p of ptrs) core._free(p);
  core._free(table);
  core._free(outPtr);
  results["burst-2x-3frames"] = { rc, hash: sha(bytes), residual: core._vice_last_residual() };
}

// --- compare / write ----------------------------------------------------------
const round = (v) => (Number.isFinite(v) ? Math.round(v * 1e12) / 1e12 : String(v));

if (UPDATE) {
  const serializable = Object.fromEntries(
    Object.entries(results).map(([label, v]) => [label, { ...v, residual: round(v.residual) }]),
  );
  fs.writeFileSync(BASELINE, JSON.stringify(serializable, null, 2) + "\n");
  console.log("characterization baseline written: " + path.relative(process.cwd(), BASELINE));
  process.exit(0);
}

if (!fs.existsSync(BASELINE)) {
  console.error("no characterization baseline — run with --update");
  process.exit(1);
}
const baseline = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
let failed = 0;
for (const [label, got] of Object.entries(results)) {
  const want = baseline[label];
  const resid = round(got.residual);
  if (!want) {
    console.log("FAIL " + label + " (no baseline - run --update)");
    failed++;
  } else if (got.rc !== want.rc || got.hash !== want.hash || resid !== want.residual) {
    console.log(
      `FAIL ${label}: rc ${got.rc}/${want.rc}, hash ${got.hash.slice(0, 12)}/${String(want.hash).slice(0, 12)}, ` +
        `residual ${resid}/${want.residual}`,
    );
    failed++;
  }
}
for (const label of Object.keys(baseline)) if (!(label in results)) {
  console.log("FAIL MISSING " + label);
  failed++;
}
console.log(failed ? `${failed} case(s) differ from the characterization baseline` : `all ${Object.keys(results).length} entries byte-identical`);
process.exit(failed ? 1 : 0);
