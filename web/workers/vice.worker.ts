// vice worker: decode is done on main thread (createImageBitmap); heavy math
// runs here. Protocol: {type:"run", pixels, w, h, scale, id} → {type:"done", …},
// or {type:"burst", frames, w, h, scale, id} for multi-frame fusion.
import {
  upscaleBurst,
  upscaleImage,
  upscaleImage16,
  upscaleImageNoisy,
  upscaleImagePsf,
  upscaleTile,
  upscaleTile16,
} from "../lib/engine";
import { computeDiffRgba } from "../lib/diff";
import type { Scale } from "../features/studio/model";

export type DiffRequest = {
  type: "diff";
  id: number;
  input: Uint8ClampedArray;
  iw: number;
  ih: number;
  result: Uint8ClampedArray;
  rw: number;
  rh: number;
};

export type DiffReply = {
  id: number;
  data?: Uint8ClampedArray;
  error?: string;
};

export type RunMsg = {
  type: "run";
  id: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  scale: Scale;
};

export type BurstMsg = {
  type: "burst";
  id: number;
  frames: Uint8ClampedArray<ArrayBuffer>[];
  w: number;
  h: number;
  scale: Scale;
};

export type Run16Msg = {
  type: "run16";
  id: number;
  samples: Uint16Array;
  w: number;
  h: number;
  ch: 1 | 3 | 4;
  scale: Scale;
};

export type RunNoisyMsg = {
  type: "runNoisy";
  id: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  scale: Scale;
  eps: number;
};

/** Opt-in PSF-aware reconstruction; the studio declares the lens softness. */
export type RunPsfMsg = {
  type: "runPsf";
  id: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  w: number;
  h: number;
  scale: 2 | 3 | 4;
  sigma: number;
};

export type Tile16Msg = {
  type: "tile16";
  id: number;
  tileId: number;
  samples: Uint16Array;
  pw: number;
  ph: number;
  ch: 1 | 3 | 4;
  scale: Exclude<Scale, 8>;
  ranges: Float64Array;
  vx0: number;
  vy0: number;
  vx1: number;
  vy1: number;
  px0: number;
  py0: number;
};

export type TileMsg = {
  type: "tile";
  id: number;
  tileId: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  pw: number;
  ph: number;
  scale: Exclude<Scale, 8>;
  ranges: Float64Array;
  vx0: number;
  vy0: number;
  vx1: number;
  vy1: number;
  px0: number;
  py0: number;
  /** Set for the noise-tolerant path; undefined uses the exact-sum entry. */
  eps?: number;
};

self.onmessage = async (
  ev: MessageEvent<
    | RunMsg | Run16Msg | RunNoisyMsg | RunPsfMsg | BurstMsg | TileMsg | Tile16Msg | DiffRequest
  >,
) => {
  const msg = ev.data;
  if (msg.type === "diff") {
    try {
      const d = msg as DiffRequest;
      const data = computeDiffRgba(d.input, d.iw, d.ih, d.result, d.rw, d.rh);
      self.postMessage({ id: d.id, data } satisfies DiffReply, { transfer: [data.buffer] });
    } catch (e) {
      self.postMessage({ id: (msg as DiffRequest).id, error: String(e) } satisfies DiffReply);
    }
    return;
  }
  if (msg.type === "runNoisy") {
    try {
      const r = await upscaleImageNoisy(msg.pixels, msg.w, msg.h, msg.scale, msg.eps);
      self.postMessage(
        { type: "done", id: msg.id, data: r.data, w: r.w, h: r.h, residual: r.residual, ms: r.ms },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type === "runPsf") {
    try {
      const r = await upscaleImagePsf(msg.pixels, msg.w, msg.h, msg.scale, msg.sigma);
      self.postMessage(
        { type: "done", id: msg.id, data: r.data, w: r.w, h: r.h, residual: r.residual, ms: r.ms },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type === "tile16") {
    try {
      const r = await upscaleTile16(
        msg.samples,
        msg.pw,
        msg.ph,
        msg.scale,
        msg.ranges,
        msg.vx0,
        msg.vy0,
        msg.vx1,
        msg.vy1,
        msg.px0,
        msg.py0,
        msg.ch,
      );
      self.postMessage(
        {
          type: "tile16Done",
          id: msg.id,
          tileId: msg.tileId,
          data: r.data,
          validW: r.validW,
          validH: r.validH,
          vx0: msg.vx0,
          vy0: msg.vy0,
          vx1: msg.vx1,
          vy1: msg.vy1,
          residual: r.residual,
        },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type === "run16") {
    try {
      const r = await upscaleImage16(msg.samples, msg.w, msg.h, msg.ch, msg.scale);
      self.postMessage(
        { type: "done16", id: msg.id, data: r.data, w: r.w, h: r.h, residual: r.residual, ms: r.ms },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type === "tile") {
    try {
      const r = await upscaleTile(
        msg.pixels,
        msg.pw,
        msg.ph,
        msg.scale,
        msg.ranges,
        msg.vx0,
        msg.vy0,
        msg.vx1,
        msg.vy1,
        msg.px0,
        msg.py0,
        msg.eps,
      );
      self.postMessage(
        {
          type: "tileDone",
          id: msg.id,
          tileId: msg.tileId,
          data: r.data,
          validW: r.validW,
          validH: r.validH,
          vx0: msg.vx0,
          vy0: msg.vy0,
          vx1: msg.vx1,
          vy1: msg.vy1,
          residual: r.residual,
        },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type === "burst") {
    try {
      const r = await upscaleBurst(msg.frames, msg.w, msg.h, msg.scale);
      self.postMessage(
        { type: "done", id: msg.id, data: r.data, w: r.w, h: r.h, residual: r.residual, ms: r.ms },
        { transfer: [r.data.buffer] },
      );
    } catch (e) {
      self.postMessage({ type: "error", id: msg.id, message: String(e) });
    }
    return;
  }
  if (msg.type !== "run") return;
  try {
    const r = await upscaleImage(msg.pixels, msg.w, msg.h, msg.scale);
    self.postMessage(
      { type: "done", id: msg.id, data: r.data, w: r.w, h: r.h, residual: r.residual, ms: r.ms },
      { transfer: [r.data.buffer] },
    );
  } catch (e) {
    self.postMessage({ type: "error", id: msg.id, message: String(e) });
  }
};
