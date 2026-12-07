// Verification of the range guarantee, on the actual pixels the user has.
//
// Every block of the reconstruction must average to exactly its source sample.
// The engine enforces it; nothing proves it to the person looking at the result.
// This checks the produced output against the input it came from, so the claim
// is testable in the UI instead of only in the test suite.
//
// Works in the sample units of the data it is given: 8-bit RGBA for the default
// path, 16-bit samples for the precise path.

export interface VerifyImage8 {
  data: Uint8ClampedArray | Uint8Array;
  w: number;
  h: number;
}

export interface VerifyResult {
  blocks: number;
  /** Blocks whose mean differs from the source sample. */
  off: number;
  /** Largest absolute deviation, in the data's own sample units. */
  maxDelta: number;
  /** Mean absolute deviation over all blocks; a magnitude for waived paths. */
  meanAbsDelta: number;
  /** True when every block is exact (maxDelta === 0). */
  exact: boolean;
}

/**
 * Compares each scale x scale output block mean against the input sample.
 * Alpha is checked like any other channel because the engine treats it as one.
 */
export function verifyBlockSums(
  output: VerifyImage8,
  input: VerifyImage8,
  scale: number,
  channels = 4,
): VerifyResult {
  if (!Number.isInteger(scale) || scale < 1) throw new Error("verify: bad scale");
  if (output.w !== input.w * scale || output.h !== input.h * scale)
    throw new Error(
      `verify: output ${output.w}x${output.h} does not match ${input.w}x${input.h} at ${scale}x`,
    );
  const { w, h } = input;
  let blocks = 0;
  let off = 0;
  let maxDelta = 0;
  let sumAbs = 0;
  const inv = 1 / (scale * scale);

  for (let by = 0; by < h; by++) {
    for (let bx = 0; bx < w; bx++) {
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) {
          const row = (by * scale + dy) * output.w;
          for (let dx = 0; dx < scale; dx++) {
            sum += output.data[(row + bx * scale + dx) * channels + c];
          }
        }
        const delta = Math.abs(sum * inv - input.data[(by * w + bx) * channels + c]);
        blocks++;
        // A non-finite delta means an out-of-bounds read; never report that as
        // "exact" just because NaN compares false against every threshold.
        if (!Number.isFinite(delta) || delta > 0) off++;
        if (Number.isFinite(delta)) {
          sumAbs += delta;
          if (delta > maxDelta) maxDelta = delta;
        }
      }
    }
  }
  return { blocks, off, maxDelta, meanAbsDelta: blocks ? sumAbs / blocks : 0, exact: off === 0 };
}

/** Same check for 16-bit samples, exact at 16-bit granularity. */
export function verifyBlockSums16(
  output: { data: Uint16Array; w: number; h: number },
  input: { data: Uint16Array; w: number; h: number; ch: number },
  scale: number,
): VerifyResult {
  if (!Number.isInteger(scale) || scale < 1) throw new Error("verify: bad scale");
  if (output.w !== input.w * scale || output.h !== input.h * scale)
    throw new Error(
      `verify: output ${output.w}x${output.h} does not match ${input.w}x${input.h} at ${scale}x`,
    );
  const ch = input.ch;
  let blocks = 0, off = 0, maxDelta = 0, sumAbs = 0;
  const inv = 1 / (scale * scale);
  for (let by = 0; by < input.h; by++) {
    for (let bx = 0; bx < input.w; bx++) {
      for (let c = 0; c < ch; c++) {
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) {
          const row = (by * scale + dy) * output.w;
          for (let dx = 0; dx < scale; dx++) sum += output.data[(row + bx * scale + dx) * ch + c];
        }
        const delta = Math.abs(sum * inv - input.data[(by * input.w + bx) * ch + c]);
        blocks++;
        if (!Number.isFinite(delta) || delta > 0) off++;
        if (Number.isFinite(delta)) {
          sumAbs += delta;
          if (delta > maxDelta) maxDelta = delta;
        }
      }
    }
  }
  return { blocks, off, maxDelta, meanAbsDelta: blocks ? sumAbs / blocks : 0, exact: off === 0 };
}
