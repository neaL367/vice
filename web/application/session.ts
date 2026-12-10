// Application session: the single source of truth for one workspace.
//
// Framework-agnostic on purpose. React only subscribes (use-workspace-session);
// this class owns the job lifecycle, processing options, batch runs, worker
// pool and typed notices. Processing policy is engine policy (plan/execute);
// decoding is a platform adapter. Nothing here touches DOM or JSX.
import type {
  ExportFormat,
  Job,
  Depth16Result,
  Scale,
  StudioImage,
} from "../domain/model";
import { ViceError, asViceError, isRunAbandoned, type ViceErrorCode } from "../domain/errors";
import { epsFromIso } from "../domain/policy";
import {
  executeUpscale,
  planUpscale,
  spawnViceWorker,
  type LaneContext,
} from "../engine";
import {
  BURST_MAX_FRAMES,
  WORKER_RECYCLE_BYTES,
  estimateBurstPeakBytes,
  estimatePeakBytes,
  ioForChannels,
  supportsEightX,
} from "../engine/memory";
import { decodeImageFile } from "../platform/decode";
import { toDisplayRgba } from "../lib/depth16";

export interface SessionOptions {
  scale: Scale;
  exportFormat: ExportFormat;
  /** Lossy export quality (0..1); PNG ignores it. */
  exportQuality: number;
  jpegBg: "white" | "black";
  batchMode: boolean;
  noiseOn: boolean;
  softness: number;
}

export interface BatchItem {
  name: string;
  output: StudioImage;
  depth16?: Depth16Result;
  scale: Scale;
}

export interface SessionNotice {
  code: ViceErrorCode;
  message: string;
}

export interface SessionState {
  job: Job;
  batch: { done: number; total: number; name: string } | null;
  batchResults: BatchItem[];
  options: SessionOptions;
  notice: SessionNotice | null;
  /** Increments on every accepted source; keys viewport remounts. */
  sourceId: number;
}

const DEFAULT_OPTIONS: SessionOptions = {
  scale: 2,
  exportFormat: "png",
  exportQuality: 0.9,
  jpegBg: "white",
  batchMode: false,
  noiseOn: false,
  softness: 0,
};

function poolSize(): number {
  if (typeof navigator === "undefined") return 1;
  const cores = navigator.hardwareConcurrency || 4;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  const memCap = memory <= 2 ? 2 : memory <= 4 ? 4 : 8;
  return Math.min(Math.max(1, cores), 8, Math.max(1, memCap));
}

interface Execution {
  output: StudioImage;
  depth16?: Depth16Result;
  residual: number;
  ms: number;
  noisyEps?: number;
  psfSigma?: number;
}

export class WorkspaceSession {
  private state: SessionState = {
    job: { kind: "idle" },
    batch: null,
    batchResults: [],
    options: { ...DEFAULT_OPTIONS },
    notice: null,
    sourceId: 0,
  };
  private readonly listeners = new Set<() => void>();
  private workers: Worker[] = [];
  private readonly rejectRef: { current: ((reason: Error) => void) | null } = { current: null };
  private runId = 0;
  private batchActive = false;
  private disposed = false;

  // -- subscription ---------------------------------------------------------
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): SessionState => this.state;

  private set(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private setJob(job: Job): void {
    this.set({ job });
  }

  private notice(code: ViceErrorCode, message: string): void {
    this.set({ notice: { code, message } });
  }

  /** Surface a failure owned by a UI-adjacent service (export encoding). */
  reportFailure = (code: ViceErrorCode, message: string) : void => {
    this.notice(code, message);
  }

  dismissNotice = (): void => {
    this.clearNotice();
  }

  private clearNotice(): void {
    if (this.state.notice) this.set({ notice: null });
  }

  // -- lifecycle ------------------------------------------------------------
  /** Warm the worker pool at mount: offline boots must find it compiled. */
  start = (): void => {
    // React StrictMode mounts effects twice in development; a disposed
    // session must be reusable after its cleanup ran.
    this.disposed = false;
    this.ensurePool();
  }

  dispose = (): void => {
    this.disposed = true;
    this.rejectRef.current?.(new ViceError("unmounted", "unmounted"));
    this.rejectRef.current = null;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.listeners.clear();
  }

  private ensurePool(): Worker[] {
    if (this.workers.length === 0) {
      const n = poolSize();
      for (let i = 0; i < n; i++) this.workers.push(spawnViceWorker());
    }
    return this.workers;
  }

  private spawnWorker = (): Worker => spawnViceWorker();

  // -- options --------------------------------------------------------------
  patchOptions = (patch: Partial<SessionOptions>) : void => {
    this.set({ options: { ...this.state.options, ...patch } });
  }

  setScale = (scale: Scale) : void => {
    this.patchOptions({ scale });
  }

  setExportFormat = (exportFormat: ExportFormat) : void => {
    this.patchOptions({ exportFormat });
  }

  setExportQuality = (exportQuality: number) : void => {
    this.patchOptions({ exportQuality: Math.max(0, Math.min(1, exportQuality)) });
  }

  setJpegBg = (jpegBg: "white" | "black") : void => {
    this.patchOptions({ jpegBg });
  }

  setBatchMode = (batchMode: boolean) : void => {
    this.patchOptions({ batchMode });
  }

  setNoiseOn = (noiseOn: boolean) : void => {
    this.patchOptions({ noiseOn });
  }

  setSoftness = (softness: number) : void => {
    this.patchOptions({ softness });
  }

  // -- opening sources ------------------------------------------------------
  /** Every entry point (drop, picker, paste) funnels here with raw files. */
  openFiles = async (files: File[]) : Promise<void> => {
    const images = files.filter((f) => f.type.startsWith("image/")).slice(0, BURST_MAX_FRAMES);
    if (images.length === 0) {
      this.notice("decode", "That file isn't an image. Try another image.");
      return;
    }
    if (images.length === 1) {
      await this.openSingle(images[0]);
      return;
    }
    if (this.state.options.batchMode) {
      await this.runBatch(images);
      return;
    }
    try {
      const decoded = await Promise.all(images.map(decodeImageFile));
      this.openBurst(decoded);
    } catch (e) {
      const err = asViceError(e, "decode", "We couldn't read these images. Try other images.");
      this.notice(err.code, err.message);
    }
  }

  openSingle = async (file: File) : Promise<void> => {
    try {
      const { image, name } = await decodeImageFile(file);
      this.accept(image, name);
    } catch (e) {
      const err = asViceError(e, "decode", "We couldn't read this image. Try another image.");
      this.notice(err.code, err.message);
    }
  }

  /** Accept a decoded source (single image). Resets per-source modes. */
  accept = (image: StudioImage, name: string) : void => {
    // A scale chosen for the previous image may be illegal here: the 8x
    // availability is depth-aware. Never carry an invalid selection forward.
    const depth16 = image.metadata?.depth16;
    const io = depth16 ? ioForChannels(depth16.ch) : undefined;
    const scale = this.state.options.scale;
    const nextScale: Scale =
      scale === 8 && !supportsEightX(image.w, image.h, io) ? 2 : scale;

    this.abandonIfWorking();
    this.set({
      job: { kind: "ready", input: image, name, frames: null },
      options: { ...this.state.options, scale: nextScale, noiseOn: false, softness: 0 },
      batchResults: [],
      notice: null,
      sourceId: this.state.sourceId + 1,
    });
    this.set({ batch: null });
  }

  private openBurst(decoded: { image: StudioImage; name: string }[]): void {
    const first = decoded[0];
    for (const { image } of decoded) {
      if (image.w !== first.image.w || image.h !== first.image.h)
        throw new ViceError("capability", "Burst frames must share dimensions.");
      if (image.metadata?.depth16)
        throw new ViceError("capability", "16-bit sources can't join a burst yet.");
    }
    this.abandonIfWorking();
    // Burst fusion runs 2x or 4x only; an armed 3x/8x falls back to 2x on entry.
    const armed = this.state.options.scale;
    const burstScale: Scale = armed === 3 || armed === 8 ? 2 : armed;
    this.set({
      job: {
        kind: "ready",
        input: first.image,
        name: first.name,
        frames: decoded.map((x) => x.image),
      },
      options: { ...this.state.options, scale: burstScale, noiseOn: false, softness: 0 },
      batchResults: [],
      notice: null,
      sourceId: this.state.sourceId + 1,
    });
    this.set({ batch: null });
  }

  // -- processing -----------------------------------------------------------
  private optionsFor(input: StudioImage): { eps: number; softness: number } {
    const { noiseOn, softness } = this.state.options;
    const iso = input.metadata?.iso;
    return {
      eps: noiseOn && iso ? epsFromIso(iso) : 0,
      softness,
    };
  }

  private async executeOne(
    input: StudioImage,
    frames: StudioImage[] | null,
    scale: Scale,
    opts: { eps: number; softness: number },
    id: number,
  ): Promise<Execution> {
    const depth16 = input.metadata?.depth16;
    const request = { input, depth16, frames, scale, noisyEps: opts.eps, psfSigma: opts.softness };
    const plan = planUpscale(request);
    const ctx: LaneContext = {
      workersRef: { current: this.workers },
      rejectRef: this.rejectRef,
      setProgress: (done, total) => {
        const job = this.state.job;
        if (job.kind === "working" && this.runId === id)
          this.set({ job: { ...job, progress: { done, total } } });
      },
      spawnWorker: this.spawnWorker,
    };

    this.ensurePool();
    const done = await executeUpscale(ctx, request, plan, id);

    if (plan.route === "whole") {
      const peak = frames
        ? estimateBurstPeakBytes(input.w, input.h, scale, frames.length)
        : estimatePeakBytes(input.w, input.h, scale, plan.io);
      if (peak > WORKER_RECYCLE_BYTES) {
        const w0 = this.workers[0];
        if (w0) {
          w0.terminate();
          this.workers[0] = this.spawnWorker();
        }
      }
    }

    if (done.type === "done16") {
      const ch = depth16?.ch ?? 4;
      return {
        output: { data: toDisplayRgba({ samples: done.data, w: done.w, h: done.h, ch }), w: done.w, h: done.h },
        depth16: { samples: done.data, w: done.w, h: done.h, ch },
        residual: done.residual,
        ms: done.ms,
        noisyEps: plan.noisyEps || undefined,
        psfSigma: plan.psfSigma || undefined,
      };
    }
    return {
      output: { data: done.data, w: done.w, h: done.h },
      residual: done.residual,
      ms: done.ms,
      noisyEps: plan.noisyEps || undefined,
      psfSigma: plan.psfSigma || undefined,
    };
  }

  upscale = async () : Promise<void> => {
    const cur = this.state.job;
    if (cur.kind === "working" || this.batchActive || this.disposed) return;
    if (cur.kind !== "ready" && cur.kind !== "done" && cur.kind !== "error") return;
    const input = cur.input;
    if (!input) return;
    const { name, frames } = cur;
    const scale = this.state.options.scale;
    this.setJob({ kind: "working", input, name, frames, scale, startedAt: Date.now(), progress: null });
    const id = ++this.runId;
    try {
      const r = await this.executeOne(input, frames, scale, this.optionsFor(input), id);
      if (this.runId !== id || this.disposed) return;
      this.setJob({ kind: "done", input, name, frames, scale, ...r });
    } catch (e) {
      if (isRunAbandoned(e) || this.runId !== id || this.disposed) return;
      const err = asViceError(e, "engine", "We couldn't process this image.");
      this.setJob({ kind: "error", input, name, frames, message: err.message });
    }
  }

  private async runBatch(files: File[]): Promise<void> {
    if (this.batchActive || this.disposed) return;
    this.batchActive = true;
    try {
      const decoded = await Promise.all(files.map(decodeImageFile));
      const scale = this.state.options.scale;
      const out: BatchItem[] = [];
      for (let i = 0; i < decoded.length; i++) {
        this.set({ batch: { done: i, total: decoded.length, name: decoded[i].name } });
        const id = ++this.runId;
        const r = await this.executeOne(decoded[i].image, null, scale, this.optionsFor(decoded[i].image), id);
        out.push({ name: decoded[i].name, output: r.output, depth16: r.depth16, scale });
      }
      this.set({ batchResults: out, notice: null });
    } catch (e) {
      const err = asViceError(e, "decode", "We couldn't read these images. Try other images.");
      this.notice(err.code, err.message);
    } finally {
      this.batchActive = false;
      this.set({ batch: null });
    }
  }

  reset = () : void => {
    this.abandonIfWorking();
    this.setJob({ kind: "idle" });
    this.set({ batchResults: [], notice: null, batch: null });
  }

  cancel = () : void => {
    const cur = this.state.job;
    if (cur.kind !== "working") return;
    this.rejectRef.current?.(new ViceError("cancelled", "cancelled"));
    this.rejectRef.current = null;
    this.runId++;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.setJob({ kind: "ready", input: cur.input, name: cur.name, frames: cur.frames ?? null });
  }

  private abandonIfWorking(): void {
    const cur = this.state.job;
    if (cur.kind !== "working") return;
    this.rejectRef.current?.(new ViceError("cancelled", "cancelled"));
    this.rejectRef.current = null;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.runId++;
  }
}
