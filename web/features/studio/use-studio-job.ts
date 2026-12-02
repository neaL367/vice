"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import type { Job, PreciseResult, Scale, StudioImage } from "./model";
import { HALO, TILE, needsTiling } from "../../lib/engine";
import {
  lookupPreciseSource,
  readPrecisePng,
  registerPreciseSource,
  toDisplayRgba,
} from "../../lib/precise";
import { upscaleTiled16, type Tile16Result, type Tile16Task } from "../../lib/tiling16";
import { readIsoFromFile, registerIso } from "../../lib/exif";

interface WorkerDone16 {
  type: "done16";
  id: number;
  data: Uint16Array;
  w: number;
  h: number;
  residual: number;
  ms: number;
}

interface WorkerDone {
  type: "done";
  id: number;
  data: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  residual: number;
  ms: number;
}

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
  // dynamic import() to load the Emscripten glue at runtime.
  return new Worker(new URL("../../workers/vice.worker.ts", import.meta.url), { type: "module" });
}

function createWorkerPool(): Worker[] {
  const pool: Worker[] = [];
  for (let i = 0; i < POOL_SIZE; i++) pool.push(spawnOneWorker());
  return pool;
}

export function useStudioJob() {
  const [job, setJob] = useState<Job>({ kind: "idle" });
  const workersRef = useRef<Worker[]>([]);
  const idRef = useRef(0);
  const mountedRef = useRef(true);
  // Reject register for the in-flight upscale promise: cancel() settles it
  // BEFORE terminating the pool, so the big output/tile closures actually
  // unwind instead of parking worker memory forever.
  const rejectRef = useRef<((reason: Error) => void) | null>(null);
  const [, startTransition] = useTransition();

  function ensurePool(): Worker[] {
    if (workersRef.current.length === 0) workersRef.current = createWorkerPool();
    return workersRef.current;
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
    startTransition(() => {
      setJob({ kind: "ready", input, name, frames: null });
    });
  }

  function openBurst(images: { image: StudioImage; name: string }[]) {
    const first = images[0];
    for (const { image } of images)
      if (image.w !== first.image.w || image.h !== first.image.h)
        throw new Error("Burst frames must share dimensions.");
    for (const { image } of images)
      if (lookupPreciseSource(image.data))
        throw new Error("16-bit sources can't join a burst yet.");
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
    setJob({ kind: "idle" });
  }

  async function upscale(scale: Scale, opts?: { eps?: number }) {
    const cur = curRef.current;
    if (!cur || cur.kind === "working") return;
    const input =
      cur.kind === "done" || cur.kind === "ready" || cur.kind === "error"
        ? cur.input
        : null;
    if (!input) return;
    const name = cur.kind === "idle" ? "" : cur.name;
    const frames =
      (cur.kind === "done" || cur.kind === "ready" || cur.kind === "error") && cur.frames
        ? cur.frames
        : null;
    setJob({ kind: "working", input, name, frames, scale, startedAt: Date.now(), progress: null });
    const id = ++idRef.current;
    // A 16-bit source rides the same job lifecycle; only the worker call and
    // the export change. Its samples are found by the preview's buffer identity.
    const precise = lookupPreciseSource(input.data);
    // Opt-in noise tolerance: 8-bit, whole-image, no burst, no 16-bit source.
    const noisyEps = !precise && !frames && opts?.eps && opts.eps > 0 ? opts.eps : 0;
    const workers = ensurePool();

    try {
      let done: WorkerDone | WorkerDone16;
      // 16-bit sources large enough to tile run through the ranged entry with
      // the global clamp range, mirroring the 8-bit tiled path.
      // The ranged 16-bit entry takes RGB/RGBA only; a 16-bit grayscale source
      // stays whole-image (and is refused by the memory ceiling if too large).
      if (precise && precise.ch !== 1 && scale !== 8 && needsTiling(input.w, input.h, scale)) {
        const t0 = performance.now();
        const pending = new Set<(e: Error) => void>();
        rejectRef.current = (err) => {
          for (const r of pending) r(err);
        };
        const tileCh: 3 | 4 = precise.ch;
        // Self-healing, mirroring the 8-bit tiled lane: a worker whose compute
        // wedges never fires "error", so a deadline alone would fail the whole
        // job on one bad slot. Each retry replaces the slot's worker and hands
        // the tile to it; the budget bounds total respawns.
        let respawnBudget = workers.length * 2;
        const result = await upscaleTiled16(
          precise.samples,
          input.w,
          input.h,
          tileCh,
          scale,
          (task: Tile16Task, lane: number) =>
            new Promise<Tile16Result>((resolve, reject) => {
              // One attempt's listeners plus its deadline. A wedged or crashed
              // worker never reports, so a deadline alone would fail the whole
              // job on a single bad slot; instead the slot is replaced and the
              // tile is attempted again, up to respawnBudget times.
              let settled = false;
              const runAttempt = (attempt: number) => {
                if (settled) return;
                const wrk = workersRef.current[lane % workersRef.current.length];
                const retry = (reason: string) => {
                  if (settled) return;
                  if (respawnBudget <= 0) {
                    settled = true;
                    pending.delete(reject);
                    reject(new Error(reason));
                    return;
                  }
                  respawnBudget--;
                  // A wedged worker stays wedged: replace the slot, don't
                  // re-post to it and burn another deadline.
                  const nw = spawnOneWorker();
                  const idx = workersRef.current.indexOf(wrk);
                  if (idx >= 0) workersRef.current[idx] = nw;
                  wrk.terminate();
                  detach();
                  runAttempt(attempt + 1);
                };
                const onMsg = (ev: MessageEvent) => {
                  if (settled) return;
                  const m = ev.data;
                  if (m.id !== id || m.tileId !== task.tileId) return;
                  settled = true;
                  detach();
                  pending.delete(reject);
                  if (m.type === "error") reject(new Error(m.message));
                  else
                    resolve({
                      data: m.data as Uint16Array,
                      validW: m.validW,
                      validH: m.validH,
                      vx0: m.vx0,
                      vy0: m.vy0,
                      residual: m.residual,
                    });
                };
                const onErr = (ev: ErrorEvent) =>
                  retry(ev.message || "Worker error during 16-bit tile");
                const timer = setTimeout(
                  () => retry("A 16-bit tile exceeded its compute deadline"),
                  90_000,
                );
                const detach = () => {
                  clearTimeout(timer);
                  wrk.removeEventListener("message", onMsg);
                  wrk.removeEventListener("error", onErr);
                };
                pending.add(reject);
                wrk.addEventListener("message", onMsg);
                wrk.addEventListener("error", onErr);
                // The tile buffer is transferred, so a retry needs its own copy.
                const samples = attempt === 0 ? task.samples : new Uint16Array(task.samples);
                wrk.postMessage(
                  {
                    type: "tile16",
                    id,
                    tileId: task.tileId,
                    samples,
                    pw: task.pw,
                    ph: task.ph,
                    ch: tileCh,
                    scale,
                    ranges: task.ranges,
                    vx0: task.vx0,
                    vy0: task.vy0,
                    vx1: task.vx1,
                    vy1: task.vy1,
                    px0: task.px0,
                    py0: task.py0,
                  },
                  { transfer: [samples.buffer] },
                );
              };
              runAttempt(0);
            }),
          {
            lanes: Math.min(workers.length, 8),
            onProgress: (d, total) =>
              setJob((j) => (j.kind === "working" ? { ...j, progress: { done: d, total } } : j)),
          },
        );
        rejectRef.current = null;
        done = {
          type: "done16",
          id,
          data: result.data,
          w: result.w,
          h: result.h,
          residual: result.residual,
          ms: performance.now() - t0,
        };
      } else
      if (scale !== 8 && !frames && !precise && needsTiling(input.w, input.h, scale)) {
        // Parallel multi-worker tiled execution across CPU cores
        const t0 = performance.now();
        const w = input.w;
        const h = input.h;
        const ow = w * scale;
        const oh = h * scale;
        const out = new Uint8ClampedArray(ow * oh * 4);

        const ranges = new Float64Array(8);
        for (let ch = 0; ch < 4; ch++) {
          let lo = 255;
          let hi = 0;
          for (let i = ch; i < input.data.length; i += 4) {
            const v = input.data[i];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
          ranges[ch * 2] = lo;
          ranges[ch * 2 + 1] = hi;
        }

        const xBounds: number[] = [];
        for (let x = 0; x < w; x += TILE) xBounds.push(x);
        xBounds.push(w);
        const yBounds: number[] = [];
        for (let y = 0; y < h; y += TILE) yBounds.push(y);
        yBounds.push(h);

        interface TileTask {
          tileId: number;
          pixels: Uint8ClampedArray<ArrayBuffer>;
          pw: number;
          ph: number;
          vx0: number;
          vy0: number;
          vx1: number;
          vy1: number;
          px0: number;
          py0: number;
        }

        const tasks: TileTask[] = [];
        let nextTileId = 0;
        for (let cy = 0; cy < yBounds.length - 1; cy++) {
          for (let cx = 0; cx < xBounds.length - 1; cx++) {
            const vx0 = xBounds[cx];
            const vy0 = yBounds[cy];
            const vx1 = xBounds[cx + 1];
            const vy1 = yBounds[cy + 1];
            const px0 = Math.max(0, vx0 - HALO);
            const py0 = Math.max(0, vy0 - HALO);
            const px1 = Math.min(w, vx1 + HALO);
            const py1 = Math.min(h, vy1 + HALO);
            const pw = px1 - px0;
            const ph = py1 - py0;
            const tilePixels = new Uint8ClampedArray(pw * ph * 4);
            for (let y = 0; y < ph; y++) {
              const srcStart = ((py0 + y) * w + px0) * 4;
              const srcEnd = ((py0 + y) * w + px1) * 4;
              tilePixels.set(input.data.subarray(srcStart, srcEnd), y * pw * 4);
            }
            tasks.push({
              tileId: nextTileId++,
              pixels: tilePixels as Uint8ClampedArray<ArrayBuffer>,
              pw,
              ph,
              vx0,
              vy0,
              vx1,
              vy1,
              px0,
              py0,
            });
          }
        }

        const total = tasks.length;
        const doneTiles = new Set<number>();
        let residual = 0;
        let taskIdx = 0;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanupFns: (() => void)[] = [];
          const cleanup = () => {
            for (const fn of cleanupFns) fn();
            cleanupFns.length = 0;
            rejectRef.current = null;
          };
          rejectRef.current = reject;

          // Self-healing dispatch. Error events close one failure class, but
          // a worker whose compute wedges or whose boot stalls silently never
          // fires "error" — without a watchdog its in-flight tile parks the
          // job forever, with the progress bar frozen wherever it stalled.
          // Each in-flight tile therefore carries a deadline; on expiry (or
          // error) the tile is requeued to a respawned slot within a budget.
          let respawnBudget = workers.length * 2;
          const TILE_TIMEOUT_MS = 90_000;
          const slotState = new Map<Worker, { tile: TileTask | null; assignedAt: number }>();
          const handlers = new Map<Worker, { msg: (ev: MessageEvent) => void; err: (ev: ErrorEvent) => void }>();

          const cleanupSlot = (wrk: Worker) => {
            const h = handlers.get(wrk);
            if (h) {
              wrk.removeEventListener("message", h.msg);
              wrk.removeEventListener("error", h.err);
              handlers.delete(wrk);
            }
          };

          const declareDead = (wrk: Worker, reason: string) => {
            if (settled) return;
            const sts = slotState.get(wrk);
            if (!sts) return;
            // The tile may still be undelivered (worker died before
            // reporting) — requeue it for another worker.
            if (sts.tile) {
              tasks.push(sts.tile);
              sts.tile = null;
            }
            cleanupSlot(wrk);
            wrk.terminate();
            if (respawnBudget-- > 0) {
              const nw = spawnOneWorker();
              const idx = workersRef.current.indexOf(wrk);
              if (idx >= 0) workersRef.current[idx] = nw;
              slotState.set(nw, { tile: null, assignedAt: 0 });
              attach(nw);
              runNext(nw);
              return;
            }
            settled = true;
            cleanup();
            reject(new Error(reason));
          };

          const runNext = (wrk: Worker) => {
            if (settled) return;
            if (taskIdx < tasks.length) {
              const t = tasks[taskIdx++];
              const sts = slotState.get(wrk)!;
              sts.tile = t;
              sts.assignedAt = performance.now();
              wrk.postMessage(
                {
                  type: "tile",
                  id,
                  tileId: t.tileId,
                  pixels: t.pixels,
                  pw: t.pw,
                  ph: t.ph,
                  scale,
                  ranges,
                  vx0: t.vx0,
                  vy0: t.vy0,
                  vx1: t.vx1,
                  vy1: t.vy1,
                  px0: t.px0,
                  py0: t.py0,
                  eps: noisyEps > 0 ? noisyEps : undefined,
                },
                { transfer: [t.pixels.buffer] },
              );
            }
          };

          const attach = (wrk: Worker) => {
            const msg = (ev: MessageEvent) => {
              if (settled) return;
              const m = ev.data;
              if (m.id !== id) return;
              if (m.type === "error") {
                settled = true;
                cleanup();
                reject(new Error(m.message));
                return;
              }
              if (m.type !== "tileDone") return;
              slotState.get(wrk)!.tile = null;
              // A terminated zombie may have had its last tileDone already in
              // flight; that tile is being recomputed elsewhere — count it once.
              if (doneTiles.has(m.tileId)) {
                runNext(wrk);
                return;
              }
              doneTiles.add(m.tileId);

              const validW = (m.vx1 - m.vx0) * scale;
              const validH = (m.vy1 - m.vy0) * scale;
              const len = validW * 4;
              for (let y = 0; y < validH; y++) {
                const dstStart = (((m.vy0 * scale) + y) * ow + (m.vx0 * scale)) * 4;
                const srcStart = y * validW * 4;
                out.set(m.data.subarray(srcStart, srcStart + len), dstStart);
              }

              residual = Math.max(residual, m.residual);
              setJob((j) => (j.kind === "working" ? { ...j, progress: { done: doneTiles.size, total } } : j));

              if (doneTiles.size === total) {
                settled = true;
                cleanup();
                resolve();
                return;
              }

              runNext(wrk);
            };

            const err = (ev: ErrorEvent) => declareDead(wrk, ev.message || "Worker error during tiling");

            wrk.addEventListener("message", msg);
            wrk.addEventListener("error", err);
            handlers.set(wrk, { msg, err });
            cleanupFns.push(() => {
              wrk.removeEventListener("message", msg);
              wrk.removeEventListener("error", err);
              handlers.delete(wrk);
            });
          };

          for (const wrk of workers) {
            slotState.set(wrk, { tile: null, assignedAt: 0 });
            attach(wrk);
            runNext(wrk);
          }

          const watchdog = setInterval(() => {
            if (settled) return;
            const now = performance.now();
            // Snapshot: declareDead mutates slotState/workers while scanning.
            for (const [wrk, sts] of [...slotState]) {
              if (sts.tile && now - sts.assignedAt > TILE_TIMEOUT_MS) {
                declareDead(wrk, "Tile exceeded its compute deadline");
              }
            }
          }, 10_000);
          cleanupFns.push(() => clearInterval(watchdog));
        });

        done = {
          type: "done",
          id,
          data: out as Uint8ClampedArray<ArrayBuffer>,
          w: ow,
          h: oh,
          residual,
          ms: performance.now() - t0,
        };
      } else {
        // Direct single-worker dispatch (burst or small image)
        const primaryWorker = workers[0];
        done = await new Promise((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            primaryWorker.removeEventListener("message", onMsg);
            primaryWorker.removeEventListener("error", onErr);
            clearTimeout(jobTimer);
            rejectRef.current = null;
          };
          rejectRef.current = reject;
          const onMsg = (ev: MessageEvent) => {
            if (settled) return;
            const m = ev.data;
            if (m.id !== id) return;
            if (m.type === "progress") {
              setJob((j) =>
                j.kind === "working" ? { ...j, progress: { done: m.done, total: m.total } } : j,
              );
              return;
            }
            settled = true;
            cleanup();
            if (m.type === "error") reject(new Error(m.message));
            else resolve(m as WorkerDone | WorkerDone16);
          };
          const onErr = (ev: ErrorEvent) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(ev.message || "Worker error during upscale"));
          };
          primaryWorker.addEventListener("message", onMsg);
          primaryWorker.addEventListener("error", onErr);
          // No partial progress flows from this path, so a wedged worker is
          // otherwise indistinguishable from a long legitimate run. Budget by
          // output and (for bursts) per-frame fusion work; expiry rejects
          // instead of freezing the state forever.
          const inPixels = input.w * input.h;
          const outPixels = inPixels * scale * scale;
          const budgetMs = 30_000 + ((outPixels + 2 * inPixels * (frames?.length ?? 1)) / 1000) * 12;
          const jobTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("This run exceeded its compute budget — try a smaller output or fewer burst frames."));
          }, budgetMs);
          if (frames && frames.length > 1) {
            const copies = frames.map((f) => new Uint8ClampedArray(f.data));
            primaryWorker.postMessage(
              { type: "burst", id, frames: copies, w: input.w, h: input.h, scale },
              { transfer: copies.map((c) => c.buffer) },
            );
          } else if (precise) {
            // Copy before transferring: the registry must survive a re-run at
            // another scale, and postMessage would detach the original buffer.
            const copy = new Uint16Array(precise.samples);
            primaryWorker.postMessage(
              { type: "run16", id, samples: copy, w: input.w, h: input.h, ch: precise.ch, scale },
              { transfer: [copy.buffer] },
            );
          } else if (noisyEps > 0) {
            const copy = new Uint8ClampedArray(input.data);
            primaryWorker.postMessage(
              { type: "runNoisy", id, pixels: copy, w: input.w, h: input.h, scale, eps: noisyEps },
              { transfer: [copy.buffer] },
            );
          } else {
            const copy = new Uint8ClampedArray(input.data);
            primaryWorker.postMessage(
              { type: "run", id, pixels: copy, w: input.w, h: input.h, scale },
              { transfer: [copy.buffer] },
            );
          }
        });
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

      startTransition(() => {
        if (!mountedRef.current) return;
        setJob({
          kind: "done",
          input,
          name,
          frames,
          scale,
          output,
          residual: done.residual,
          ms: done.ms,
          precise: preciseResult,
          noisyEps: noisyEps > 0 ? noisyEps : undefined,
        });
      });
    } catch (e: unknown) {
      // cancel()/unmount reject with an owned message and already set the
      // right state; surfacing it again here would overwrite that state.
      if (e instanceof Error && (e.message === "cancelled" || e.message === "unmounted")) return;
      startTransition(() => {
        if (!mountedRef.current) return;
        setJob({
          kind: "error",
          input,
          name,
          frames,
          message: e instanceof Error ? e.message : "We couldn't process this image.",
        });
      });
    }
  }

  function cancel() {
    const cur = curRef.current;
    if (cur.kind !== "working") return;
    // Settle the pending promise FIRST (freeing the output/tile closures),
    // then drop the pool. Catch above swallows the owned reason.
    rejectRef.current?.(new Error("cancelled"));
    rejectRef.current = null;
    for (const w of workersRef.current) w.terminate();
    workersRef.current = createWorkerPool();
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
  // Assigned in an effect (never during render) so upscale always sees
  // the latest job; events fire after effects, so this is always fresh.
  const curRef = useRef(job);
  useEffect(() => {
    curRef.current = job;
  }, [job]);

  return { job, openImage, openBurst, reset, upscale, cancel };
}

export async function decodeFile(
  f: File,
): Promise<{ image: StudioImage; name: string }> {
  // 16-bit PNG: keep the samples. Canvas would round them to 8 bits here, which
  // is exactly the precision the 16-bit engine path exists to preserve.
  if (f.type === "image/png" || f.name.toLowerCase().endsWith(".png")) {
    const precise = await readPrecisePng(f).catch(() => null);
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
