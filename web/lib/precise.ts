// The web studio's 16-bit precision path: file in, samples through, file out.
//
// Canvas getImageData is 8-bit RGBA, so a 16-bit source loses its low byte in
// the normal decode path. This module keeps the samples at full depth for the
// engine and for export; the on-screen preview is derived by rounding to 8 bits
// (display only, never fed back into the reconstruction).
//
// No React, no DOM beyond File/Blob: everything here is unit-testable.

import {
  decodePng, encodePng16, peekPngHeader, pngColorProfileIssue, pngExifPayload,
  type PngChannels,
} from "./png";
import { parseExifOrientation } from "./exif";

export interface PreciseSource {
  w: number;
  h: number;
  ch: PngChannels;
  /** Full-range 0..65535, interleaved. */
  samples: Uint16Array;
}

/** Returns null when the file is not a 16-bit PNG or uses a shape the precise
 *  path does not carry (gray+alpha, interlaced); the caller falls back to
 *  canvas. A real decode failure (truncated/oversized/corrupt) propagates:
 *  silently falling back would discard the low byte this path exists to keep. */
export async function readPrecisePng(file: File): Promise<PreciseSource | null> {
  // Read enough of the header to see ancillary chunks before IDAT (ICC/gAMA).
  const head = new Uint8Array(await file.slice(0, 131072).arrayBuffer());
  const hdr = peekPngHeader(head);
  if (!hdr || hdr.bitDepth !== 16) return null;
  // 2-channel gray+alpha: the engine/exporter surface is 1/3/4 only. The
  // canvas path handles it at 8 bits, which is the documented fallback.
  if (hdr.colorType === 4) return null;
  // Adam7 is only an encoder option; real files carry it. The decoder refuses
  // it, so route it to the colour-managed canvas path like gray+alpha.
  if (hdr.interlace !== 0) return null;
  // Silently treating a colour-managed source as sRGB would shift its colours.
  // Refuse the precise path with a reason the picker can show.
  const profileIssue = pngColorProfileIssue(head);
  if (profileIssue)
    throw new Error(`16-bit PNG has ${profileIssue}; re-save it as sRGB without a colour profile.`);
  const img = await decodePng(await file.arrayBuffer());
  if (img.bitDepth !== 16) return null;
  return orientPrecise(
    { w: img.w, h: img.h, ch: img.ch, samples: img.data as Uint16Array },
    parseExifOrientation(pngExifPayload(head) ?? new Uint8Array(0)) ?? 1,
  );
}

/** Apply the TIFF orientation to full-depth samples before preview/export. */
export function orientPrecise(src: PreciseSource, orientation: number): PreciseSource {
  const { w, h, ch } = src;
  const rotate = orientation >= 5;
  const ow = rotate ? h : w, oh = rotate ? w : h;
  if (orientation === 1) return src;
  const out = new Uint16Array(ow * oh * ch);
  for (let oy = 0; oy < oh; oy++)
    for (let ox = 0; ox < ow; ox++) {
      let sx = ox, sy = oy;
      switch (orientation) {
        case 2: sx = w - 1 - ox; break;
        case 3: sx = w - 1 - ox; sy = h - 1 - oy; break;
        case 4: sy = h - 1 - oy; break;
        case 5: sx = oy; sy = ox; break;
        case 6: sx = oy; sy = h - 1 - ox; break;
        case 7: sx = w - 1 - oy; sy = h - 1 - ox; break;
        case 8: sx = w - 1 - oy; sy = ox; break;
      }
      for (let c = 0; c < ch; c++)
        out[(oy * ow + ox) * ch + c] = src.samples[(sy * w + sx) * ch + c];
    }
  return { w: ow, h: oh, ch, samples: out };
}

const to8 = (v: number): number => (v * 255 + 32767) / 65535 | 0;

/** 8-bit RGBA preview for the studio viewport. Display only. */
export function toDisplayRgba(src: {
  samples: Uint16Array;
  w: number;
  h: number;
  ch: PngChannels;
}): Uint8ClampedArray<ArrayBuffer> {
  const { samples, w, h, ch } = src;
  const n = w * h;
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    if (ch === 1) {
      const g = to8(samples[i]);
      out[i * 4] = g;
      out[i * 4 + 1] = g;
      out[i * 4 + 2] = g;
      out[i * 4 + 3] = 255;
    } else if (ch === 3) {
      out[i * 4] = to8(samples[i * 3]);
      out[i * 4 + 1] = to8(samples[i * 3 + 1]);
      out[i * 4 + 2] = to8(samples[i * 3 + 2]);
      out[i * 4 + 3] = 255;
    } else {
      out[i * 4] = to8(samples[i * 4]);
      out[i * 4 + 1] = to8(samples[i * 4 + 1]);
      out[i * 4 + 2] = to8(samples[i * 4 + 2]);
      out[i * 4 + 3] = to8(samples[i * 4 + 3]);
    }
  }
  return out as Uint8ClampedArray<ArrayBuffer>;
}

/** Encode the reconstruction back to a 16-bit PNG at its native channel count. */
export async function encodePrecisePng(
  samples: Uint16Array,
  w: number,
  h: number,
  ch: PngChannels,
): Promise<Uint8Array> {
  return encodePng16(w, h, ch, samples);
}

// --- precise-source registry ------------------------------------------------
// The studio carries a 16-bit source alongside its 8-bit preview. The preview is
// what flows through the existing job state machine, so the source is keyed by
// the preview's sample buffer: no extra field threaded through the UI, and the
// entry disappears with the image.

const preciseByPreview = new WeakMap<Uint8ClampedArray, PreciseSource>();

export function registerPreciseSource(preview: Uint8ClampedArray, source: PreciseSource): void {
  preciseByPreview.set(preview, source);
}

export function lookupPreciseSource(preview: Uint8ClampedArray): PreciseSource | undefined {
  return preciseByPreview.get(preview);
}

export function preciseExportName(name: string, scale: number): string {
  const stem = name.replace(/\.[^.]+$/, "") || "image";
  return stem + "-" + scale + "x-16bit.png";
}
