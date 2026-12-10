// Dedicated diff client: runs the heatmap math in a worker.
//
// It spawns the SAME module as the upscale pool (vice.worker.ts), which handles
// a {type:"diff"} message. Turbopack emits one bootstrap container per worker
// module, and a second distinct module made its offline bootstrap unresolvable.
import type { DiffRequest, DiffReply } from "../engine/protocol";
import { spawnViceWorker } from "../engine/worker-factory";

interface Pending {
  resolve: (data: Uint8ClampedArray) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let diffWorker: Worker | null = null;
let seq = 0;
const pending = new Map<number, Pending>();
const DIFF_TIMEOUT_MS = 60_000;

/** Drop a dead worker and settle everything waiting on it; next call respawns. */
function failAll(worker: Worker | null, error: Error): void {
  if (worker) worker.terminate();
  if (diffWorker === worker) diffWorker = null;
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(error);
  }
  pending.clear();
}

function ensureWorker(): Worker {
  if (!diffWorker) {
    const worker = spawnViceWorker();
    worker.onmessage = (ev: MessageEvent<DiffReply>) => {
      const { id, data, error } = ev.data;
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (error !== undefined) p.reject(new Error(error));
      else if (data instanceof Uint8ClampedArray) p.resolve(data);
      else p.reject(new Error("diff worker returned a malformed reply"));
    };
    worker.onerror = (ev) => failAll(worker, new Error(ev.message || "diff worker error"));
    // A message that cannot be deserialized is fatal for this channel too;
    // without resetting, every later request would post to the same dead worker.
    worker.onmessageerror = () => failAll(worker, new Error("diff worker message could not be decoded"));
    diffWorker = worker;
  }
  return diffWorker;
}

/** Off-thread heatmap when workers exist, inline otherwise (SSR, old engines). */
export async function requestDiffRgba(
  input: Uint8ClampedArray,
  iw: number,
  ih: number,
  result: Uint8ClampedArray,
  rw: number,
  rh: number,
): Promise<Uint8ClampedArray> {
  if (typeof Worker === "undefined") {
    const { computeDiffRgba } = await import("./diff");
    return computeDiffRgba(input, iw, ih, result, rw, rh);
  }
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    // A wedged (not crashed) worker otherwise leaves this entry in `pending`
    // for the life of the tab. The deadline is generous: the heatmap is pure
    // pixel math, seconds even at 8192².
    const timer = setTimeout(() => {
      // Treat a deadline like a crash: a wedged worker would otherwise hang
      // every later heatmap request against the same instance.
      failAll(w, new Error("diff worker exceeded its deadline"));
    }, DIFF_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    // Copies: the studio's image buffers must never be detached by an
    // inspection aid, so ownership of the copies transfers instead.
    const inp = new Uint8ClampedArray(input);
    const res = new Uint8ClampedArray(result);
    const msg: DiffRequest = {
      type: "diff", id, input: inp, iw, ih, result: res, rw, rh,
    };
    w.postMessage(msg, { transfer: [inp.buffer, res.buffer] });
  });
}
