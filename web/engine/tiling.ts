// Tile geometry for large inputs.
//
// Splitting is a memory-model decision (see memory.ts); this module only owns
// the grid facts: cell size per scale, halo, padded size, tile count, and the
// per-channel clamp range the tiled ABI entries (`vice_upscale_ranged*`, named
// for the caller clamp range) need for exact stitching.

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

/** Tiles this geometry needs, given the studio's halo-overlapped grid. */
export function tileCount(w: number, h: number, scale: number = 2): number {
  const t = tileSize(scale);
  return Math.ceil(w / t) * Math.ceil(h / t);
}

/** Per-channel [lo, hi] in 8-bit sample units, the shape the ranged ABI wants. */
export function channelRanges8(data: Uint8ClampedArray, ch: number): Float64Array {
  const ranges = new Float64Array(8);
  for (let c = 0; c < ch; c++) {
    let lo = 255;
    let hi = 0;
    for (let i = c; i < data.length; i += ch) {
      const v = data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    ranges[c * 2] = lo;
    ranges[c * 2 + 1] = hi;
  }
  return ranges;
}

/** Same, in 16-bit sample units. */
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
