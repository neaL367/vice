"use client";

import type { DownloadRequest } from "../../application/selectors";
import { DownloadIcon } from "./ui";

export function CompareHUD({
  hasResult,
  mode,
  top,
  onFit,
  onHundred,
  onZoomIn,
  onZoomOut,
  onCenter,
  onToggleDiff,
}: {
  hasResult: boolean;
  mode: "split" | "diff";
  top?: number;
  onFit: () => void;
  onHundred: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onCenter: () => void;
  onToggleDiff: () => void;
}) {
  const item =
    "inline-flex h-7 items-center justify-center rounded px-2 text-[12px] font-medium text-zinc-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
  return (
    <div
      className={`pointer-events-auto absolute left-1/2 z-20 flex h-9 -translate-x-1/2 items-center gap-0.5 rounded-md border border-stage-line bg-[#17171a]/95 px-1 ${
        top === undefined ? "bottom-3" : ""
      }`}
      style={top === undefined ? undefined : { top }}
    >
      <div className="flex items-center gap-0.5" role="group" aria-label="Zoom">
        <button className={item} onClick={onFit} aria-label="Fit to view" title="Fit to view">
          Fit
        </button>
        <button className={item} onClick={onHundred} aria-label="100 percent" title="Actual pixels (100%)">
          1:1
        </button>
        <span className="mx-0.5 h-4 w-px bg-stage-line" aria-hidden="true" />
        <button className={item} onClick={onZoomOut} aria-label="Zoom out" title="Zoom out">
          −
        </button>
        <button className={item} onClick={onZoomIn} aria-label="Zoom in" title="Zoom in">
          +
        </button>
        {hasResult && (
          <button className={item} onClick={onCenter} aria-label="Center comparison divider" title="Center comparison divider">
            Center
          </button>
        )}
      </div>
      {hasResult && (
        <>
          <span className="mx-0.5 h-4 w-px bg-stage-line" aria-hidden="true" />
          <button
            className={`${item} ${mode === "diff" ? "bg-white/10 text-white" : ""}`}
            onClick={onToggleDiff}
            aria-pressed={mode === "diff"}
            aria-label="Toggle difference heatmap"
            title="Toggle amplified residual heat map"
          >
            {mode === "diff" ? "Split" : "Diff"}
          </button>
        </>
      )}
    </div>
  );
}

export function ResultStrip({
  items,
  onDownload,
}: {
  items: DownloadRequest[];
  onDownload: (r: DownloadRequest) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div
      role="list"
      aria-label="Batch results"
      className="flex h-16 shrink-0 items-center gap-1 overflow-x-auto border-t border-line bg-surface px-3"
    >
      {items.map((r, i) => (
        <div
          role="listitem"
          key={`${r.name}-${i}`}
          className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-surface-2"
        >
          <span className="num inline-flex h-6 min-w-7 items-center justify-center rounded border border-line bg-bg px-1 text-[10px] font-medium text-muted">
            {r.scale}×
          </span>
          <span className="max-w-[160px] truncate text-[12px] text-ink" title={r.name}>
            {r.name}
          </span>
          <button
            onClick={() => onDownload(r)}
            aria-label={`Download ${r.name}`}
            title={`Download ${r.name}`}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          >
            <DownloadIcon />
          </button>
        </div>
      ))}
    </div>
  );
}
