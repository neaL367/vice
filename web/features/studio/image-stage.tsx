"use client";

import { useEffect, useRef } from "react";
import type { StudioImage } from "../../domain/model";
import { ComparisonViewport } from "./image-viewport";
import { fractionFromViewportX } from "./geometry";
import type { Rect } from "./geometry";

// Presentational stage: all geometry arrives as primitives. Canvas fills the
// measured box; chrome renders as siblings. No card, shadow or modal overlay:
// the image stays visible while processing.
export function ImageStage({
  input,
  result,
  working,
  progress,
  attachBox,
  measure,
  rect,
  fraction,
  dividerX,
  zoomed,
  dragging,
  mode = "split",
  onPointerDown,
  onWheel,
  onDoubleClick,
  onKeyDown,
  setSplit,
}: {
  input: StudioImage;
  result: StudioImage | null;
  working: boolean;
  progress: { done: number; total: number } | null;
  attachBox: (el: HTMLDivElement | null) => void;
  measure: () => DOMRect | null;
  rect: Rect;
  fraction: number;
  dividerX: number;
  zoomed: boolean;
  dragging: boolean;
  mode?: "split" | "diff";
  onPointerDown: (e: React.PointerEvent) => void;
  onWheel: (e: React.WheelEvent) => void;
  onDoubleClick: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  setSplit: (f: number) => void;
}) {
  const gripCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => gripCleanup.current?.(), []);

  function onGripDown(e: React.PointerEvent) {
    if (e.button !== 0 || working || !result) return;
    e.stopPropagation();
    const move = (ev: PointerEvent) => {
      const r = measure();
      if (!r) return;
      setSplit(fractionFromViewportX(rect, ev.clientX - r.left));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      gripCleanup.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    gripCleanup.current = up;
  }

  const pct = progress ? Math.round((progress.done / progress.total) * 100) : null;

  return (
    <div
      ref={attachBox}
      className={`relative h-full w-full overflow-hidden bg-stage select-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
        zoomed || dragging ? "touch-none" : ""
      } ${dragging ? "cursor-grabbing" : zoomed ? "cursor-grab" : "cursor-ew-resize"}`}
      onPointerDown={onPointerDown}
      onWheel={onWheel}
      onDoubleClick={onDoubleClick}
      tabIndex={0}
      role={result ? "slider" : undefined}
      aria-label={result ? "Reveal comparison" : undefined}
      aria-valuemin={result ? 0 : undefined}
      aria-valuemax={result ? 100 : undefined}
      aria-valuenow={result ? Math.round(fraction * 100) : undefined}
      onKeyDown={onKeyDown}
    >
      <ComparisonViewport
        input={input}
        result={result}
        rect={rect}
        fraction={result ? fraction : 1}
        mode={mode}
        zoomed={zoomed}
      />

      {working && (
        <div
          className="absolute inset-x-0 top-0 z-20 h-0.5 bg-stage-line"
          role={progress ? "progressbar" : undefined}
          aria-valuemin={progress ? 0 : undefined}
          aria-valuemax={progress ? 100 : undefined}
          aria-valuenow={progress && pct !== null ? pct : undefined}
        >
          <div
            className={progress ? "h-full bg-white" : "vx-indeterminate h-full w-1/3 bg-white"}
            style={progress ? { width: `${pct}%` } : undefined}
          />
        </div>
      )}

      {!working && (
        <>
          <span
            className="pointer-events-none absolute z-10 text-[11px] font-medium tracking-[0.08em] text-white/85 uppercase [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]"
            style={{ left: rect.x + 12, top: rect.y + 12 }}
          >
            {mode === "diff" ? "Residual · 8×" : "Original"}
          </span>
          {result && mode === "split" && (
            <span
              className="pointer-events-none absolute z-10 -translate-x-full text-[11px] font-medium tracking-[0.08em] text-white/85 uppercase [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]"
              style={{ left: rect.x + rect.w - 12, top: rect.y + 12 }}
            >
              Enhanced
            </span>
          )}
        </>
      )}

      {working && (
        <span className="num pointer-events-none absolute bottom-3 left-3 z-10 text-[11px] text-white/70">
          {progress ? `Tile ${progress.done + 1} of ${progress.total} · ${pct}%` : "Processing…"}
        </span>
      )}

      {result && mode === "split" && !working && (
        <>
          <div
            className="pointer-events-none absolute z-10"
            style={{ left: `${dividerX}px`, top: `${rect.y}px`, height: `${rect.h}px` }}
            aria-hidden="true"
            data-testid="divider-line"
          >
            <div className="h-full w-px -translate-x-1/2 bg-white/90" />
          </div>
          <div
            className="absolute z-10 flex w-8 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center"
            style={{ left: `${dividerX}px`, top: `${rect.y}px`, height: `${rect.h}px` }}
            onPointerDown={onGripDown}
            aria-hidden="true"
            data-testid="divider-grip"
          >
            <div className="flex h-6 w-6 items-center justify-center rounded-full bg-white text-[10px] font-semibold tracking-tighter text-ink shadow-sm ring-1 ring-black/10">
              ‹›
            </div>
          </div>
        </>
      )}
    </div>
  );
}
