// EXIF ISO reader and the ISO -> noise-level mapping for the opt-in noise mode.
//
// Why EXIF: noise tolerance needs the actual noise level, and pixels cannot
// supply it (a clean texture reads as noisy as a real ISO 3200 frame — measured:
// median 5.5 on clean LR vs 11.5 at true sigma 8). Camera ISO is the one honest
// source, so it is the only signal this module trusts.
//
// The mapping is a heuristic, deliberately conservative, and easy to replace:
// sensor noise grows roughly with sqrt(ISO), and the engine wants eps around
// half sigma (measured best at sigma 8 -> eps 4).

const isoByImage = new WeakMap<Uint8ClampedArray, ExifIso>();

/** Attach the source's EXIF ISO to its decoded preview buffer. */
export function registerIso(preview: Uint8ClampedArray, info: ExifIso | null): void {
  // ISO 0 / negative is not a usable noise declaration; exposing it would show
  // a toggle whose eps is always 0.
  if (info && Number.isFinite(info.iso) && info.iso > 0) isoByImage.set(preview, info);
}

/** Look up the EXIF ISO attached to a decoded image, if any. */
export function lookupIso(preview: Uint8ClampedArray): ExifIso | null {
  return isoByImage.get(preview) ?? null;
}

export interface ExifIso {
  iso: number;
  /** Declared noise level in 8-bit sample units, ready for vice_upscale_noisy. */
  eps: number;
}

/**
 * sigma ≈ 0.9 * sqrt(ISO/100) levels; eps is the half-sigma the engine wants.
 *
 * The 0.9 is NOT calibrated against real camera files — it is a plausibility
 * argument. tools/eval/calibrate-iso.mjs measures the real relationship from a
 * folder of ISO-tagged photos and prints the constant to use; its --selftest
 * first quantifies the estimator's own bias (JPEG blocking reads +23% high).
 * Treat over-declaration as the risk to avoid: it costs ~0.19 dB on a clean
 * image, so the UI never auto-arms the mode and always shows the eps it would
 * apply next to the toggle.
 */
export function epsFromIso(iso: number): number {
  if (!Number.isFinite(iso) || iso <= 0) return 0;
  const sigma = 0.9 * Math.sqrt(iso / 100);
  return Math.min(24, Math.max(0, 0.5 * sigma));
}

function readU16(b: Uint8Array, o: number, le: boolean): number {
  return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
}
function readU32(b: Uint8Array, o: number, le: boolean): number {
  return le
    ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

const ISO_TAG = 0x8827; // PhotographicSensitivity
const ORIENTATION_TAG = 0x0112;
const EXIF_IFD = 0x8769;

/** Parses the TIFF/Exif block and returns the ISO value, or null. */
export function parseExifIso(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49; // "II" little-endian
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d; // "MM" big-endian
  if (!le && !be) return null;
  if (readU16(tiff, 2, le) !== 42) return null;

  const readIfd = (offset: number, wantExifPointer: boolean): { iso: number | null; exifOffset: number | null } => {
    if (offset + 2 > tiff.length) return { iso: null, exifOffset: null };
    const count = readU16(tiff, offset, le);
    let exifOffset: number | null = null;
    for (let i = 0; i < count; i++) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > tiff.length) break;
      const tag = readU16(tiff, entry, le);
      const type = readU16(tiff, entry + 2, le);
      const value = readU32(tiff, entry + 8, le);
      if (wantExifPointer && tag === EXIF_IFD) {
        exifOffset = value;
      } else if (tag === ISO_TAG) {
        // SHORT (3) stores the value inline in the first two bytes of the field;
        // LONG (4) stores it as a count-1 value.
        if (type === 3) return { iso: readU16(tiff, entry + 8, le), exifOffset };
        if (type === 4) return { iso: value, exifOffset };
      }
    }
    return { iso: null, exifOffset };
  };

  const ifd0 = readU32(tiff, 4, le);
  const top = readIfd(ifd0, true);
  if (top.iso !== null) return top.iso;
  if (top.exifOffset !== null) {
    const sub = readIfd(top.exifOffset, false);
    if (sub.iso !== null) return sub.iso;
  }
  return null;
}

/** TIFF orientation (1..8) from IFD0; 1 means no rotation needed. */
export function parseExifOrientation(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!le && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  if (readU16(tiff, 2, le) !== 42) return null;
  const offset = readU32(tiff, 4, le);
  if (offset + 2 > tiff.length) return null;
  const count = readU16(tiff, offset, le);
  for (let i = 0; i < count; i++) {
    const entry = offset + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    if (readU16(tiff, entry, le) !== ORIENTATION_TAG) continue;
    const type = readU16(tiff, entry + 2, le);
    if (type !== 3 && type !== 4) return null;
    const v = type === 3 ? readU16(tiff, entry + 8, le) : readU32(tiff, entry + 8, le);
    return v >= 1 && v <= 8 ? v : null;
  }
  return null;
}

/** Reads ISO from the first bytes of a file (JPEG APP1 or PNG eXIf). */
export async function readIsoFromFile(file: File): Promise<ExifIso | null> {
  const head = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());

  // JPEG: walk markers to APP1 and require the Exif identifier.
  if (head[0] === 0xff && head[1] === 0xd8) {
    let i = 2;
    while (i + 4 <= head.length) {
      if (head[i] !== 0xff) { i++; continue; }
      const marker = head[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xda || marker === 0xd9) break; // start of scan / end
      const len = (head[i + 2] << 8) | head[i + 3];
      if (marker === 0xe1 && i + 10 < head.length) {
        const id = head.subarray(i + 4, i + 10);
        if (id[0] === 0x45 && id[1] === 0x78 && id[2] === 0x69 && id[3] === 0x66) {
          const iso = parseExifIso(head.subarray(i + 10, i + 2 + len));
          if (iso !== null && iso > 0) return { iso, eps: epsFromIso(iso) };
        }
      }
      i += 2 + len;
    }
    return null;
  }

  // PNG: look for an eXIf chunk (payload is a TIFF block, no "Exif\0\0").
  if (head[0] === 0x89 && head[1] === 0x50) {
    let off = 8;
    while (off + 12 <= head.length) {
      // Unsigned, like png.ts's u32: a signed length >= 0x80000000 made
      // `off += 12 + len` add zero (or move backwards) and loop forever on a
      // crafted file. With >>> 0, off strictly increases by at least 12.
      const len = ((head[off] << 24) | (head[off + 1] << 16) | (head[off + 2] << 8) | head[off + 3]) >>> 0;
      const type = String.fromCharCode(head[off + 4], head[off + 5], head[off + 6], head[off + 7]);
      if (type === "eXIf") {
        const iso = parseExifIso(head.subarray(off + 8, off + 8 + len));
        if (iso !== null && iso > 0) return { iso, eps: epsFromIso(iso) };
      }
      if (type === "IEND") break;
      off += 12 + len;
    }
  }
  return null;
}