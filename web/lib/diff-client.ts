// Dedicated diff client: runs the heatmap math in a worker.
//
// It spawns the SAME module as the upscale pool (vice.worker.ts), which handles
// a {type:"diff"} message. Turbopack emits one bootstrap container per worker
// module, and a second distinct module made its offline bootstrap unresolvable.
import type { DiffRequest, DiffReply } from "../workers/vice.worker";

interface Pending {
  resolve: (data: Uint8ClampedArray) => void;
  reject: (e: Error) => void;
}

let diffWorker: Worker | null = null;
let seq = 0;
const pending = new Map<number, Pending>();

function ensureWorker(): Worker {
  if (!diffWorker) {
    diffWorker = new Worker(new URL("../workers/vice.worker.ts", import.meta.url), {
      type: "module",
    });
    diffWorker.onmessage = (ev: MessageEvent<DiffReply>) => {
      const { id, data, error } = ev.data;
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (error !== undefined) p.reject(new Error(error));
      else p.resolve(data as Uint8ClampedArray);
    };
    diffWorker.onerror = (ev) => {
      for (const p of pending.values()) p.reject(new Error(ev.message || "diff worker error"));
      pending.clear();
    };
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
    pending.set(id, { resolve, reject });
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
