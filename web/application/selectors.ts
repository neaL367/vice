// Derived view models for the workspace.
//
// Pure functions over the session state: components render these values and
// must not re-derive processing rules (8x availability, output dimensions,
// noise/PSF eligibility). Nothing here touches React or the DOM.
import type { Job, Scale, StudioImage, ExportFormat, PreciseResult } from "../domain/model";
import type { SessionOptions } from "./session";
import { ioForChannels, supportsEightX } from "../engine/memory";
import { verifyBlockSums, verifyBlockSums16 } from "../lib/verify";

/** Everything the dock renders. */
export interface DockModel {
  scale: Scale;
  exportFormat: ExportFormat;
  jpegBg: "white" | "black";
  precise: boolean;
  noiseIso: number | null;
  noiseOn: boolean;
  noisy: boolean;
  psfSigma?: number;
  softness: number;
  canSoftness: boolean;
  batchMode: boolean;
  inDims: string;
  outDims: string;
  canUse8: boolean;
  isBurst: boolean;
  canRun: boolean;
  working: boolean;
  canDownload: boolean;
}

export type WorkingJob = Exclude<Job, { kind: "idle" }>;

export function buildDockModel(job: WorkingJob, input: StudioImage, options: SessionOptions): DockModel {
  const framesN = job.frames?.length ?? 1;
  const preciseSrc = input.metadata?.precise;
  const scale = options.scale;
  const done = job.kind === "done";
  return {
    scale,
    exportFormat: options.exportFormat,
    jpegBg: options.jpegBg,
    precise: done && Boolean(job.precise),
    noiseIso: framesN > 1 || preciseSrc ? null : input.metadata?.iso ?? null,
    noiseOn: options.noiseOn,
    noisy: done && Boolean(job.noisyEps),
    psfSigma: done ? job.psfSigma : undefined,
    softness: options.softness,
    canSoftness: framesN === 1 && !preciseSrc && scale !== 8,
    batchMode: options.batchMode,
    inDims: `${input.w}×${input.h}`,
    outDims:
      done && job.scale === scale
        ? `${job.output.w}×${job.output.h}`
        : `${input.w * scale}×${input.h * scale}`,
    canUse8: supportsEightX(input.w, input.h, preciseSrc ? ioForChannels(preciseSrc.ch) : undefined),
    isBurst: framesN > 1,
    canRun: job.kind === "ready" || done || job.kind === "error",
    working: job.kind === "working",
    canDownload: done,
  };
}

/**
 * The range guarantee, measured on the shown result, formatted for display.
 * Noise/PSF results deliberately waive exact sums; the readout then reports the
 * measured deviation instead of an "exact" claim that would be false.
 */
export function verifyResult(job: WorkingJob, input: StudioImage): string {
  if (job.kind !== "done") return "";
  const preciseSrc = input.metadata?.precise;
  if (job.precise && preciseSrc) {
    const r = verifyBlockSums16(
      { data: job.precise.samples, w: job.precise.w, h: job.precise.h },
      { data: preciseSrc.samples, w: preciseSrc.w, h: preciseSrc.h, ch: preciseSrc.ch },
      job.scale,
    );
    return r.exact
      ? `exact · ${r.blocks.toLocaleString()} blocks`
      : `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(1)}`;
  }
  const r = verifyBlockSums(job.output, input, job.scale, 4);
  return job.noisyEps || job.psfSigma
    ? `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(2)}`
    : r.exact
      ? `exact · ${r.blocks.toLocaleString()} blocks`
      : `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(2)}`;
}

/** Batch results keep their own scale and precise samples. */
export interface DownloadRequest {
  name: string;
  output: StudioImage;
  precise?: PreciseResult;
  scale: number;
}
