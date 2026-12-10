"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import type { Job, PreciseResult, Scale, StudioImage } from "../../domain/model";
import {
  runSingle,
  runTiled16,
  runTiled8,
  type LaneContext,
  type WorkerDone,
  type WorkerDone16,
} from "./lanes";
import { needsTiling, estimatePeakBytes, estimateBurstPeakBytes, WORKER_RECYCLE_BYTES, ioForChannels } from "../../engine/memory";
import {
  lookupPreciseSource,
  readPrecisePng,
  registerPreciseSource,
  toDisplayRgba,
} from "../../lib/precise";
import { readIsoFromFile, registerIso } from "../../lib/exif";
import { spawnViceWorker } from "../../lib/worker-factory";

const deviceMemoryGB = (nav: Navigator | undefined): number =>
  nav ? ((nav as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) : 8;

const POOL_SIZE = (() => {
  if (typeof navigator === "undefined") return 4;
  const cores = navigator.hardwareConcurrency || 4;
  const mem = deviceMemoryGB(navigator);
  // Memory-bound cap: 2GB devices tolerate 2 workers, 4GB → 4, more → 8.
  const memCap = mem <= 2 ? 2 : mem <= 4 ? 4 : 8;
  return Math.min(Math.max(1, cores), 8, Math.max(1, memCap));
})();

function spawnOneWorker(): Worker {
  // Explicit module worker: the worker imports the engine layer, which uses
  // dynamic import() to load the Emscripten glue at runtime. The factory also
  // owns the cross-thread ABI-mismatch reload handshake.
  return spawnViceWorker();
}

function createWorkerPool(): Worker[] {
  const pool: Worker[] = [];
  for (let i = 0; i < POOL_SIZE; i++) pool.push(spawnOneWorker());
  return pool;
}

export function useStudioJob() {
  const [job, setJob] = useState<Job>({ kind: "idle" });
  const [batch, setBatch] = useState<{ done: number; total: number; name: string } | null>(null);
  const batchRef = useRef(false);
  const workersRef = useRef<Worker[]>([]);
  const idRef = useRef(0);
  const mountedRef = useRef(true);
  // Reject register for the in-flight upscale promise: cancel() settles it
  // BEFORE terminating the pool, so the big output/tile closures actually
  // unwind instead of parking worker memory forever.
  const rejectRef = useRef<((reason: Error) => void) | null>(null);
  const [, startTransition] = useTransition();
  // Readable current job inside callbacks without stale closures. Declared
  // before every callback that reads it; assigned in an effect (never during
  // render) so upscale always sees the latest job.
  const curRef = useRef(job);
  useEffect(() => {
    curRef.current = job;
  }, [job]);

  function ensurePool(): Worker[] {
    if (workersRef.current.length === 0) workersRef.current = createWorkerPool();
    return workersRef.current;
  }

  // Invalidate the in-flight run (if any) before a transition that abandons it.
  // Without this, a `done` transition queued before the reset/new image commits
  // afterwards and resurrects the old workspace; the id check in upscale() then
  // drops that stale result.
  function abandonIfWorking() {
    if (curRef.current.kind !== "working") return;
    rejectRef.current?.(new Error("cancelled"));
    rejectRef.current = null;
    for (const w of workersRef.current) w.terminate();
    workersRef.current = [];
    idRef.current++;
  }

  useEffect(() => {
    mountedRef.current = true;
    // Warm the pool at mount, not at first job: offline usage must find the
    // pool already compiled, and spawn-on-load also pays script-compile cost
    // off the critical upscale path. Worker-internal importScripts chunks are
    // precached at SW install (see scripts/generate-sw-precache.mjs), so this
    // spawn cannot miss its module graph.
    ensurePool();
    return () => {
      mountedRef.current = false;
      rejectRef.current?.(new Error("unmounted"));
      rejectRef.current = null;
      for (const w of workersRef.current) w.terminate();
      workersRef.current = [];
    };
  }, []);

  function openImage(input: StudioImage, name: string) {
    abandonIfWorking();
    startTransition(() => {
      setJob({ kind: "ready", input, name, frames: null });
    });
  }

  function openBurst(images: { image: StudioImage; name: string }[]) {
    // Validate BEFORE abandoning the live run: abandonIfWorking() rejects the
    // pending promise with "cancelled" (which upscale swallows) and never calls
    // setJob, so a throw after it used to leave the UI stuck on "Working".
    if (images.length === 0) throw new Error("No images to fuse.");
    const first = images[0];
    for (const { image } of images)
      if (image.w !== first.image.w || image.h !== first.image.h)
        throw new Error("Burst frames must share dimensions.");
    for (const { image } of images)
      if (lookupPreciseSource(image.data))
        throw new Error("16-bit sources can't join a burst yet.");
    abandonIfWorking();
    startTransition(() => {
      setJob({
        kind: "ready",
        input: first.image,
        name: first.name,
        frames: images.map((x) => x.image),
      });
    });
  }

  function reset() {
    abandonIfWorking();
    setJob({ kind: "idle" });
  }

  type Execution = {
    output: StudioImage;
    precise?: PreciseResult;
    residual: number;
    ms: number;
    noisyEps?: number;
    psfSigma?: number;
  };

  /** Compute one job without touching job state; shared by single and batch. */
  async function execute(
    input: StudioImage,
    name: string,
    frames: StudioImage[] | null,
    scale: Scale,
    opts: { eps?: number; softness?: number } | undefined,
    id: number,
  ): Promise<Execution> {
    // A 16-bit source rides the same job lifecycle; only the worker call and
    // the export change. Its samples are found by the preview's buffer identity.
    const precise = lookupPreciseSource(input.data);
    // The 16-bit lane moves ch*2+4 bytes per pixel (samples in/out plus the
    // RGBA preview); dispatch, lane count and worker recycling must use that
    // shape, not the RGBA8 default, or the model both refuses jobs it could
    // run and over-admits lanes for the ones it does.
    const preciseIo = precise ? ioForChannels(precise.ch) : undefined;
    // Opt-in noise tolerance: 8-bit, whole-image, no burst, no 16-bit source.
    const noisyEps = !precise && !frames && opts?.eps && opts.eps > 0 ? opts.eps : 0;
    // PSF mode is opt-in, mutually exclusive with noise, and only for 8-bit
    // whole-image runs at 2/3/4x (7x cost, exact sums waived).
    const psfSigma =
      !precise && !frames && !noisyEps && scale !== 8 && opts?.softness && opts.softness > 0
        ? opts.softness
        : 0;
    const ctx: LaneContext = {
      workersRef,
      rejectRef,
      setProgress: (done: number, total: number) =>
        setJob((j) =>
          j.kind === "working" && idRef.current === id ? { ...j, progress: { done, total } } : j,
        ),
      spawnWorker: spawnOneWorker,
    };

    try {
      // Inside the try: a worker spawn failure must become a job error, not an
      // unhandled rejection that leaves the UI on "Working" forever.
      ensurePool();
      let done: WorkerDone | WorkerDone16;

      if (precise && scale !== 8 && needsTiling(input.w, input.h, scale, preciseIo)) {
        done = await runTiled16(ctx, precise, input, scale, id, preciseIo);
      } else if (!frames && !precise && !(scale === 8 && noisyEps) &&
                 needsTiling(input.w, input.h, scale)) {
        done = await runTiled8(ctx, input, scale, id, noisyEps);
      } else {
        done = await runSingle(ctx, input, scale, id, frames, precise, noisyEps, psfSigma);
        // A WASM heap never shrinks, so a worker that just ran a large
        // whole-image job keeps that high-water mark for the tab's lifetime and
        // would invalidate the next run's admission. One respawn is cheaper.
        const peak = frames
          ? estimateBurstPeakBytes(input.w, input.h, scale, frames.length)
          : estimatePeakBytes(input.w, input.h, scale, preciseIo);
        if (peak > WORKER_RECYCLE_BYTES) {
          const w0 = workersRef.current[0];
          if (w0) {
            w0.terminate();
            workersRef.current[0] = spawnOneWorker();
          }
        }
      }

      // 16-bit results arrive as full-depth samples. The studio keeps an 8-bit
      // preview for the viewport and the samples for export, so the comparison
      // surface keeps working unchanged.
      let output: StudioImage;
      let preciseResult: PreciseResult | undefined;
      if (done.type === "done16") {
        const ch = precise?.ch ?? 4;
        preciseResult = { samples: done.data, w: done.w, h: done.h, ch };
        output = {
          data: toDisplayRgba({ samples: done.data, w: done.w, h: done.h, ch }),
          w: done.w,
          h: done.h,
        };
      } else {
        output = { data: done.data, w: done.w, h: done.h };
      }
      return {
        output,
        precise: preciseResult,
        residual: done.residual,
        ms: done.ms,
        noisyEps: noisyEps > 0 ? noisyEps : undefined,
        psfSigma: psfSigma > 0 ? psfSigma : undefined,
      };
    } finally {
      // Lane cleanup owns rejectRef; keep the handle alive for lint's sake.
      void ctx;
    }
  }

  async function upscale(scale: Scale, opts?: { eps?: number; softness?: number }) {
    const cur = curRef.current;
    if (!cur || cur.kind === "working" || batchRef.current) return;
    const input = cur.kind === "done" || cur.kind === "ready" || cur.kind === "error" ? cur.input : null;
    if (!input) return;
    const name = cur.kind === "idle" ? "" : cur.name;
    const frames = (cur.kind === "done" || cur.kind === "ready" || cur.kind === "error") && cur.frames
      ? cur.frames : null;
    setJob({ kind: "working", input, name, frames, scale, startedAt: Date.now(), progress: null });
    const id = ++idRef.current;
    try {
      const r = await execute(input, name, frames, scale, opts, id);
      // A queued transition must not resurrect a superseded run.
      if (idRef.current !== id) return;
      startTransition(() => {
        setJob((j) => {
          if (!mountedRef.current || idRef.current !== id) return j;
          return { kind: "done", input, name, frames, scale, ...r };
        });
      });
    } catch (e: unknown) {
      if (e instanceof Error && (e.message === "cancelled" || e.message === "unmounted")) return;
      if (idRef.current !== id) return;
      startTransition(() => {
        setJob((j) => {
          if (!mountedRef.current || idRef.current !== id) return j;
          return {
            kind: "error", input, name, frames,
            message: e instanceof Error ? e.message : "We couldn't process this image.",
          };
        });
      });
    }
  }

  /** Sequential batch export: returns results instead of replacing the job. */
  async function upscaleBatch(
    images: { image: StudioImage; name: string }[],
    scale: Scale,
    opts?: { eps?: number; softness?: number },
  ): Promise<{ name: string; result: Execution }[]> {
    if (batchRef.current || images.length === 0) return [];
    batchRef.current = true;
    const out: { name: string; result: Execution }[] = [];
    try {
      for (let i = 0; i < images.length; i++) {
        setBatch({ done: i, total: images.length, name: images[i].name });
        const id = ++idRef.current;
        const r = await execute(images[i].image, images[i].name, null, scale, opts, id);
        out.push({ name: images[i].name, result: r });
      }
      return out;
    } finally {
      batchRef.current = false;
      setBatch(null);
    }
  }

  function cancel() {
    const cur = curRef.current;
    if (cur.kind !== "working") return;
    // Settle the pending promise FIRST (freeing the output/tile closures),
    // then drop the pool. Catch above swallows the owned reason.
    rejectRef.current?.(new Error("cancelled"));
    rejectRef.current = null;
    idRef.current++;
    for (const w of workersRef.current) w.terminate();
    // Lazy: the pool respawns on the next run (ensurePool), so cancelling does
    // not eagerly create eight workers the user may never use.
    workersRef.current = [];
    startTransition(() => {
      setJob({
        kind: "ready",
        input: cur.input,
        name: cur.name,
        frames: cur.frames ?? null,
      });
    });
  }

  // Readable current job inside callbacks without stale closures.
  // (Declared above with the other hooks; the effect that keeps it fresh runs
  // after every job change, and events fire after effects, so it is always
  // current when a callback reads it.)

  return { job, batch, openImage, openBurst, reset, upscale, upscaleBatch, cancel };
}

export async function decodeFile(
  f: File,
): Promise<{ image: StudioImage; name: string }> {
  // 16-bit PNG: keep the samples. Canvas would round them to 8 bits here, which
  // is exactly the precision the 16-bit engine path exists to preserve.
  if (f.type === "image/png" || f.name.toLowerCase().endsWith(".png")) {
    // Only non-16-bit and by-design-unsupported PNGs fall back to the canvas
    // path (readPrecisePng returns null). A real decode failure — including the
    // 256 MiB refusal — must surface, not silently downgrade to 8-bit.
    const precise = await readPrecisePng(f);
    if (precise) {
      const preview = toDisplayRgba(precise);
      registerPreciseSource(preview, precise);
      registerIso(preview, await readIsoFromFile(f).catch(() => null));
      return { image: { data: preview, w: precise.w, h: precise.h }, name: f.name };
    }
  }
  const bmp = await createImageBitmap(f);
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
      if (!ctx) throw new Error("no 2d context");
      ctx.drawImage(bmp, 0, 0, w, h);
      data = read(ctx);
    } else {
      // Older Safari: no OffscreenCanvas — decode through a detached canvas.
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("no 2d context");
      ctx.drawImage(bmp, 0, 0, w, h);
      data = read(ctx);
    }
    // EXIF ISO is the only honest source for a noise level (pixels cannot
    // separate texture from noise); it rides along with the decoded buffer.
    registerIso(data as Uint8ClampedArray, await readIsoFromFile(f).catch(() => null));
    return {
      image: { data: data as Uint8ClampedArray<ArrayBuffer>, w, h },
      name: f.name,
    };
  } finally {
    bmp.close();
  }
}