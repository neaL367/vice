// Tiled 16-bit reconstruction.
//
// The engine's ranged entry reconstructs a sub-rectangle against a caller-
// supplied clamp range; giving every tile the GLOBAL per-channel range (in
// 16-bit sample units) makes tiles stitch bit-exactly against a whole-image
// run, which test_all.cpp asserts at the core level. This module does the
// slicing, scheduling and stitching, and stays free of DOM/worker specifics so
// it can be tested headlessly: the caller supplies the per-tile runner.

import type { Scale } from "../features/studio/model";

export const TILE_16 = 512;
export const HALO_16 = 16;

export interface Tile16Task {
  tileId: number;
  samples: Uint16Array;
  pw: number;
  ph: number;
  vx0: number;
  vy0: number;
  vx1: number;
  vy1: number;
  px0: number;
  py0: number;
  ranges: Float64Array;
}

export interface Tile16Result {
  data: Uint16Array;
  validW: number;
  validH: number;
  vx0: number;
  vy0: number;
  residual: number;
}

export type Tile16Runner = (task: Tile16Task, lane: number) => Promise<Tile16Result>;

/** Per-channel [lo, hi] in 16-bit sample units, the shape the ranged ABI wants. */
export function channelRanges16(samples: Uint16Array, ch: number): Float64Array {
  const ranges = new Float64Array(8);
  for (let c = 0; c < ch; c++) {
    let lo = 65535;
    let hi = 0;
    for (let i = c; i < samples.length; i += ch) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    ranges[c * 2] = lo;
    ranges[c * 2 + 1] = hi;
  }
  return ranges;
}

export async function upscaleTiled16(
  samples: Uint16Array,
  w: number,
  h: number,
  ch: 3 | 4,
  scale: Exclude<Scale, 8>,
  run: Tile16Runner,
  opts: { tile?: number; halo?: number; lanes?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<{ data: Uint16Array; w: number; h: number; residual: number }> {
  const tile = opts.tile ?? TILE_16;
  const halo = opts.halo ?? HALO_16;
  const lanes = Math.max(1, opts.lanes ?? 1);
  const ow = w * scale;
  const oh = h * scale;
  const ranges = channelRanges16(samples, ch);

  const xBounds: number[] = [];
  for (let x = 0; x < w; x += tile) xBounds.push(x);
  xBounds.push(w);
  const yBounds: number[] = [];
  for (let y = 0; y < h; y += tile) yBounds.push(y);
  yBounds.push(h);

  const tasks: Tile16Task[] = [];
  let tileId = 0;
  for (let cy = 0; cy < yBounds.length - 1; cy++) {
    for (let cx = 0; cx < xBounds.length - 1; cx++) {
      const vx0 = xBounds[cx];
      const vy0 = yBounds[cy];
      const vx1 = xBounds[cx + 1];
      const vy1 = yBounds[cy + 1];
      const px0 = Math.max(0, vx0 - halo);
      const py0 = Math.max(0, vy0 - halo);
      const px1 = Math.min(w, vx1 + halo);
      const py1 = Math.min(h, vy1 + halo);
      const pw = px1 - px0;
      const ph = py1 - py0;
      const buf = new Uint16Array(pw * ph * ch);
      for (let y = 0; y < ph; y++) {
        const srcStart = ((py0 + y) * w + px0) * ch;
        buf.set(samples.subarray(srcStart, srcStart + pw * ch), y * pw * ch);
      }
      tasks.push({
        tileId: tileId++,
        samples: buf,
        pw,
        ph,
        vx0,
        vy0,
        vx1,
        vy1,
        px0,
        py0,
        ranges,
      });
    }
  }

  const results: (Tile16Result | undefined)[] = new Array(tasks.length);
  let next = 0;
  let done = 0;
  const laneCount = Math.max(1, Math.min(lanes, tasks.length));
  await Promise.all(
    Array.from({ length: laneCount }, async (_, lane) => {
      for (;;) {
        const i = next++;
        if (i >= tasks.length) return;
        const r = await run(tasks[i], lane);
        results[i] = r;
        done++;
        opts.onProgress?.(done, tasks.length);
      }
    }),
  );

  const out = new Uint16Array(ow * oh * ch);
  let residual = 0;
  for (const r of results) {
    if (!r) continue;
    residual = Math.max(residual, r.residual);
    const row = r.validW * ch;
    for (let dy = 0; dy < r.validH; dy++) {
      const from = dy * row;
      out.set(
        r.data.subarray(from, from + row),
        ((r.vy0 * scale + dy) * ow + r.vx0 * scale) * ch,
      );
    }
  }
  return { data: out, w: ow, h: oh, residual };
}
