// Decode platform adapter: File -> SourceImage (+ metadata).
//
// One decode path for every entry (drop, picker, paste). The 16-bit PNG branch
// keeps full-depth samples and attaches them, plus EXIF ISO, to the image's
// metadata so no downstream layer needs buffer-identity registries.
import type { StudioImage } from "../domain/model";
import { ViceError } from "../domain/errors";
import { readPrecisePng, toDisplayRgba } from "../lib/precise";
import { readIsoFromFile } from "../lib/exif";

export interface DecodedFile {
  image: StudioImage;
  name: string;
}

/** Decode one file. Refusals carry their actionable message (ViceError). */
export async function decodeImageFile(file: File): Promise<DecodedFile> {
  if (!file.type.startsWith("image/")) {
    throw new ViceError("decode", "That file isn't an image. Try another image.");
  }
  const iso = (await readIsoFromFile(file).catch(() => null))?.iso;

  // 16-bit PNG: canvas would round the samples to 8 bits, which is exactly the
  // precision the 16-bit engine path exists to preserve. Only non-16-bit or
  // by-design-unsupported shapes fall through (readPrecisePng returns null); a
  // real failure propagates so the user sees it instead of a silent downgrade.
  if (file.type === "image/png" || file.name.toLowerCase().endsWith(".png")) {
    const precise = await readPrecisePng(file);
    if (precise) {
      const preview = toDisplayRgba(precise);
      return {
        image: { data: preview, w: precise.w, h: precise.h, metadata: { iso, precise } },
        name: file.name,
      };
    }
  }

  const bmp = await createImageBitmap(file).catch(() => {
    throw new ViceError("decode", "We couldn't read this image. Try another image.");
  });
  try {
    const cap = 2048;
    const k = Math.min(1, cap / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k));
    const h = Math.max(1, Math.round(bmp.height * k));
    const read = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D): Uint8ClampedArray =>
      new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
    let data: Uint8ClampedArray;
    if (typeof OffscreenCanvas === "function") {
      const off = new OffscreenCanvas(w, h);
      const ctx = off.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new ViceError("decode", "This browser cannot decode images for processing.");
      ctx.drawImage(bmp, 0, 0, w, h);
      data = read(ctx);
    } else {
      // Older Safari: no OffscreenCanvas — decode through a detached canvas.
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new ViceError("decode", "This browser cannot decode images for processing.");
      ctx.drawImage(bmp, 0, 0, w, h);
      data = read(ctx);
    }
    return {
      image: { data: data as Uint8ClampedArray<ArrayBuffer>, w, h, metadata: { iso } },
      name: file.name,
    };
  } finally {
    bmp.close();
  }
}
