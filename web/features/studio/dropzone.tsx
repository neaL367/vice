"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Empty state: one drop target, one file picker, one import-mode control.
// Every entry point hands RAW files to the session, which owns filtering,
// decoding and the burst/batch policy. The dropzone owns presentation only.
export function Dropzone({
  onFiles,
  pickError,
  batchMode,
  setBatchMode,
}: {
  onFiles: (files: File[]) => void | Promise<void>;
  pickError: string | null;
  batchMode: boolean;
  setBatchMode: (on: boolean) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const depth = useRef(0);
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);

  const onFilesRef = useRef(onFiles);
  const readingRef = useRef(reading);
  useEffect(() => {
    onFilesRef.current = onFiles;
    readingRef.current = reading;
  }, [onFiles, reading]);

  const handle = useCallback(async (files: File[]) => {
    if (readingRef.current) return;
    setReading(true);
    try {
      await onFilesRef.current(files);
    } finally {
      setReading(false);
    }
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
        <span className="text-[13px] font-semibold tracking-tight text-ink">Vice</span>
        <span className="text-[12px] text-muted">On-device · no uploads</span>
      </header>

      <div
        className="flex flex-1 flex-col items-center justify-center px-4 py-8"
        onDragEnter={(e) => {
          e.preventDefault();
          depth.current++;
          setOver(true);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={() => {
          depth.current = Math.max(0, depth.current - 1);
          if (depth.current === 0) setOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          depth.current = 0;
          setOver(false);
          void handle([...(e.dataTransfer.files ?? [])]);
        }}
      >
        <button
          type="button"
          aria-label="Drop an image or choose a file"
          aria-busy={reading}
          disabled={reading}
          onClick={() => fileRef.current?.click()}
          className={`flex min-h-[240px] w-full max-w-[640px] cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-6 py-10 text-center transition-colors focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg ${
            over
              ? "border-accent bg-blue-50/50"
              : "border-zinc-400 bg-surface hover:border-zinc-500 hover:bg-surface-2/40"
          }`}
        >
          <p className="text-[16px] font-semibold tracking-tight text-ink">
            {reading ? "Reading…" : over ? "Drop to begin" : "Upscale your image"}
          </p>
          <p className="mt-1.5 text-[13px] text-muted">
            {reading
              ? "Decoding pixels…"
              : "Drop an image anywhere, paste with Ctrl+V, or choose a file."}
          </p>
          <span className="mt-5 inline-flex h-8 items-center rounded-md bg-ink px-3 text-[13px] font-medium text-white">
            {reading ? "Working…" : "Choose image"}
          </span>
          <p className="mt-4 text-[11px] tracking-[0.04em] text-faint">PNG · JPEG · WEBP · AVIF</p>
        </button>

        <div className="mt-5 flex w-full max-w-[640px] items-start justify-between gap-4">
          <div>
            <p className="text-[12px] font-medium text-ink">Batch files</p>
            <p id="batch-mode-description" className="mt-0.5 max-w-sm text-[11px] leading-4 text-faint">
              Process multiple files separately instead of fusing them as a burst.
            </p>
          </div>
          <button
            type="button"
            aria-label={batchMode ? "Batch on" : "Batch off"}
            aria-describedby="batch-mode-description"
            aria-pressed={batchMode}
            title="Batch: process multiple files one at a time instead of fusing them as a burst"
            onClick={() => setBatchMode(!batchMode)}
            className={`relative mt-0.5 inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg ${
              batchMode ? "bg-ink" : "bg-line-strong"
            }`}
          >
            <span
              className={`absolute h-3 w-3 rounded-full bg-white transition-transform ${
                batchMode ? "translate-x-3.5" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        {pickError && (
          <p role="alert" className="mt-4 text-[12px] font-medium text-danger">
            {pickError}
          </p>
        )}

        <p className="mt-8 text-[11px] text-faint">2×–8× · exact block sums · files never leave this device</p>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          className="sr-only"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            void handle(files);
          }}
        />
      </div>
    </div>
  );
}
