"use client";

import type { ExportFormat, Scale } from "../../domain/model";
import { epsFromIso } from "../../domain/policy";

// One bottom dock: scale · dims · upscale · download · new image.
// Dark card, hairline border, single primary action.
export function Controls({
  scale,
  setScale,
  exportFormat,
  setExportFormat,
  jpegBg,
  setJpegBg,
  precise,
  noiseIso,
  noiseOn,
  setNoiseOn,
  noisy,
  psf,
  softness,
  setSoftness,
  canSoftness,
  batchMode,
  setBatchMode,
  inDims,
  outDims,
  canUse8,
  isBurst,
  canRun,
  working,
  canDownload,
  onUpscale,
  onCancel,
  onDownload,
  onVerify,
  verifyText,
  onPickFiles,
}: {
  scale: Scale;
  setScale: (s: Scale) => void;
  exportFormat: ExportFormat;
  setExportFormat: (f: ExportFormat) => void;
  jpegBg: "white" | "black";
  setJpegBg: (bg: "white" | "black") => void;
  /** True when the result carries 16-bit samples for export. */
  precise?: boolean;
  /** EXIF ISO of the current source, null when absent. */
  noiseIso: number | null;
  noiseOn: boolean;
  setNoiseOn: (on: boolean) => void;
  /** True when the shown result came from the noise-tolerant path. */
  noisy?: boolean;
  /** Declared lens softness when the PSF path was used (sums waived). */
  psf?: number;
  softness: number;
  setSoftness: (v: number) => void;
  canSoftness: boolean;
  inDims: string;
  outDims: string;
  canUse8: boolean;
  /** Effective long-side cap for 8× at this sample depth (UI copy). */
  isBurst: boolean;
  canRun: boolean;
  working: boolean;
  canDownload: boolean;
  onUpscale: () => void;
  onCancel?: () => void;
  onDownload: () => void;
  onVerify?: () => void;
  verifyText?: string | null;
  onPickFiles: (fs: File[]) => void;
  batchMode: boolean;
  setBatchMode: (on: boolean) => void;
}) {
  return (
    <div className="flex w-full max-w-[720px] flex-col gap-2 rounded-2xl border border-[#2a2724] bg-[#171512] px-3 py-2.5 shadow-[0_24px_64px_-24px_rgba(0,0,0,0.8)] sm:px-4">
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2">
        <div
          className="flex gap-0.5 rounded-full bg-black/40 p-1 ring-1 ring-white/[0.06] ring-inset"
          role="group"
          aria-label="Scale"
        >
          {([2, 3, 4, 8] as const).map((s) => {
            // Burst fusion runs 2× or 4× only (core burst entry); 3× would
            // reach the engine and come back as a failed job.
            const disabled =
              (s === 8 && !canUse8) || (isBurst && (s === 8 || s === 3));
            const active = scale === s;
            return (
              <button
                key={s}
                onClick={() => setScale(s)}
                disabled={disabled}
                title={
                  disabled
                    ? isBurst && s !== 8
                      ? "Burst fusion is 2× or 4× only"
                      : isBurst
                        ? "Burst fusion stops at 4×"
                        : "8× needs more working memory than this device allows — pick 4× or a smaller image"
                    : undefined
                }
                aria-pressed={scale === s}
                className={`vx-pop min-h-[32px] min-w-[46px] rounded-full px-3 text-[13.5px] disabled:opacity-30 ${
                  active
                    ? "bg-[#f5f4f0] font-medium text-[#0e0d0c] shadow-sm"
                    : "text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
                }`}
              >
                {s}×
              </button>
            );
          })}
        </div>

        {noiseIso !== null && (
          <button
            onClick={() => setNoiseOn(!noiseOn)}
            aria-pressed={noiseOn}
            title={`EXIF ISO ${noiseIso}: arm the noise-tolerant path (eps ${epsFromIso(noiseIso).toFixed(2)}). Block sums are waived, so the result does not downscale back to the input.`}
            className={`vx-pop min-h-[32px] rounded-full px-3 text-[12.5px] font-medium ${
              noiseOn
                ? "bg-[#2a1512] text-[#ff9d94] ring-1 ring-[#5a2b27] ring-inset"
                : "text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
            }`}
          >
            Noise · ISO {noiseIso}
          </button>
        )}

        {canSoftness && (
          <button
            onClick={() => setSoftness(softness > 0 ? 0 : 0.45)}
            aria-pressed={softness > 0}
            disabled={noiseOn}
            title="Opt-in blur correction: declare the input's lens softness (σ 0.45 LR px). It costs ~7× more time and waives exact block sums."
            className={`vx-pop min-h-[32px] rounded-full px-3 text-[12.5px] font-medium disabled:opacity-30 ${
              softness > 0
                ? "bg-[#2a1512] text-[#ff9d94] ring-1 ring-[#5a2b27] ring-inset"
                : "text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
            }`}
          >
            Softness · σ {softness > 0 ? softness.toFixed(2) : "off"}
          </button>
        )}

        <p className="flex flex-wrap items-center justify-center gap-1.5 font-mono text-[12px] text-[#a8a29e] tabular-nums">
          <span>{inDims}</span>
          <span aria-hidden="true" className="text-[#3a3632]">→</span>
          <span className="font-medium text-[#f5f4f0]">{outDims}</span>
          {verifyText && (
            <span
              className="rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] tracking-wide text-[#a8a29e]"
              title="Result of the last block-sum verification"
            >
              {verifyText}
            </span>
          )}
          {noisy && (
            <span
              className="rounded-full bg-[#2a1512] px-1.5 py-0.5 text-[10.5px] font-medium tracking-wide text-[#ff9d94]"
              title="Reconstructed with the noise-tolerant path: block sums are not exact, so this result does not downscale back to the input."
            >
              noise · sums waived
            </span>
          )}
          {psf !== undefined && (
            <span
              className="rounded-full bg-[#2a1512] px-1.5 py-0.5 text-[10.5px] font-medium tracking-wide text-[#ff9d94]"
              title={`PSF-aware reconstruction at declared softness σ ${psf.toFixed(2)} LR px: block sums are deliberately waived.`}
            >
              softness σ {psf.toFixed(2)} · sums waived
            </span>
          )}
          {precise && (
            <span
              className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium tracking-wide text-[#a8a29e]"
              title="16-bit source: PNG download keeps full sample depth"
            >
              16-bit
            </span>
          )}
        </p>

        <div className="mx-1 hidden h-6 w-px bg-[#2a2724] sm:block" aria-hidden="true" />

        <div className="flex items-center gap-1.5">
          {onVerify && (
            <button
              onClick={onVerify}
              aria-label="Verify block sums"
              title="Check every output block against its source sample: the range guarantee, measured on this result."
              className="vx-pop inline-flex min-h-[36px] items-center rounded-full border border-[#2a2724] bg-[#221f1c] px-3.5 text-[12.5px] font-medium text-[#a8a29e] hover:text-[#f5f4f0] active:scale-[0.98]"
            >
              Verify
            </button>
          )}
          {working ? (
            <div className="flex items-center gap-1.5">
              <span className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-[#2a2724] bg-[#221f1c] px-4 text-[13px] font-medium text-[#f5f4f0]">
                <span className="vx-spinner !h-3.5 !w-3.5 !border-2 !border-white/20 !border-t-white" aria-hidden="true" />
                Processing…
              </span>
              {onCancel && (
                <button
                  onClick={onCancel}
                  aria-label="Cancel processing"
                  title="Cancel processing"
                  className="vx-pop inline-flex min-h-[36px] items-center gap-1 rounded-full border border-[#5a2b27] bg-[#2a1512] px-3.5 text-[12.5px] font-medium text-[#ff9d94] hover:bg-[#3d1e1a] active:scale-[0.98]"
                >
                  Cancel
                </button>
              )}
            </div>
          ) : (
            <button
              onClick={onUpscale}
              disabled={!canRun}
              className="vx-pop inline-flex min-h-[36px] items-center gap-2 rounded-full bg-[#f5f4f0] px-5 text-[13.5px] font-medium text-[#0e0d0c] hover:bg-white active:scale-[0.98] disabled:opacity-40"
            >
              Upscale
            </button>
          )}
          {canDownload && (
            <div className="flex items-center gap-1 rounded-full border border-[#2a2724] bg-black/40 p-1">
              {(["png", "webp", "avif", "jpeg"] as const).map((fmt) => (
                <button
                  key={fmt}
                  onClick={() => setExportFormat(fmt)}
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium uppercase transition-colors ${
                    exportFormat === fmt
                      ? "bg-[#2a2724] text-[#f5f4f0]"
                      : "text-[#a8a29e] hover:text-[#f5f4f0]"
                  }`}
                >
                  {fmt === "jpeg" ? "jpg" : fmt}
                </button>
              ))}
              {exportFormat === "jpeg" && (
                <div className="flex items-center gap-0.5" role="group" aria-label="JPEG background">
                  {(["white", "black"] as const).map((bg) => (
                    <button
                      key={bg}
                      onClick={() => setJpegBg(bg)}
                      aria-pressed={jpegBg === bg}
                      aria-label={`${bg} background`}
                      title={`Flatten transparency onto ${bg}`}
                      className={`h-4 w-4 rounded-full border ${
                        bg === "white" ? "bg-white border-[#6f6c66]" : "bg-black border-[#6f6c66]"
                      } ${jpegBg === bg ? "ring-1 ring-[#f5f4f0]" : ""}`}
                    />
                  ))}
                </div>
              )}
              <button
                onClick={onDownload}
                aria-label={`Download ${exportFormat.toUpperCase()}`}
                title={`Download ${exportFormat.toUpperCase()}`}
                className="vx-pop flex h-6 w-6 items-center justify-center rounded-full bg-[#f5f4f0] text-[12px] font-bold text-[#0e0d0c] hover:bg-white active:scale-95"
              >
                ↓
              </button>
            </div>
          )}
          <button
            onClick={() => setBatchMode(!batchMode)}
            aria-pressed={batchMode}
            title="Batch: process multiple files one at a time instead of fusing them as a burst"
            className={`vx-pop min-h-[32px] rounded-full px-3 text-[12.5px] font-medium ${
              batchMode
                ? "bg-[#f5f4f0] text-[#0e0d0c]"
                : "text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
            }`}
          >
            Batch
          </button>
          <label className="vx-pop cursor-pointer rounded-full px-3 py-2 text-[13px] font-medium text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]">
            New
            <input
              type="file"
              accept="image/*"
              multiple
              className="sr-only"
              onChange={(e) => {
                onPickFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </div>
  {isBurst ? (
    <p className="text-center text-[11.5px] text-[#6f6c66]">
      Burst fusion is 2× or 4× only
    </p>
  ) : (
    canUse8 || (
      <p className="text-center text-[11.5px] text-[#6f6c66]">
        8× needs more working memory than this device allows — pick 4× or a smaller image
      </p>
    )
  )}
    </div>
  );
}
