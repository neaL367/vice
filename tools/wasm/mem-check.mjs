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
  PADDED_TILE,
  PEAK_CAP_BYTES,
  estimatePeakBytes as EST,
  maxTilingLanes,
  tiledPeakBytes,
} from "../../web/lib/engine.ts";

// Cases the studio must be able to serve, sized at and below each lane's limit.
const CASES = [
  { label: "tiled 2x", w: 512, h: 512, ch: 4, scale: 2 },
  { label: "tiled 4x", w: 512, h: 512, ch: 4, scale: 4 },
  { label: "whole 4x", w: 384, h: 384, ch: 4, scale: 4 },
  { label: "8x max side", w: EIGHT_X_MAX_SIDE, h: EIGHT_X_MAX_SIDE, ch: 4, scale: 8 },
  { label: "8x gray", w: EIGHT_X_MAX_SIDE, h: EIGHT_X_MAX_SIDE, ch: 1, scale: 8 },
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
for (const scale of [2, 3, 4]) {
  const core = await createCore();
  const w = PADDED_TILE;
  const h = PADDED_TILE;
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
  const rc = core._vice_upscale_ranged(pin, w, h, ch, scale, pout, pr);
  const grown = core.HEAPU8.length - before;
  core._free(pin);
  core._free(pout);
  core._free(pr);
  if (rc !== 0) {
    console.error(`  tiled ${scale}x: engine rc=${rc}`);
    failed++;
    continue;
  }
  const perTile = EST(PADDED_TILE, PADDED_TILE, scale);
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

if (failed > 0) {
  console.error(
    `MEMORY FAIL: ${failed} case(s) outside the memory model — a refused job can still OOM, ` +
      "or an admitted one peaks past the ceiling.",
  );
  process.exit(1);
}
console.log("MEMORY MODEL PASS");