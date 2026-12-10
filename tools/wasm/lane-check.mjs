// Lane-choice gate.
//
// needsTiling() decides whether an input runs whole-image or split into tiles.
// That decision is pure arithmetic over the measured memory model, so it is
// tested here rather than through the UI: at these sizes both lanes produce the
// same picture, so an end-to-end test that only checks output passes whichever
// path it takes. It cannot see the bug this gate exists for.
//
// The bug: a 700x520 image was routed to the tiled lane because the trigger
// only asked "is a dimension bigger than one tile?". Its whole-image peak is
// 51MB and tiling that same image costs 167MB at four tiles — so the split made
// a cheap job expensive. Tiling must be a comparison, not a threshold.
//
// Run: node tools/wasm/lane-check.mjs
import {
  PEAK_CAP_BYTES,
  estimatePeakBytes,
  fitsEightX,
  maxTilingLanes,
  needsTiling,
  supportsEightX,
  tiledPeakBytes,
} from "../../web/engine/memory.ts";
import {
  HALO,
  PADDED_TILE,
  TILE,
  TILE_8,
  tileCount,
  tileSize,
} from "../../web/engine/tiling.ts";

let failed = 0;
function check(ok, message) {
  if (!ok) {
    console.error("  FAIL " + message);
    failed++;
  } else {
    console.log("  ok   " + message);
  }
}

// --- 1. Tiling never costs more than the run it replaces --------------------
// Whenever the whole-image peak already fits the ceiling, splitting must be
// justified by being cheaper. This is the invariant the old trigger broke.
for (const [w, h] of [[700, 520], [600, 40], [384, 384], [1024, 768], [1536, 1024]]) {
  for (const s of [2, 3, 4]) {
    const whole = estimatePeakBytes(w, h, s);
    if (whole > PEAK_CAP_BYTES) continue; // a refusal case, covered below
    const tiled = needsTiling(w, h, s);
    check(
      !tiled || tiledPeakBytes(w, h, s) < whole,
      `${w}x${h} @${s}x: if tiled, must be cheaper than whole-image (${(whole / 1048576) | 0}MB)`,
    );
  }
}

// --- 2. Oversized inputs are always tiled (never refused for size) ---------
for (const [w, h] of [[2048, 2048], [3000, 2000], [800, 5000]]) {
  check(needsTiling(w, h, 2), `${w}x${h} @2x: above the ceiling, must tile rather than refuse`);
}

// --- 3. Concurrency bound holds at every scale -----------------------------
for (const s of [2, 3, 4, 8]) {
  const lanes = maxTilingLanes(s);
  const padded = tileSize(s) + 2 * HALO;
  check(lanes >= 1 && lanes <= 8, `${s}x: lane count ${lanes} within 1..8`);
  check(
    lanes * estimatePeakBytes(padded, padded, s) <= PEAK_CAP_BYTES,
    `${s}x: ${lanes} lanes stay under the ${PEAK_CAP_BYTES / 1048576}MB ceiling`,
  );
}

// --- 4. Tile count bounds concurrency --------------------------------------
check(tileCount(700, 520) === 4, "700x520 needs 4 tiles");
check(tileCount(256, 256) === 1, "256x256 needs 1 tile");
check(
  tiledPeakBytes(700, 520, 4) <= 4 * estimatePeakBytes(PADDED_TILE, PADDED_TILE, 4),
  "a 4-tile image is not charged for more lanes than it has tiles",
);

// --- 5. 8x follows the byte model: whole when it fits, tiled when needed ---
// The old policy capped 8x at a fixed 384px side and never tiled it. 8x now
// stages 2->4->8 through the ranged progressive entry with a smaller cell, so
// the measured byte model decides. These pin each consequence of that policy.
check(fitsEightX(384, 384), "384x384 @8x whole-image fits the ceiling");
check(fitsEightX(385, 24), "8x cap is the byte model, not a side (narrow 385x24 fits)");
check(!fitsEightX(400, 400), "400x400 @8x whole-image exceeds the ceiling");
check(needsTiling(400, 400, 8), "400x400 @8x must tile rather than refuse");
check(supportsEightX(400, 400), "8x stays available at a size that only fits tiled");
check(!needsTiling(385, 24, 8), "a narrow 8x image runs whole-image (tiling would cost more)");
check(tileSize(8) === TILE_8 && TILE_8 < TILE, "8x uses the smaller tile cell");
check(
  maxTilingLanes(8) * estimatePeakBytes(TILE_8 + 2 * HALO, TILE_8 + 2 * HALO, 8) <= PEAK_CAP_BYTES,
  "one 8x lane fits the ceiling",
);
check(tiledPeakBytes(600, 600, 8) <= PEAK_CAP_BYTES, "tiled 8x stays under the ceiling");
check(tileCount(600, 600, 8) === 9, "600x600 @8x needs 9 cells (256px)");
check(!needsTiling(600, 600, 2), "600x600 @2x runs whole-image (cheaper than tiling)");

if (failed > 0) {
  console.error(`LANE FAIL: ${failed} case(s) — the lane choice no longer follows the memory model.`);
  process.exit(1);
}
console.log("LANE DECISION PASS");
