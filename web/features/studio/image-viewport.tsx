"use client";

import { useEffect, useMemo, useRef } from "react";
import type { StudioImage } from "../../domain/model";
import { hasAlpha } from "../../domain/model";
import { calculateClip, type Rect } from "./geometry";
import { requestDiffRgba } from "../../lib/diff-client";

// ComparisonViewport: ONE canonical rect shared by both layers. The rect div
// is the only positioned/transformed element; OriginalLayer and EnhancedLayer
// are absolute inset-0 inside it (identical geometry by construction); the
// divider controls ONLY the enhanced clip. Pixels are drawn once per image.
export function ComparisonViewport({
  input,
  result,
  rect,
  fraction,
  mode = "split",
  zoomed = false,
}: {
  input: StudioImage;
  result: StudioImage | null;
  rect: Rect;
  fraction: number; // 0..1 image fraction: enhanced revealed right of it
  mode?: "split" | "diff";
  /** Zoomed past fit: nearest-neighbor keeps individual pixels inspectable. */
  zoomed?: boolean;
}) {
  const inRef = useRef<HTMLCanvasElement>(null);
  const outRef = useRef<HTMLCanvasElement>(null);
  const diffRef = useRef<HTMLCanvasElement>(null);
  // Kept manual: hasAlpha scans pixels and ComparisonViewport re-renders every
  // animation frame during smooth zoom — the compiler can't know this is
  // render-frequency-sensitive, so stabilize explicitly per the "expensive +
  // frequent render" rule.
  const alpha = useMemo(() => hasAlpha(input), [input]);

  useEffect(() => {
    let canceled = false;
    const c = inRef.current;
    if (!c) return;
    c.width = input.w;
    c.height = input.h;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    if (typeof createImageBitmap === "function") {
      void createImageBitmap(new ImageData(input.data, input.w, input.h)).then((bmp) => {
        if (canceled) {
          bmp.close();
          return;
        }
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
      });
    } else {
      ctx.putImageData(new ImageData(input.data, input.w, input.h), 0, 0);
    }
    return () => {
      canceled = true;
    };
  }, [input]);

  useEffect(() => {
    if (!result || !outRef.current) return;
    let canceled = false;
    const c = outRef.current;
    c.width = result.w;
    c.height = result.h;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    if (typeof createImageBitmap === "function") {
      void createImageBitmap(new ImageData(result.data, result.w, result.h)).then((bmp) => {
        if (canceled) {
          bmp.close();
          return;
        }
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
      });
    } else {
      ctx.putImageData(new ImageData(result.data, result.w, result.h), 0, 0);
    }
    return () => {
      canceled = true;
    };
  }, [result]);

  // Compute amplified difference heatmap when in diff view mode. The pixel
  // math runs in a worker: the old synchronous loop was ~67M iterations at
  // 2048²/4× and built two full-size offscreen canvases, freezing the UI.
  useEffect(() => {
    if (!result || mode !== "diff" || !diffRef.current) return;
    let canceled = false;
    const c = diffRef.current;
    void requestDiffRgba(input.data, input.w, input.h, result.data, result.w, result.h)
      .then((data) => {
        if (canceled) return;
        // Resize only when needed: assigning width clears the canvas.
        if (c.width !== result.w || c.height !== result.h) {
          c.width = result.w;
          c.height = result.h;
        }
        const ctx = c.getContext("2d");
        if (!ctx) return;
        const diffImg = ctx.createImageData(result.w, result.h);
        diffImg.data.set(data);
        ctx.putImageData(diffImg, 0, 0);
      })
      .catch(() => {
        // The heatmap is an inspection aid; split view still works.
      });
    return () => {
      canceled = true;
    };
  }, [input, result, mode]);

  // Keep all canvases mounted continuously so their pixel buffers are never destroyed
  // on mode transitions (switching between split comparison and difference heatmap).
  return (
    <div
      className={`absolute overflow-hidden ${alpha ? "vx-checker" : ""}`}
      style={{
        left: rect.x, top: rect.y, width: rect.w, height: rect.h,
        // CSS scales the image-sized canvas to the zoomed rect. At >1x the
        // browser's bilinear filter invents intermediate pixels: for an
        // upscaler comparison that hides exactly what the user is inspecting.
        imageRendering: zoomed ? "pixelated" : "auto",
      }}
    >
      <canvas ref={inRef} data-role="input" className="absolute inset-0 h-full w-full" />
      {result && (
        <div
          className="absolute inset-0 overflow-hidden"
          style={{
            clipPath: calculateClip(fraction),
            display: mode === "split" ? "block" : "none",
          }}
        >
          <canvas ref={outRef} data-role="output" className="absolute inset-0 h-full w-full" />
        </div>
      )}
      {result && (
        <canvas
          ref={diffRef}
          data-role="difference"
          className="absolute inset-0 h-full w-full"
          style={{ display: mode === "diff" ? "block" : "none" }}
        />
      )}
    </div>
  );
}
