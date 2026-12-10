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
import type { WorkerRequest, DiffRequest, DiffReply } from "./protocol";
self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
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
