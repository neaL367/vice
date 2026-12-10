"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Empty state: one surface for drop, browse, keyboard. Every entry point hands
// RAW files to the session, which owns filtering, decoding and the burst/batch
// policy. The dropzone only tracks presentation state (drag depth, reading).
// Page-wide paste is owned by Workspace (exactly one listener).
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
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Slim brand bar */}
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-[#2a2724] bg-[#0e0d0c]/90 px-4 backdrop-blur sm:px-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#f5f4f0] text-[14px] font-semibold text-[#0e0d0c]">
            V
          </div>
          <span className="text-[15px] font-semibold tracking-tight text-[#f5f4f0]">Vice</span>
          <span className="hidden rounded-full border border-[#2a2724] bg-[#171512] px-2 py-0.5 text-[11px] font-medium text-[#a8a29e] sm:block">
            On-device · No uploads
          </span>
        </div>
        <p className="hidden text-[12px] text-[#6f6c66] md:block">
          Deterministic enlargement, 2×–8×
        </p>
      </header>

      <div
        className="vx-rise flex flex-1 cursor-pointer flex-col items-center justify-center px-4 py-10 outline-none sm:px-6"
        data-enter="true"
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
        tabIndex={0}
        role="button"
        aria-label="Drop an image or choose a file"
        aria-busy={reading}
        onClick={() => {
          if (!reading) fileRef.current?.click();
        }}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !reading)
            fileRef.current?.click();
        }}
      >
        <div
          data-over={over}
          className="vx-drop w-full max-w-[560px] rounded-3xl bg-[#171512] px-6 py-10 text-center shadow-[0_24px_64px_-24px_rgba(0,0,0,0.8)] sm:px-10"
        >
          <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-white/[0.06] text-[#f5f4f0]">
            {reading ? (
              <span className="vx-spinner" aria-hidden="true" />
            ) : (
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 16V4" />
                <path d="m7 9 5-5 5 5" />
                <path d="M4 20h16" />
              </svg>
            )}
          </div>

          <h1 className="text-[26px] font-semibold tracking-tight text-[#f5f4f0] sm:text-[30px]">
            {reading ? "Reading…" : "Upscale your image"}
          </h1>
          <p
            className={`mt-2 text-[14px] leading-relaxed ${over ? "text-[#f5f4f0]" : "text-[#a8a29e]"}`}
          >
            {over
              ? "Let go to begin"
              : reading
                ? "Decoding pixels…"
                : "Drop an image anywhere, paste it, or choose a file"}
          </p>

          <div className="mt-6 flex flex-col items-center justify-center gap-2 sm:flex-row">
            <span className="inline-flex min-h-[40px] items-center rounded-full bg-[#f5f4f0] px-6 text-[14px] font-medium text-[#0e0d0c]">
              {reading ? "Working…" : "Choose image"}
            </span>
            <span className="text-[13px] text-[#6f6c66]">
              or drag & drop · Ctrl+V to paste
            </span>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-1.5">
            {["PNG", "JPEG", "WEBP", "AVIF", "BMP"].map((f) => (
              <span
                key={f}
                className="rounded-full bg-white/[0.05] px-2.5 py-1 font-mono text-[11px] text-[#a8a29e]"
              >
                {f}
              </span>
            ))}
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setBatchMode(!batchMode);
            }}
            aria-pressed={batchMode}
            aria-label={batchMode ? "Batch on" : "Batch off"}
            title="Batch: upscale each dropped file separately instead of fusing them as a burst"
            className={`mt-5 inline-flex min-h-[30px] items-center gap-2 rounded-full px-3 text-[12.5px] font-medium ${
              batchMode ? "bg-[#f5f4f0] text-[#0e0d0c]" : "text-[#a8a29e] hover:bg-white/[0.06]"
            }`}
          >
            Batch
          </button>

          {pickError && (
            <p role="alert" className="mt-4 text-[13px] font-medium text-[#ff9d94]">
              {pickError}
            </p>
          )}
        </div>

        {/* The whole flow in one glance */}
        <ol
          className="mt-6 flex flex-col items-center gap-1.5 text-[13px] text-[#a8a29e] sm:flex-row sm:gap-5"
          aria-label="How it works"
        >
          {[
            ["1", "Drop an image"],
            ["2", "Pick 2×–8×"],
            ["3", "Drag to compare"],
          ].map(([n, label], i) => (
            <li key={n} className="flex items-center gap-2">
              {i > 0 && (
                <span aria-hidden="true" className="mr-3 hidden text-[#3a3632] sm:block">
                  →
                </span>
              )}
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#f5f4f0] font-mono text-[11px] text-[#0e0d0c]">
                {n}
              </span>
              {label}
            </li>
          ))}
        </ol>
        <p className="mt-3 max-w-sm text-center text-[12px] leading-relaxed text-[#6f6c66]">
          Runs fully on your device — no uploads, no AI. Images over 2048px are
          fitted down first.
        </p>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          // Visually hidden but RENDERED: programmatic .click() on display:none
          // inputs is flaky (dialog sometimes never opens). sr-only keeps it
          // in layout so the browser honors the user gesture.
          className="sr-only"
          // Without this the input's click bubbles to the dropzone's onClick,
          // which calls input.click() again (picker recursion).
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            const fs = [...(e.target.files ?? [])];
            e.target.value = "";
            void handle(fs);
          }}
        />
      </div>
    </div>
  );
}
