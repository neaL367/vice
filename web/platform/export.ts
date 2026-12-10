// Export platform adapter: result -> file download.
//
// All encoding and filename policy lives here: 16-bit PNG at full depth, canvas
// encoders for PNG/WebP/AVIF/JPEG (with the flattening background), extension
// derived from the blob the browser actually produced. The UI only asks for an
// export and surfaces the typed failure.
import { hasAlpha, type ExportFormat, type Depth16Result, type StudioImage } from "../domain/model";
import { ViceError } from "../domain/errors";
import { encodeDepth16Png, depth16ExportName } from "../lib/depth16";

export interface ExportRequest {
  image: StudioImage;
  depth16?: Depth16Result;
  name: string;
  scale: number;
  format: ExportFormat;
  /** Lossy formats only, 0..1. Falls back to the per-format default. */
  quality?: number;
  /** JPEG only: background used to flatten transparency. */
  jpegBg: "white" | "black";
}

const MIME: Record<ExportFormat, string> = {
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  jpeg: "image/jpeg",
};

const QUALITY: Partial<Record<ExportFormat, number>> = { jpeg: 0.92, webp: 0.95, avif: 0.9 };

function anchorDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  // Some browsers only honor click() on an attached anchor.
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function exportImage(req: ExportRequest): Promise<void> {
  const { image, depth16, name, scale, format, jpegBg } = req;
  const mime = MIME[format];
  const quality = req.quality ?? QUALITY[format];

  // 16-bit sources export at full depth; the canvas path would quantise them to
  // 8 bits. PNG only — WebP/JPEG have no 16-bit form.
  if (depth16 && format === "png") {
    const bytes = await encodeDepth16Png(depth16.samples, depth16.w, depth16.h, depth16.ch);
    anchorDownload(URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })), depth16ExportName(name, scale));
    return;
  }

  const needBg = format === "jpeg" && hasAlpha(image);
  const paint = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
    if (!needBg) {
      ctx.putImageData(new ImageData(image.data, image.w, image.h), 0, 0);
      return;
    }
    // putImageData writes alpha verbatim (no composite), so alpha is composited
    // over the chosen background via a source-over draw.
    ctx.fillStyle = jpegBg === "black" ? "#000000" : "#ffffff";
    ctx.fillRect(0, 0, image.w, image.h);
    const tmp = document.createElement("canvas");
    tmp.width = image.w;
    tmp.height = image.h;
    tmp.getContext("2d")!.putImageData(new ImageData(image.data, image.w, image.h), 0, 0);
    ctx.drawImage(tmp, 0, 0);
  };

  let blob: Blob | null;
  if (typeof OffscreenCanvas === "function") {
    const stage = new OffscreenCanvas(image.w, image.h);
    paint(stage.getContext("2d")!);
    blob = await stage.convertToBlob({ type: mime, quality });
  } else {
    const canvas = document.createElement("canvas");
    canvas.width = image.w;
    canvas.height = image.h;
    paint(canvas.getContext("2d")!);
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));
  }
  if (!blob) {
    throw new ViceError(
      "export",
      "Export failed — the result likely exceeds this device's canvas limits. Try a smaller scale.",
    );
  }
  // Name the file after what the browser actually produced: a canvas that
  // rejects the requested MIME silently falls back to PNG, and a .webp
  // containing PNG bytes is a trap for the next tool.
  const ext =
    blob.type === "image/webp" ? "webp" : blob.type === "image/avif" ? "avif" :
    blob.type === "image/jpeg" ? "jpg" : "png";
  anchorDownload(URL.createObjectURL(blob), name.replace(/\.[^.]+$/, "") + `-${scale}x.${ext}`);
}
