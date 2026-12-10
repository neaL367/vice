// Domain model: the vocabulary every layer shares.
//
// This module depends on nothing. The engine, the application layer and the UI
// all import these types; nothing here may import UI, React, DOM, or the WASM
// bindings. Keeping the types here is what lets the engine stop importing
// `features/studio/model` (a library depending on a feature was the layer
// inversion the architecture review found).

export type Scale = 2 | 3 | 4 | 8;
export type ExportFormat = "png" | "webp" | "avif" | "jpeg";

/** A reconstructed plane at full depth (16-bit), kept for export. */
export interface Depth16Result {
  samples: Uint16Array;
  w: number;
  h: number;
  ch: 1 | 3 | 4;
}

/** Full-depth samples for a 16-bit PNG source. */
export interface Depth16Source {
  w: number;
  h: number;
  ch: 1 | 3 | 4;
  /** Full-range 0..65535, interleaved. */
  samples: Uint16Array;
}

/** Source facts that outlive the decode call (no buffer-identity side tables). */
export interface SourceMetadata {
  /** EXIF PhotographicSensitivity, when the file declared one. */
  iso?: number;
  /** Present for 16-bit PNG sources; the 8-bit preview is derived from it. */
  depth16?: Depth16Source;
}

/** An 8-bit RGBA display/reconstruction image. */
export interface StudioImage {
  data: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  metadata?: SourceMetadata;
}

export type Job =
  | { kind: "idle" }
  | { kind: "ready"; input: StudioImage; name: string; frames: StudioImage[] | null }
  | { kind: "working"; input: StudioImage; name: string; frames: StudioImage[] | null; scale: Scale; startedAt: number; progress: { done: number; total: number } | null }
  | {
      kind: "done";
      input: StudioImage;
      name: string;
      frames: StudioImage[] | null;
      scale: Scale;
      output: StudioImage;
      residual: number;
      ms: number;
      depth16?: Depth16Result;
      /** Non-zero when the result used the opt-in noise path (guarantee waived). */
      noisyEps?: number;
      /** Declared lens softness (LR px) when the PSF path was used; sums waived. */
      psfSigma?: number;
    }
  | { kind: "error"; input: StudioImage | null; name: string; frames: StudioImage[] | null; message: string };

// Full scan (memoized per image by callers). Every alpha byte is inspected:
// sparse alpha (1px borders, tiny cutouts) must be reported, and the scan
// costs a few ms even at 2048². Callers memoize; everything else subsamples
// would risk silently wrong checker/JPEG compositing.
export function hasAlpha(img: StudioImage): boolean {
  for (let i = 3; i < img.data.length; i += 4) {
    if (img.data[i] < 255) return true;
  }
  return false;
}
