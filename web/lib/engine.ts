// vice engine wrapper: loads the WASM core once, exposes upscale with ABI check.
// Runs inside a Web Worker (never the main thread).
import type { Scale } from "../features/studio/model";
import type { ViceCore } from "../types/wasm";

export interface UpscaleResult {
  data: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  residual: number;
  ms: number;
}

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

// Tiling: inputs larger than one tile are split into overlapping tiles (halo
// covers kernel/descriptor neighborhoods; native + WASM gates prove bit-exact agreement
// against whole-image runs). Each tile runs through the ranged export with the
// GLOBAL channel clamp range, so tile results stitch exactly; only valid
// regions are kept. Tiled scales are 2/3/4 (8× inputs are capped small).
export const TILE = 512;
// 8x stages 2->4->8 in float64; a 512px padded tile already exceeds the 768MB
// ceiling at 8x. A smaller cell keeps one lane under the cap.
export const TILE_8 = 256;
export const HALO = 16;

export function tileSize(scale: number): number {
  return scale === 8 ? TILE_8 : TILE;
}

/** Padded tile side at the default scale: the geometry workers allocate. */
export const PADDED_TILE = TILE + 2 * HALO;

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

/** Tiles this geometry needs, given the studio's halo-overlapped grid. */
export function tileCount(w: number, h: number, scale: number = 2): number {
  const t = tileSize(scale);
  return Math.ceil(w / t) * Math.ceil(h / t);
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

// One core instance per worker (single-threaded WASM; ABI checked at load).
// The PROMISE is cached, not the instance: two overlapping messages used to
// both see core === null and instantiate two full Emscripten modules, leaking
// the first heap for the worker's lifetime.
let corePromise: Promise<ViceCore> | null = null;

function load(): Promise<ViceCore> {
  if (!corePromise) {
    corePromise = loadCore().catch((e) => {
      corePromise = null; // a failed load may be retried
      throw e;
    });
  }
  return corePromise;
}

async function loadCore(): Promise<ViceCore> {
  // Served from public/wasm (committed build output). The non-literal
  // specifier is deliberate: webpack/turbopackIgnore comments keep the
  // bundlers from rewriting it, and the non-static argument keeps TS from
  // trying to resolve files that only exist at runtime.
  const coreUrl = "/wasm/core.js";
  const mod = (await import(
    /* webpackIgnore: true */ /* turbopackIgnore: true */ coreUrl
  )) as {
    default: () => Promise<ViceCore>;
  };
  const c = await mod.default();
  const abi: number = c._vice_abi_version();
  if (abi !== 11) {
    // A tab left open across a deploy can end up with an old bundle (cached
    // chunk) talking to a newer wasm. The reload guard belongs on the main
    // thread; this module runs in a Worker, where `window`, sessionStorage and
    // location.reload do not exist. Ask the owner to reload, then fail anyway
    // (the navigation replaces this worker).
    if (typeof window !== "undefined") {
      const KEY = "vice:abi-reload";
      if (!sessionStorage.getItem(KEY)) {
        sessionStorage.setItem(KEY, String(abi));
        void navigator.serviceWorker?.getRegistration?.().then((r) => r?.update());
        window.location.reload();
        // The navigation is in flight; nothing downstream should run.
        return new Promise<ViceCore>(() => {});
      }
      sessionStorage.removeItem(KEY);
    } else if (typeof self !== "undefined" && typeof self.postMessage === "function") {
      self.postMessage({ type: "abiMismatch", abi });
    }
    throw new Error(
      `Vice was updated in the background (wasm ABI ${abi}, this tab expects 11). Reload the page — a hard reload clears a stale service worker.`,
    );
  }
  // The main-thread worker factory owns the reload marker; tell it a load
  // succeeded so a later deploy mismatch gets its own reload. (This module
  // runs in a Worker, so window/sessionStorage are not available here.)
  if (typeof window === "undefined" && typeof self !== "undefined" &&
      typeof self.postMessage === "function") {
    self.postMessage({ type: "abiOk" });
  }
  return c;
}

export async function upscaleTile(
  pixels: Uint8ClampedArray,
  pw: number,
  ph: number,
  scale: Scale,
  ranges: Float64Array,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  px0: number,
  py0: number,
  /** When set, the tile runs the noise-tolerant ranged entry instead (8x has no noisy entry). */
  eps?: number,
): Promise<{ data: Uint8ClampedArray<ArrayBuffer>; validW: number; validH: number; residual: number }> {
  const c = await load();
  if (pixels.length !== pw * ph * 4) throw new Error("tile sample count mismatch");
  if (ranges.length < 8) throw new Error("tile range table must hold 8 doubles");
  if (vx1 <= vx0 || vy1 <= vy0 || vx0 < px0 || vy0 < py0 || vx1 > px0 + pw || vy1 > py0 + ph)
    throw new Error("tile geometry is inconsistent");
  const pin = c._malloc(pixels.length);
  const outW = pw * scale;
  const outH = ph * scale;
  const pout = c._malloc(outW * outH * 4);
  const prange = c._malloc(64);
  if (!pin || !pout || !prange) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    if (prange) c._free(prange);
    throw new Error("WASM out of memory while allocating tile buffers");
  }

  try {
    c.HEAPU8.set(pixels, pin);
    const view = new DataView(c.HEAPU8.buffer, prange, 64);
    for (let i = 0; i < 8; i++) view.setFloat64(i * 8, ranges[i], true);

    const rc: number =
      scale === 8
        ? c._vice_upscale_ranged_progressive(pin, pw, ph, 4, scale, pout, prange)
        : eps === undefined
          ? c._vice_upscale_ranged(pin, pw, ph, 4, scale, pout, prange)
          // zeros for the shot parameters: the studio uses the scalar eps form
          : c._vice_upscale_ranged_noisy(pin, pw, ph, 4, scale, pout, eps, prange, 0, 0, 0);
    if (rc !== 0) throw new Error(`tile reconstruction failed: ${rc}`);
    const residual: number = c._vice_last_residual();

    const validW = (vx1 - vx0) * scale;
    const validH = (vy1 - vy0) * scale;
    const validBytes = new Uint8ClampedArray(validW * validH * 4);
    const sx = (vx0 - px0) * scale;
    const len = validW * 4;

    for (let y = vy0; y < vy1; y++) {
      for (let dy = 0; dy < scale; dy++) {
        const sy = (y - py0) * scale + dy;
        const srcStart = pout + (sy * outW + sx) * 4;
        const dstStart = ((y - vy0) * scale + dy) * validW * 4;
        validBytes.set(c.HEAPU8.subarray(srcStart, srcStart + len), dstStart);
      }
    }

    return {
      data: validBytes as Uint8ClampedArray<ArrayBuffer>,
      validW,
      validH,
      residual,
    };
  } finally {
    c._free(pin);
    c._free(pout);
    c._free(prange);
  }
}

export async function upscaleImage(
  input: Uint8ClampedArray,
  w: number,
  h: number,
  scale: Scale,
): Promise<UpscaleResult> {
  const c = await load();
  if (input.length !== w * h * 4) throw new Error("upscale: sample count mismatch");
  if (scale === 8 && !fitsEightX(w, h))
    throw new Error(
      `8× needs an input ≤${EIGHT_X_MAX_SIDE}px on the long side (this one is ${Math.max(w, h)}px). Use a smaller image or 4×.`,
    );
  // Tiling is owned by the main thread's worker pool (see use-studio-job);
  // a run message big enough to tile must never reach the worker.
  if (scale !== 8 && needsTiling(w, h, scale))
    throw new Error(
      `Internal dispatch error: ${w}×${h} at ${scale}× must run tiled, not whole-image.`,
    );
  const peak = estimatePeakBytes(w, h, scale);
  if (peak > PEAK_CAP_BYTES)
    throw new Error(
      `Too large for this device at ${scale}× (≈${Math.round(peak / 1048576)}MB working set). Try ${scale > 2 ? "2×" : "a smaller image"}.`,
    );
  const t0 = performance.now();
  const ow = w * scale;
  const oh = h * scale;
  const pin = c._malloc(input.length);
  const pout = c._malloc(ow * oh * 4);
  if (!pin || !pout) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    throw new Error("WASM out of memory while allocating upscale buffers");
  }
  try {
    c.HEAPU8.set(input, pin);
    // Scale 8 runs the hierarchical progressive export (staged 2→4→8 in-core);
    // 2/3/4 use the direct entry (4 is staged 2→4 since the Stage-4 adoption).
    const rc: number =
      scale === 8
        ? c._vice_upscale_progressive(pin, w, h, 4, scale, pout)
        : c._vice_upscale(pin, w, h, 4, scale, pout);
    if (rc !== 0) throw new Error(`vice_upscale failed: ${rc}`);
    const bytes = new Uint8ClampedArray(ow * oh * 4);
    bytes.set(c.HEAPU8.subarray(pout, pout + ow * oh * 4));
    const residual: number = c._vice_last_residual();
    return { data: bytes, w: ow, h: oh, residual, ms: performance.now() - t0 };
  } finally {
    // Also on a trap/abort (the OOM case): a leaked heap block outlives the
    // error in a worker that the pool keeps reusing.
    c._free(pin);
    c._free(pout);
  }
}

/**
 * Opt-in PSF-aware reconstruction (H11). The caller DECLARES lens softness in
 * LR pixels; it cannot be inferred from the residual. This path deliberately
 * waives exact block sums (no box projection) and costs ~7x the default loop,
 * so it is capped to modest inputs and never auto-armed.
 */
export async function upscaleImagePsf(
  input: Uint8ClampedArray,
  w: number,
  h: number,
  scale: Scale,
  sigma: number,
  iters = 24,
): Promise<UpscaleResult> {
  if (input.length !== w * h * 4) throw new Error("upscale: sample count mismatch");
  if (!(sigma > 0) || !Number.isFinite(sigma)) throw new Error("input softness must be positive");
  if (Math.max(w, h) > 512)
    throw new Error("Softness correction is limited to inputs ≤512px on the long side.");
  const peak = estimatePeakBytes(w, h, scale) * 3;
  if (peak > PEAK_CAP_BYTES)
    throw new Error(`Softness correction needs ≈${Math.round(peak / 1048576)}MB for this image. Try 2× or a smaller image.`);

  // load() is the single cached core loader used by every worker entry.
  const c = await load();
  if (!c._vice_upscale_psf || !c._vice_psf_last_residual)
    throw new Error("WASM core has no PSF extension");
  const t0 = performance.now();
  const ow = w * scale, oh = h * scale;
  const pin = c._malloc(input.length), pout = c._malloc(ow * oh * 4);
  if (!pin || !pout) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    throw new Error("WASM out of memory while allocating PSF buffers");
  }
  try {
    c.HEAPU8.set(input, pin);
    const rc = c._vice_upscale_psf(pin, w, h, 4, scale, pout, sigma, iters, 0.5);
    if (rc !== 0) throw new Error(`vice_upscale_psf failed: ${rc}`);
    const data = new Uint8ClampedArray(ow * oh * 4);
    data.set(c.HEAPU8.subarray(pout, pout + ow * oh * 4));
    return { data, w: ow, h: oh, residual: c._vice_psf_last_residual(), ms: performance.now() - t0 };
  } finally {
    c._free(pin);
    c._free(pout);
  }
}

/**
 * 16-bit upscale (ABI v6). Samples are full-range u16 with ch = 1 | 3 | 4, and
 * every s×s output block sums to s² × the source sample at 16-bit granularity.
 *
 * Whole-image entry; RGB/RGBA and grayscale sources that need tiling go through
 * the ranged 16-bit lane (upscaleTile16). A source whose peak working set
 * exceeds the ceiling is refused with guidance rather than silently dropped to
 * the 8-bit path, which would discard the low byte this path exists to keep.
 */
export interface UpscaleResult16 {
  data: Uint16Array;
  w: number;
  h: number;
  residual: number;
  ms: number;
}

export async function upscaleImage16(
  input: Uint16Array,
  w: number,
  h: number,
  ch: 1 | 3 | 4,
  scale: Scale,
): Promise<UpscaleResult16> {
  const c = await load();
  if (input.length !== w * h * ch) throw new Error("16-bit sample count mismatch");
  if (scale === 8 && !fitsEightX(w, h))
    throw new Error(
      `8× needs an input ≤${EIGHT_X_MAX_SIDE}px on the long side (this one is ${Math.max(w, h)}px).`,
    );
  // 16-bit I/O is not RGBA8: samples are 2 bytes per channel in and out, and
  // the studio keeps an 8-bit RGBA preview of the result alongside them.
  const peak = estimatePeakBytes(w, h, scale, ioForChannels(ch));
  if (peak > PEAK_CAP_BYTES)
    throw new Error(
      `16-bit at ${scale}× needs ≈${Math.round(peak / 1048576)}MB for this image. Use a smaller image or ${scale > 2 ? "2×" : "8-bit"}.`,
    );
  const t0 = performance.now();
  const ow = w * scale;
  const oh = h * scale;
  const pin = c._malloc(input.length * 2);
  const pout = c._malloc(ow * oh * ch * 2);
  if (!pin || !pout) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    throw new Error("WASM out of memory while allocating 16-bit buffers");
  }
  try {
    c.HEAPU16.set(input, pin >> 1);
    const rc: number = c._vice_upscale_u16(pin, w, h, ch, scale, pout);
    if (rc !== 0) throw new Error(`vice_upscale_u16 failed: ${rc}`);
    const residual: number = c._vice_last_residual();
    const base = pout >> 1;
    const data = Uint16Array.from(c.HEAPU16.subarray(base, base + ow * oh * ch));
    return { data, w: ow, h: oh, residual, ms: performance.now() - t0 };
  } finally {
    c._free(pin);
    c._free(pout);
  }
}

// 16-bit tiled entry (ABI v7). Mirrors upscaleTile: the caller supplies the
// GLOBAL per-channel clamp range (in 16-bit sample units) so tiles stitch
// bit-exactly against a whole-image run, and only the valid region is returned.
/** Core-dependent body, exported so tiling can be tested without a browser. */
export function tile16WithCore(
  c: ViceCore,
  samples: Uint16Array,
  pw: number,
  ph: number,
  scale: Scale,
  ranges: Float64Array,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  px0: number,
  py0: number,
  ch: 1 | 3 | 4,
): { data: Uint16Array; validW: number; validH: number; residual: number } {
  if (scale === 8) throw new Error("16-bit tiled 8x is not supported (use whole-image)");
  if (samples.length !== pw * ph * ch) throw new Error("16-bit tile sample count mismatch");
  if (ranges.length < 8) throw new Error("tile range table must hold 8 doubles");
  if (vx1 <= vx0 || vy1 <= vy0 || vx0 < px0 || vy0 < py0 || vx1 > px0 + pw || vy1 > py0 + ph)
    throw new Error("tile geometry is inconsistent");
  const outW = pw * scale;
  const outH = ph * scale;
  const pin = c._malloc(samples.length * 2);
  const pout = c._malloc(outW * outH * ch * 2);
  const prange = c._malloc(64);
  if (!pin || !pout || !prange) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    if (prange) c._free(prange);
    throw new Error("WASM out of memory while allocating 16-bit tile buffers");
  }
  try {
    c.HEAPU16.set(samples, pin >> 1);
    const view = new DataView(c.HEAPU8.buffer, prange, 64);
    for (let i = 0; i < 8; i++) view.setFloat64(i * 8, ranges[i], true);
    const rc: number = c._vice_upscale_ranged_u16(pin, pw, ph, ch, scale, pout, prange);
    if (rc !== 0) throw new Error(`vice_upscale_ranged_u16 failed: ${rc}`);
    const residual = c._vice_last_residual();
    const validW = (vx1 - vx0) * scale;
    const validH = (vy1 - vy0) * scale;
    const out = new Uint16Array(validW * validH * ch);
    const base = pout >> 1;
    const sx = (vx0 - px0) * scale;
    const rowSamples = validW * ch;
    for (let y = vy0; y < vy1; y++) {
      for (let dy = 0; dy < scale; dy++) {
        const sy = (y - py0) * scale + dy;
        const from = base + (sy * outW + sx) * ch;
        out.set(c.HEAPU16.subarray(from, from + rowSamples), ((y - vy0) * scale + dy) * rowSamples);
      }
    }
    return { data: out, validW, validH, residual };
  } finally {
    c._free(pin);
    c._free(pout);
    c._free(prange);
  }
}

export async function upscaleTile16(
  samples: Uint16Array,
  pw: number,
  ph: number,
  scale: Scale,
  ranges: Float64Array,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  px0: number,
  py0: number,
  ch: 1 | 3 | 4,
): Promise<{ data: Uint16Array; validW: number; validH: number; residual: number }> {
  const c = await load();
  return tile16WithCore(c, samples, pw, ph, scale, ranges, vx0, vy0, vx1, vy1, px0, py0, ch);
}

/**
 * Noise-tolerant upscale (ABI v8, opt-in). eps is the declared noise level in
 * 8-bit sample units; this path deliberately waives the exact block-sum
 * guarantee (see core/include/vice.h), because that guarantee is what pins
 * sensor noise into the output.
 */
export async function upscaleImageNoisy(
  input: Uint8ClampedArray,
  w: number,
  h: number,
  scale: Scale,
  eps: number,
): Promise<UpscaleResult> {
  const c = await load();
  if (input.length !== w * h * 4) throw new Error("upscale: sample count mismatch");
  if (scale === 8 && !fitsEightX(w, h))
    throw new Error(
      `8× needs an input ≤${EIGHT_X_MAX_SIDE}px on the long side (this one is ${Math.max(w, h)}px). Use a smaller image or 4×.`,
    );
  // Whole-image entry. Large inputs are routed through the tiled lane by the
  // studio, which passes eps to the ranged noisy export (upscaleTile), so this
  // path only sees geometries that fit the whole-image memory ceiling.
  const peak = estimatePeakBytes(w, h, scale);
  if (peak > PEAK_CAP_BYTES)
    throw new Error(`Too large for this device at ${scale}× (≈${Math.round(peak / 1048576)}MB working set).`);
  const t0 = performance.now();
  const ow = w * scale;
  const oh = h * scale;
  const pin = c._malloc(input.length);
  const pout = c._malloc(ow * oh * 4);
  if (!pin || !pout) {
    if (pin) c._free(pin);
    if (pout) c._free(pout);
    throw new Error("WASM out of memory while allocating buffers");
  }
  try {
    c.HEAPU8.set(input, pin);
    const rc: number = c._vice_upscale_noisy(pin, w, h, 4, scale, pout, eps);
    if (rc !== 0) throw new Error(`vice_upscale_noisy failed: ${rc}`);
    const residual: number = c._vice_last_residual();
    const data = new Uint8ClampedArray(ow * oh * 4);
    data.set(c.HEAPU8.subarray(pout, pout + ow * oh * 4));
    return { data: data as Uint8ClampedArray<ArrayBuffer>, w: ow, h: oh, residual, ms: performance.now() - t0 };
  } finally {
    c._free(pin);
    c._free(pout);
  }
}

/**
 * Burst fusion: n same-size RGBA frames through vice_upscale_burst with
 * NULL shifts (registration + gating in-core). Frame 0 is the reference.
 * Synchronous in-core — progress stays indeterminate (elapsed timer shows).
 */
export async function upscaleBurst(
  inputs: Uint8ClampedArray[],
  w: number,
  h: number,
  scale: Scale,
): Promise<UpscaleResult> {
  const c = await load();
  if (inputs.length < 2) throw new Error("Burst needs at least two frames.");
  if (inputs.length > BURST_MAX_FRAMES)
    throw new Error(`Burst takes at most ${BURST_MAX_FRAMES} frames (got ${inputs.length}).`);
  if (scale === 8) throw new Error("Burst stops at 4× — 8× fuses more than this device should attempt.");
  // The core's burst entry accepts 2 or 4 only (vice_upscale_burst, core/src/api.cpp);
  // 3 passes the UI's range check but returns -1 from the engine, so refuse it
  // here with the same message the dock shows instead of surfacing "failed: -1".
  if (scale === 3) throw new Error("Burst fusion is 2× or 4× only.");
  if (Math.max(w, h) > BURST_MAX_SIDE)
    throw new Error(
      `Burst frames larger than ${BURST_MAX_SIDE}px on the long side are refused (got ${Math.max(w, h)}px).`,
    );
  const peak = estimateBurstPeakBytes(w, h, scale, inputs.length);
  if (peak > PEAK_CAP_BYTES)
    throw new Error(
      `Burst working set too large for this device at ${scale}× with ${inputs.length} frames (≈${Math.round(peak / 1048576)}MB). Use fewer frames or 2×.`,
    );
  const t0 = performance.now();
  const pins: number[] = [];
  let ptab = 0;
  let pout = 0;
  try {
    for (const f of inputs) {
      if (f.length !== w * h * 4) throw new Error("Burst frames must share dimensions.");
      const p = c._malloc(f.length);
      if (!p) throw new Error("WASM out of memory while staging burst frames");
      c.HEAPU8.set(f, p);
      pins.push(p);
    }
    ptab = c._malloc(pins.length * 4);
    if (!ptab) throw new Error("WASM out of memory while building the burst frame table");
    const view = new DataView(c.HEAPU8.buffer, ptab, pins.length * 4);
    pins.forEach((p, i) => view.setUint32(i * 4, p, true));
    const ow = w * scale;
    const oh = h * scale;
    pout = c._malloc(ow * oh * 4);
    if (!pout) throw new Error("WASM out of memory while allocating the burst result");
    const rc: number = c._vice_upscale_burst(ptab, pins.length, w, h, 4, scale, pout, 0);
    if (rc !== 0) throw new Error(`vice_upscale_burst failed: ${rc}`);
    const bytes = new Uint8ClampedArray(ow * oh * 4);
    bytes.set(c.HEAPU8.subarray(pout, pout + ow * oh * 4));
    const residual: number = c._vice_last_residual();
    return { data: bytes, w: ow, h: oh, residual, ms: performance.now() - t0 };
  } finally {
    if (ptab) c._free(ptab);
    for (const p of pins) c._free(p);
    if (pout) c._free(pout);
  }
}