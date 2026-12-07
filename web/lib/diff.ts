// Amplified difference heatmap between the original and the reconstruction.
//
// Pure pixel math with no DOM: the original LR image is nearest-neighbor
// resampled to the result grid and each pixel is mapped to a heat color. It
// lives here (not in the viewport) so it can run in a worker: at 2048²/4× the
// per-pixel loop is ~67M iterations, which froze the UI for seconds and built
// two full-resolution offscreen canvases just to do it.

/** 8x amplification, capped to [0, 255], on the mean |channel delta|. */
export function amplifiedMagnitude(dR: number, dG: number, dB: number): number {
  const mag = (Math.abs(dR) + Math.abs(dG) + Math.abs(dB)) / 3;
  return Math.min(255, mag * 8);
}

/** Turbo-ish heat color for an amplified magnitude: blue → cyan → yellow → red. */
export function heatColor(amp: number, out: Uint8ClampedArray, o: number): void {
  if (amp < 64) {
    out[o] = 0;
    out[o + 1] = amp * 4;
    out[o + 2] = 128 + amp * 2;
  } else if (amp < 128) {
    out[o] = (amp - 64) * 4;
    out[o + 1] = 255;
    out[o + 2] = 255 - (amp - 64) * 4;
  } else {
    out[o] = 255;
    out[o + 1] = Math.max(0, 255 - (amp - 128) * 2);
    out[o + 2] = 0;
  }
  out[o + 3] = 255;
}

/**
 * Difference heatmap of `result` against `input`, both RGBA. `input` is
 * resampled to the result grid with nearest-neighbor (the old canvas stage did
 * the same with imageSmoothingEnabled = false).
 */
export function computeDiffRgba(
  input: Uint8ClampedArray,
  iw: number,
  ih: number,
  result: Uint8ClampedArray,
  rw: number,
  rh: number,
): Uint8ClampedArray {
  if (iw <= 0 || ih <= 0 || rw <= 0 || rh <= 0) throw new Error("diff: bad dimensions");
  if (input.length !== iw * ih * 4) throw new Error("diff: input size mismatch");
  if (result.length !== rw * rh * 4) throw new Error("diff: result size mismatch");
  const out = new Uint8ClampedArray(rw * rh * 4);
  // Per-column source index, computed once instead of per pixel.
  const col = new Int32Array(rw);
  for (let x = 0; x < rw; x++) col[x] = Math.min(iw - 1, Math.floor((x * iw) / rw));
  for (let y = 0; y < rh; y++) {
    const sy = Math.min(ih - 1, Math.floor((y * ih) / rh));
    const inRow = sy * iw;
    const outRow = y * rw;
    for (let x = 0; x < rw; x++) {
      const i = (outRow + x) * 4;
      const j = (inRow + col[x]) * 4;
      const amp = amplifiedMagnitude(input[j] - result[i], input[j + 1] - result[i + 1], input[j + 2] - result[i + 2]);
      heatColor(amp, out, i);
    }
  }
  return out;
}

