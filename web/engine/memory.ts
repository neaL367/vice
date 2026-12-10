// Memory model and capability limits for the browser engine.
//
// Owned here (not in the engine facade, not in the UI): the numbers are
// measured against the committed WASM build and are the input to admission
// decisions. The gate tools import this module directly, which is why it is a
// module rather than constants buried in engine.ts.
import { tileCount, tileSize, HALO } from "./tiling.ts";

// Memory ceiling: peak transient is dominated by float64 HR planes.
// The core processes one channel at a time and reuses its scratch buffers, so
// peak tracks the HR plane count and NOT the channel count: measured, 512² at
// 8× grows ~1.3GB whether the image is RGBA or grayscale.
//
// Refuse with guidance instead of OOMing the worker tab. 768MB cap.
export const PEAK_CAP_BYTES = 768 * 1024 * 1024;

// A WASM heap never shrinks: after a large whole-image run the worker keeps its
// high-water mark for the life of the tab, and the next run's admission model
// would assume it starts fresh. Past this size the worker is recycled (one
// respawn) instead of being kept. Tiled lanes need no recycling: their retained
// heaps are already bounded by lanes x one-tile peak <= the ceiling.
export const WORKER_RECYCLE_BYTES = PEAK_CAP_BYTES / 4;

// Float64 planes alive at peak, expressed per HR pixel and measured on the
// committed WASM build (tools/wasm/mem-check.mjs re-measures these):
// 2× ~2.5, 3× ~5.7, 4× 8.7, 8× 9.1. Rounded up so the estimate never
// under-counts the real heap — under-counting is what lets an OOM through,
// while over-counting only refuses a job slightly early.
//
// 8× was 11, which refused the very size EIGHT_X_MAX_SIDE advertises (829MB
// estimate vs the 768MB cap) even though the build measures 687MB of growth
// plus ~38MB of I/O. 9.5 keeps the round-up policy and a margin over the
// measurement while making the cap and the ceiling agree.
const PEAK_PLANES_PER_HR_PIXEL: Record<number, number> = {
  2: 4,
  3: 8,
  4: 9.5,
  // 8x stages hold three sets of scratch buffers; measured peak after scratch
  // reuse is 741MB at 384px, so round up to 10 planes (~756MB) to keep the
  // estimate conservative without losing the 384px whole-image cap.
  8: 10,
};

// 8× carries its own input cap because the ceiling is quadratic in the side:
// 384px estimates ~755MB including I/O (measured ~725MB), which fits the
// 768MB ceiling with margin; the next few pixels do not.
export const EIGHT_X_MAX_SIDE = 384;

export function fitsEightX(w: number, h: number, io: IoShape = RGBA8_IO): boolean {
  // The measured byte model is authoritative; a narrow image (e.g. 385x24) can
  // be far cheaper than a square one at the old 384px cap. Depth-aware I/O is
  // included, so a 16-bit RGB image is refused earlier than an 8-bit one.
  return estimatePeakBytes(w, h, 8, io) <= PEAK_CAP_BYTES;
}

/** 8x is available when a whole run fits, or when one tiled lane fits. */
export function supportsEightX(w: number, h: number, io: IoShape = RGBA8_IO): boolean {
  return fitsEightX(w, h, io) || tiledPeakBytes(w, h, 8, io) <= PEAK_CAP_BYTES;
}

/** Largest square side that fits the 8× ceiling, whole or tiled (for UI copy). */
export function eightXMaxSide(io: IoShape = RGBA8_IO): number {
  let lo = 1;
  let hi = 4096;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (supportsEightX(mid, mid, io)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Burst inputs are fused jointly; five 1024px frames peak ≈170MB —
// comfortably inside the generic ceiling. Larger bursts refuse with guidance.
export const BURST_MAX_SIDE = 1024;
export const BURST_MAX_FRAMES = 8;

export function estimatePeakBytes(
  w: number,
  h: number,
  scale: number,
  // Bytes per pixel charged for the source and the result buffers. The default
  // is the measured RGBA8 shape that mem-check validates; the 16-bit path
  // passes its own, because 2-byte samples per channel plus an RGBA preview
  // are not the same I/O as one RGBA8 buffer.
  io: IoShape = RGBA8_IO,
): number {
  const hr = w * scale * (h * scale);
  // Fallback is the largest measured count, so adding a scale to the table
  // can never make an unlisted one silently under-count.
  const planes = PEAK_PLANES_PER_HR_PIXEL[scale] ?? Math.max(...Object.values(PEAK_PLANES_PER_HR_PIXEL));
  // HR float64 planes (the dominant term) plus I/O. Channel count is absent
  // from the plane term on purpose — see the note above.
  return hr * 8 * planes + w * h * io.src + hr * io.dst;
}

/** Source/result bytes per pixel, which differ between RGBA8 and 16-bit lanes. */
export interface IoShape {
  src: number;
  dst: number;
}
const RGBA8_IO: IoShape = { src: 4, dst: 4 };

/** The I/O shape the 16-bit lane actually moves (samples + RGBA preview). */
export function ioForChannels(ch: number): IoShape {
  return { src: ch * 2 + 4, dst: ch * 2 + 4 };
}

// Peak memory of ONE tiled worker, measured (tools/wasm/mem-check.mjs):
// 544² RGBA at 2/3/4× grows 28 / 165 / 332 MB. The whole-image estimate is used
// as the model here because a padded tile is, to the engine, just an image.
function oneTilePeakBytes(scale: number, io: IoShape = RGBA8_IO): number {
  const padded = tileSize(scale) + 2 * HALO;
  return estimatePeakBytes(padded, padded, scale, io);
}

/**
 * How many tiles may run concurrently without breaking the memory ceiling.
 *
 * This is the number that matters and the one that was missing: tiles run in
 * parallel, so a tiled run peaks at lanes × oneTilePeak, not at oneTilePeak.
 * Unbounded, 4× on an 8-core machine asks for 2.66 GB from a 768 MB ceiling.
 * The io shape matters too: a 16-bit tile moves more bytes than RGBA8.
 */
export function maxTilingLanes(
  scale: number,
  cap: number = PEAK_CAP_BYTES,
  io: IoShape = RGBA8_IO,
): number {
  return Math.max(1, Math.min(8, Math.floor(cap / oneTilePeakBytes(scale, io))));
}

/**
 * Peak of a tiled run for THIS image at the concurrency it would actually get.
 *
 * Capped by the tile count as well as by the memory model: a 700x520 image only
 * has four tiles, so it can never run eight workers, and charging it for eight
 * would make tiling look far more expensive than it is.
 */
export function tiledPeakBytes(
  w: number,
  h: number,
  scale: number,
  io: IoShape = RGBA8_IO,
): number {
  return Math.min(tileCount(w, h, scale), maxTilingLanes(scale, PEAK_CAP_BYTES, io)) * oneTilePeakBytes(scale, io);
}

export function needsTiling(
  w: number,
  h: number,
  scale: number,
  io: IoShape = RGBA8_IO,
): boolean {
  const whole = estimatePeakBytes(w, h, scale, io);
  const tiled = tiledPeakBytes(w, h, scale, io);
  // Tiling exists to make inputs tractable, not to split everything: tile when
  // the whole-image run will not fit the ceiling, or when splitting genuinely
  // costs less. Otherwise the whole-image lane is strictly better — same result,
  // one copy of the work, no seam.
  return whole > PEAK_CAP_BYTES || tiled < whole;
}

// Burst core layers ~6 float64 HR planes (x, shifted, up, back, corr, nd) plus
// the returned `out.x` copy and the registration/gate scratch (up0, gate_shift),
// so the measured high-water is ~9 planes. The model charges 10 to keep the
// round-up policy (over-counting refuses slightly early; under-counting OOMs).
// Per frame it charges the JS copy, the WASM pin, and the core's own double
// frame copy (4 + 4 + 8 bytes/px). The result costs one HR buffer in WASM plus
// the JS copy (8 bytes/HR px).
export function estimateBurstPeakBytes(w: number, h: number, scale: number, frames: number): number {
  const hr = w * scale * (h * scale);
  return hr * 8 * 10 + frames * w * h * 16 + hr * 8;
}
