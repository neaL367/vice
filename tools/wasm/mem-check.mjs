// Memory model guard: the web engine refuses jobs by a hand-written byte
// estimate (web/lib/engine.ts estimatePeakBytes) rather than by measurement.
// When that estimate is optimistic the refusal never fires and the WASM heap
// grows past what the tab can carry — the exact OOM the ceiling exists to
// prevent. This probe measures the real heap growth of each supported lane and
// fails when the shipped estimate under-counts it.
//
// Run: node tools/wasm/mem-check.mjs
import createCore from "../../web/public/wasm/core.js";

// Imported, not mirrored: the point is to test the SHIPPED model against
// measurement, so the constants must move with the engine.
import {
  EIGHT_X_MAX_SIDE,
  PEAK_CAP_BYTES,
  estimateBurstPeakBytes as ESTB,
  estimatePeakBytes as EST,
  maxTilingLanes,
  tiledPeakBytes,
} from "../../web/engine/memory.ts";
import { PADDED_TILE, TILE_8, tileSize } from "../../web/engine/tiling.ts";

// Cases the studio must be able to serve, sized at and below each lane's limit.
const CASES = [
  { label: "tiled 2x", w: 512, h: 512, ch: 4, scale: 2 },
  { label: "tiled 4x", w: 512, h: 512, ch: 4, scale: 4 },
  { label: "whole 4x", w: 384, h: 384, ch: 4, scale: 4 },
  { label: "8x max side", w: EIGHT_X_MAX_SIDE, h: EIGHT_X_MAX_SIDE, ch: 4, scale: 8 },
  { label: "8x gray", w: EIGHT_X_MAX_SIDE, h: EIGHT_X_MAX_SIDE, ch: 1, scale: 8 },
  { label: "8x tiled cell", w: TILE_8 + 32, h: TILE_8 + 32, ch: 4, scale: 8 },
];

let failed = 0;
for (const { label, w, h, ch, scale } of CASES) {
  const core = await createCore(); // fresh instance: growth is attributable
  const px = new Uint8Array(w * h * ch).map((_, i) => (i * 37) & 255);
  // Sample the heap BEFORE any allocation: the I/O buffers are part of what the
  // shipped estimate must cover, so they must be part of what is measured.
  const before = core.HEAPU8.length;
  const pin = core._malloc(px.length);
  core.HEAPU8.set(px, pin);
  const pout = core._malloc(w * scale * h * scale * ch);
  const rc =
    scale === 8
      ? core._vice_upscale_progressive(pin, w, h, ch, scale, pout)
      : core._vice_upscale(pin, w, h, ch, scale, pout);
  const peak = core.HEAPU8.length;
  core._free(pin);
  core._free(pout);
  if (rc !== 0) {
    console.error(`  ${label}: engine rc=${rc}`);
    failed++;
    continue;
  }
  const grown = peak - before;
  const est = EST(w, h, scale);
  // Two invariants, both required for a case the studio claims to serve:
  // the estimate must not under-count the measured growth, and the advertised
  // size must actually be admitted by the ceiling (the 8x cap once exceeded it).
  const ok = est >= grown && est <= PEAK_CAP_BYTES;
  const admission = est <= PEAK_CAP_BYTES ? "admitted" : "REFUSED";
  console.log(
    `  ${label} ${w}x${h} ch${ch} ${scale}x: measured ${(grown / 1048576).toFixed(0)}MB, ` +
      `estimate ${(est / 1048576).toFixed(0)}MB (${admission}) ${ok ? "ok" : "UNDER-COUNTS"}`,
  );
  if (!ok) failed++;
}
// --- tiled lane -----------------------------------------------------------
// A tiled run peaks at lanes x one-tile growth, so the bound that matters is
// maxTilingLanes(), not the per-tile number. Measure one padded tile through
// the ranged entry and check the model against it.
for (const scale of [2, 3, 4, 8]) {
  const core = await createCore();
  const w = tileSize(scale) + 2 * 16;
  const h = w;
  const ch = 4;
  const px = new Uint8Array(w * h * ch).map((_, i) => (i * 37) & 255);
  // Before any allocation, as above: I/O counts toward the measured peak.
  const before = core.HEAPU8.length;
  const pin = core._malloc(px.length);
  core.HEAPU8.set(px, pin);
  const pout = core._malloc(w * scale * h * scale * ch);
  const pr = core._malloc(64);
  const dv = new DataView(core.HEAPU8.buffer, pr, 64);
  for (let c = 0; c < ch; c++) {
    let lo = 255;
    let hi = 0;
    for (let i = c; i < px.length; i += ch) {
      if (px[i] < lo) lo = px[i];
      if (px[i] > hi) hi = px[i];
    }
    // Float index into the 8-double range block, not a byte offset.
    dv.setFloat64(c * 2 * 8, lo, true);
    dv.setFloat64((c * 2 + 1) * 8, hi, true);
  }
  const rc = scale === 8
    ? core._vice_upscale_ranged_progressive(pin, w, h, ch, scale, pout, pr)
    : core._vice_upscale_ranged(pin, w, h, ch, scale, pout, pr);
  const grown = core.HEAPU8.length - before;
  core._free(pin);
  core._free(pout);
  core._free(pr);
  if (rc !== 0) {
    console.error(`  tiled ${scale}x: engine rc=${rc}`);
    failed++;
    continue;
  }
  const perTile = EST(w, h, scale);
  const lanes = maxTilingLanes(scale);
  const ok = perTile >= grown && lanes * grown <= PEAK_CAP_BYTES;
  console.log(
    `  tiled ${scale}x: measure ${(grown / 1048576).toFixed(0)}MB/tile, model ${(perTile / 1048576).toFixed(0)}MB, ` +
      `${lanes} lanes -> ${((lanes * grown) / 1048576).toFixed(0)}MB (cap ${PEAK_CAP_BYTES / 1048576}MB) ${ok ? "ok" : "OVER"}`,
  );
  if (!ok) failed++;
}
// The bound that matters for a tiled 4x run: lanes x one padded tile.
if (tiledPeakBytes(PADDED_TILE, PADDED_TILE, 4) > PEAK_CAP_BYTES) {
  console.error("MEMORY FAIL: the 4x tiled bound exceeds the ceiling even at one lane");
  failed++;
}

// --- the other entries the studio admits through the same model ------------
// u16, noisy, ranged-noisy and burst were all admitted with an estimate that
// was only ever validated on the 8-bit upscale entries. Each is measured here
// against the estimate its caller actually uses, with a fresh core and the heap
// sampled before any allocation.
async function measureCore(label, est, fn) {
  const core = await createCore();
  const before = core.HEAPU8.length;
  const rc = fn(core);
  const grown = core.HEAPU8.length - before;
  if (rc !== 0) {
    console.error(`  ${label}: engine rc=${rc}`);
    failed++;
    return;
  }
  const carried = est >= grown && grown > 0;
  console.log(
    `  ${label}: measured ${(grown / 1048576).toFixed(0)}MB, estimate ${(est / 1048576).toFixed(0)}MB ` +
      `${est <= PEAK_CAP_BYTES ? "admitted" : "refused"} ${carried ? "ok" : grown === 0 ? "NEVER-GREW" : "UNDER-COUNTS"}`,
  );
  if (!carried) failed++;
}

// 16-bit entry, with the I/O shape its studio admission charges.
for (const scale of [2, 8]) {
  const w = scale === 8 ? 320 : 512, h = w, ch = 4;
  await measureCore(
    `u16 ${scale}x ${w}x${h} ch4`,
    EST(w, h, scale, { src: ch * 2 + 4, dst: ch * 2 + 4 }),
    (core) => {
      const samples = new Uint16Array(w * h * ch).map((_, i) => (i * 37) & 65535);
      const pin = core._malloc(samples.length * 2);
      core.HEAPU16.set(samples, pin >> 1);
      const pout = core._malloc(w * scale * h * scale * ch * 2);
      const rc = core._vice_upscale_u16(pin, w, h, ch, scale, pout);
      core._free(pin);
      core._free(pout);
      return rc;
    },
  );
}

// Noise-tolerant whole-image entry (8 passes, same scratch shape).
{
  const w = 512, h = 512, ch = 4, scale = 2;
  await measureCore(`noisy 2x ${w}x${h} ch4`, EST(w, h, scale), (core) => {
    const px = new Uint8Array(w * h * ch).map((_, i) => (i * 37) & 255);
    const pin = core._malloc(px.length);
    core.HEAPU8.set(px, pin);
    const pout = core._malloc(w * scale * h * scale * ch);
    const rc = core._vice_upscale_noisy(pin, w, h, ch, scale, pout, 4.0);
    core._free(pin);
    core._free(pout);
    return rc;
  });
}

// Tiled noise-tolerant entry at the per-tile geometry (one lane's budget).
{
  const ch = 4, scale = 4;
  const w = PADDED_TILE, h = PADDED_TILE;
  await measureCore(`ranged noisy 4x tile ch4`, EST(w, h, scale), (core) => {
    const px = new Uint8Array(w * h * ch).map((_, i) => (i * 37) & 255);
    const pin = core._malloc(px.length);
    core.HEAPU8.set(px, pin);
    const pout = core._malloc(w * scale * h * scale * ch);
    const pr = core._malloc(64);
    const dv = new DataView(core.HEAPU8.buffer, pr, 64);
    for (let c = 0; c < ch; c++) {
      dv.setFloat64(c * 2 * 8, 0, true);
      dv.setFloat64((c * 2 + 1) * 8, 255, true);
    }
    const rc = core._vice_upscale_ranged_noisy(pin, w, h, ch, scale, pout, 4.0, pr, 0, 0, 0);
    core._free(pin);
    core._free(pout);
    core._free(pr);
    return rc;
  });
}

// Tiled 16-bit entry at the per-tile geometry (one lane's 16-bit budget). The
// lane count for this path is derived from the same estimate, so measuring it
// is what makes the 16-bit dispatch/lane model checkable.
{
  const ch = 4, scale = 4;
  const w = PADDED_TILE, h = PADDED_TILE;
  await measureCore(
    `ranged u16 4x tile ch4`,
    EST(w, h, scale, { src: ch * 2 + 4, dst: ch * 2 + 4 }),
    (core) => {
      const samples = new Uint16Array(w * h * ch).map((_, i) => (i * 37) & 65535);
      const pin = core._malloc(samples.length * 2);
      core.HEAPU16.set(samples, pin >> 1);
      const pout = core._malloc(w * scale * h * scale * ch * 2);
      const pr = core._malloc(64);
      const dv = new DataView(core.HEAPU8.buffer, pr, 64);
      for (let c = 0; c < ch; c++) {
        dv.setFloat64(c * 16, 0, true);
        dv.setFloat64(c * 16 + 8, 65535, true);
      }
      const rc = core._vice_upscale_ranged_u16(pin, w, h, ch, scale, pout, pr);
      core._free(pin);
      core._free(pout);
      core._free(pr);
      return rc;
    },
  );
}

// Burst entry (4 frames at 2x; registration + fusion scratch). The old 256px
// case fit inside the 64MB initial heap, so `grown` measured 0 and the model was
// never tested; this geometry must extend memory.
{
  const w = 1024, h = 1024, ch = 4, scale = 2, framesN = 4;
  await measureCore(`burst 2x ${w}x${h} ${framesN} frames`, ESTB(w, h, scale, framesN), (core) => {
    const ptrs = [];
    for (let k = 0; k < framesN; k++) {
      const f = new Uint8Array(w * h * ch).map((_, i) => (i * (37 + k)) & 255);
      const p = core._malloc(f.length);
      core.HEAPU8.set(f, p);
      ptrs.push(p);
    }
    const table = core._malloc(ptrs.length * 4);
    const tv = new DataView(core.HEAPU8.buffer, table, ptrs.length * 4);
    ptrs.forEach((p, i) => tv.setUint32(i * 4, p, true));
    const pout = core._malloc(w * scale * h * scale * ch);
    const rc = core._vice_upscale_burst(table, framesN, w, h, ch, scale, pout, 0);
    for (const p of ptrs) core._free(p);
    core._free(table);
    core._free(pout);
    return rc;
  });
}

if (failed > 0) {
  console.error(
    `MEMORY FAIL: ${failed} case(s) outside the memory model — a refused job can still OOM, ` +
      "or an admitted one peaks past the ceiling.",
  );
  process.exit(1);
}
console.log("MEMORY MODEL PASS");