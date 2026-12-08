// One tile scheduler for every lane that tiles.
//
// The studio had two: an 8-bit path with a watchdog, worker respawn and tile
// requeue, and a 16-bit path with only a per-tile deadline. The second was the
// weaker copy of the first — a wedged worker there failed the whole job. Rather
// than fix it twice, both lanes now share this scheduler and supply only the
// parts that actually differ: how to post a job and how to read the reply.
//
// Responsibilities kept here, once:
//   - lane assignment and refill
//   - per-tile deadline, because a worker whose compute wedges never fires
//     "error" and would otherwise park the job forever
//   - worker replacement on death, with a bounded budget
//   - requeueing a tile whose worker died before reporting
//   - duplicate-tile suppression (a terminated worker's last reply can still be
//     in flight while the tile is recomputed elsewhere)
//   - progress reporting

/** Per-channel [lo, hi] in 8-bit sample units, the shape the ranged ABI wants. */
export function channelRanges8(data: Uint8ClampedArray, ch: number): Float64Array {
  const ranges = new Float64Array(8);
  for (let c = 0; c < ch; c++) {
    let lo = 255;
    let hi = 0;
    for (let i = c; i < data.length; i += ch) {
      const v = data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    ranges[c * 2] = lo;
    ranges[c * 2 + 1] = hi;
  }
  return ranges;
}

/** Same, in 16-bit sample units. */
export function channelRanges16(samples: Uint16Array, ch: number): Float64Array {
  const ranges = new Float64Array(8);
  for (let c = 0; c < ch; c++) {
    let lo = 65535;
    let hi = 0;
    for (let i = c; i < samples.length; i += ch) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    ranges[c * 2] = lo;
    ranges[c * 2 + 1] = hi;
  }
  return ranges;
}

export interface TileGeometry {
  tileId: number;
  /** Output scale of this run (reply dimensions are source px × scale). */
  scale: number;
  /** Samples per output pixel: 4 for RGBA8, ch for 16-bit. */
  bytesPerPixel: number;
  /** Padded tile size (includes halo). */
  pw: number;
  ph: number;
  /** Valid region owned by this tile, in source pixels. */
  vx0: number;
  vy0: number;
  vx1: number;
  vy1: number;
  /** Padded origin in source pixels. */
  px0: number;
  py0: number;
}

export interface TileReply {
  tileId: number;
  data: Uint8ClampedArray | Uint16Array;
  validW: number;
  validH: number;
  vx0: number;
  vy0: number;
  vx1: number;
  vy1: number;
  residual: number;
}

export interface TileAdapter<T extends TileGeometry> {
  /**
   * Post one attempt. The adapter must not transfer the job's stored buffers:
   * a retry after worker death re-posts the same job, so each attempt sends a
   * fresh copy.
   */
  post(worker: Worker, job: T, id: number): void;
  /** Read a worker message, or null when it does not belong to this run. */
  parse(msg: unknown): TileReply | null;
}

export interface TileRunOptions<T extends TileGeometry> {
  id: number;
  jobs: T[];
  lanes: number;
  workerAt: (lane: number) => Worker;
  replaceWorker: (lane: number, dead: Worker) => Worker;
  adapter: TileAdapter<T>;
  /** Called when cancel() settles the run from outside. */
  onRegisterReject: (reject: (e: Error) => void) => void;
  onProgress: (done: number, total: number) => void;
  onReply: (reply: TileReply) => void;
  timeoutMs?: number;
  /** How many times a dead worker may be replaced before the run fails. */
  respawnBudget?: number;
}

const DEFAULT_TIMEOUT_MS = 90_000;

export class TileRun<T extends TileGeometry> {
  private settled = false;
  private readonly jobs: T[];
  private readonly jobById = new Map<number, T>();
  private readonly done = new Set<number>();
  private readonly total: number;
  private readonly slots = new Map<Worker, { job: T | null; assignedAt: number }>();
  private readonly laneByWorker = new Map<Worker, number>();
  private readonly handlers = new Map<Worker, { msg: (e: MessageEvent) => void; err: (e: ErrorEvent) => void }>();
  private readonly cleanupFns: (() => void)[] = [];
  private next = 0;
  private budget: number;
  private resolve!: () => void;
  private reject!: (e: Error) => void;

  constructor(private readonly opts: TileRunOptions<T>) {
    this.jobs = opts.jobs;
    this.total = opts.jobs.length;
    this.budget = opts.respawnBudget ?? opts.lanes * 2;
    for (const job of opts.jobs) this.jobById.set(job.tileId, job);
  }

  run(): Promise<void> {
    const p = new Promise<void>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.opts.onRegisterReject((e) => this.fail(e));

    if (this.jobs.length === 0) {
      this.finish();
      return p;
    }
    for (let lane = 0; lane < this.opts.lanes; lane++) {
      const worker = this.opts.workerAt(lane);
      this.slots.set(worker, { job: null, assignedAt: 0 });
      this.laneByWorker.set(worker, lane);
      this.attach(worker, lane);
      this.fill(worker);
    }
    this.startWatchdog();
    return p;
  }

  private fail(e: Error) {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    this.reject(e);
  }

  private finish() {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    this.resolve();
  }

  private cleanup() {
    for (const fn of this.cleanupFns) fn();
    this.cleanupFns.length = 0;
  }

  private laneOf(worker: Worker): number {
    return this.laneByWorker.get(worker) ?? 0;
  }

  private detachSlot(worker: Worker) {
    const h = this.handlers.get(worker);
    if (!h) return;
    worker.removeEventListener("message", h.msg);
    worker.removeEventListener("error", h.err);
    this.handlers.delete(worker);
    this.laneByWorker.delete(worker);
  }

  /** Hand the next unfinished job to this worker, if any remain. */
  private fill(worker: Worker) {
    if (this.settled) return;
    const slot = this.slots.get(worker);
    if (!slot) return;
    if (this.next >= this.jobs.length) {
      slot.job = null;
      return;
    }
    const job = this.jobs[this.next++];
    slot.job = job;
    slot.assignedAt = performance.now();
    this.post(worker, job);
  }

  /** adapter.post, hardened: a throw must fail the run, not strand it. */
  private post(worker: Worker, job: T) {
    try {
      this.opts.adapter.post(worker, job, this.opts.id);
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private retire(worker: Worker, lane: number, reason: string) {
    if (this.settled) return;
    const slot = this.slots.get(worker);
    if (!slot) return;
    // The worker may have died before reporting: requeue its tile.
    if (slot.job) {
      this.jobs.push(slot.job);
      slot.job = null;
    }
    this.detachSlot(worker);
    this.slots.delete(worker);
    worker.terminate();

    const canContinue = this.budget-- > 0;
    // A replacement that cannot be constructed is fatal for this run; it must
    // not throw out of the watchdog/listener before fail() settles the promise.
    let fresh: Worker | null = null;
    try {
      fresh = this.opts.replaceWorker(lane, worker);
    } catch {
      fresh = null;
    }
    // Repair the pool even when this run gives up: the next run would
    // otherwise attach to the terminated worker and post into the void.
    if (!fresh) {
      this.fail(new Error(reason));
      return;
    }
    this.slots.set(fresh, { job: null, assignedAt: 0 });
    this.laneByWorker.set(fresh, lane);
    this.attach(fresh, lane);
    if (!canContinue) {
      this.fail(new Error(reason));
      return;
    }
    this.fill(fresh);
  }

  /** Re-run the tile on a replacement worker without losing the job. */
  private retry(
    worker: Worker,
    lane: number,
    job: T,
    reason: string,
  ) {
    if (this.settled) return;
    this.detachSlot(worker);
    this.slots.delete(worker);
    worker.terminate();
    const canContinue = this.budget-- > 0;
    let fresh: Worker | null = null;
    try {
      fresh = this.opts.replaceWorker(lane, worker);
    } catch {
      fresh = null;
    }
    if (!fresh) {
      this.fail(new Error(reason));
      return;
    }
    const slot = { job: null as T | null, assignedAt: 0 };
    this.slots.set(fresh, slot);
    this.laneByWorker.set(fresh, lane);
    this.attach(fresh, lane);
    if (!canContinue) {
      this.fail(new Error(reason));
      return;
    }
    // Re-post straight away: the queue already advanced past this job.
    slot.job = job;
    slot.assignedAt = performance.now();
    this.post(fresh, job);
  }

  private attach(worker: Worker, lane: number) {
    const msg = (ev: MessageEvent) => {
      if (this.settled) return;
      const reply = this.opts.adapter.parse(ev.data);
      if (!reply) {
        const m = ev.data as { type?: string; id?: number; message?: unknown } | null;
        // Only this run's error may fail this run: pooled workers can deliver
        // a stale error from a previous run.
        if (m?.type === "error" && m.id === this.opts.id)
          this.fail(new Error(typeof m.message === "string" ? m.message : "Worker error during tiling"));
        return;
      }
      const slot = this.slots.get(worker);
      if (!slot) return;
      slot.job = null;
      // A reply is only meaningful if it describes THIS run's job: check the
      // tile id, the owned geometry and the exact payload size before any of it
      // reaches the stitch buffer. A drift that passed the shape narrower used
      // to be added to `done` and then throw out of this listener.
      const job = this.jobById.get(reply.tileId);
      const expectedW = job ? (job.vx1 - job.vx0) * job.scale : -1;
      const expectedH = job ? (job.vy1 - job.vy0) * job.scale : -1;
      const geometryOk =
        job !== undefined &&
        reply.validW === expectedW && reply.validH === expectedH &&
        reply.vx0 === job.vx0 && reply.vx1 === job.vx1 &&
        reply.vy0 === job.vy0 && reply.vy1 === job.vy1 &&
        reply.data.length === expectedW * expectedH * job.bytesPerPixel;
      if (!geometryOk) {
        this.fail(new Error(`Tile ${reply.tileId} reply does not match its job geometry`));
        return;
      }
      // A terminated worker's last reply can still arrive while the tile is
      // being recomputed elsewhere; count each tile once.
      if (!this.done.has(reply.tileId)) {
        this.done.add(reply.tileId);
        try {
          this.opts.onReply(reply);
          this.opts.onProgress(this.done.size, this.total);
        } catch (e) {
          this.fail(e instanceof Error ? e : new Error(String(e)));
          return;
        }
      }
      if (this.done.size === this.total) {
        this.finish();
        return;
      }
      this.fill(worker);
    };
    const err = (ev: ErrorEvent) => {
      const slot = this.slots.get(worker);
      const job = slot?.job;
      if (job) this.retry(worker, lane, job, ev.message || "Worker error during tiling");
      else this.retire(worker, lane, ev.message || "Worker error during tiling");
    };
    worker.addEventListener("message", msg);
    worker.addEventListener("error", err);
    this.handlers.set(worker, { msg, err });
    this.cleanupFns.push(() => this.detachSlot(worker));
  }

  private startWatchdog() {
    const timeout = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setInterval(() => {
      if (this.settled) return;
      const now = performance.now();
      for (const [worker, slot] of [...this.slots]) {
        if (slot.job && now - slot.assignedAt > timeout) {
          this.retry(worker, this.laneOf(worker), slot.job, "Tile exceeded its compute deadline");
        }
      }
    }, 10_000);
    this.cleanupFns.push(() => clearInterval(timer));
  }
}