#!/usr/bin/env node
// Vice photo-fidelity bench: PSNR / edge-PSNR / ringing against the 24-image
// Kodak corpus, run through the shipped WASM build.
//
// Why this exists: run-golden.mjs measures only the exact-sum constraint, so
// every case is Infinity and no fidelity change can ever fail it. This harness
// is the regression gate for what the reconstruction actually looks like.
//
//   node tools/eval/bench-photos.mjs            # gate against photo-baselines.json
//   node tools/eval/bench-photos.mjs --update   # rewrite baselines
//   node tools/eval/bench-photos.mjs --verbose  # per-image rows
//   node tools/eval/bench-photos.mjs --scales 2,3,4,8
//
// Corpus (gitignored, ~15 MB): tools/eval/data/photos/kodimNN.png
//   PowerShell:
//     $d="tools/eval/data/photos"; New-Item -ItemType Directory $d -Force | Out-Null
//     1..24 | % { Invoke-WebRequest ("https://r0k.us/graphics/kodak/kodak/kodim{0:d2}.png" -f $_) -OutFile (Join-Path $d ("kodim{0:d2}.png" -f $_)) }
//   bash:
//     mkdir -p tools/eval/data/photos && for i in $(seq -w 1 24); do curl -fsSL -o tools/eval/data/photos/kodim$i.png https://r0k.us/graphics/kodak/kodak/kodim$i.png; done
//
// Method: LR = s x s box mean of the truth (the operator the engine assumes).
// PSNR is measured on luma Y against the full-resolution truth, so it scores
// fidelity, not consistency. Ringing is the mean overshoot beyond the truth's
// own 3x3 range (levels/pixel).

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { psnr, toY } from "./lib/metrics.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const WASM = path.join(ROOT, "web/public/wasm/core.js");
const CORPUS = path.join(HERE, "data/photos");
const BASELINES = path.join(HERE, "photo-baselines.json");
const TOLERANCE_DB = 0.05;
const MAX_RINGING_GROWTH = 0.15;
// Structural regression bar: 0.002 is far below anything visible, but sits
// above run-to-run noise (the engine is deterministic, so this only catches
// real changes).
const MAX_SSIM_DROP = 0.002;

const argv = process.argv.slice(2);
const UPDATE = argv.includes("--update");
const VERBOSE = argv.includes("--verbose");
const BASELINES_MODE = argv.includes("--baselines");
const scalesArg = argv.indexOf("--scales");
if (scalesArg >= 0 && !/^\d+(,\d+)*$/.test(argv[scalesArg + 1] ?? "")) {
  console.error("--scales needs a comma-separated list, e.g. --scales 2,4");
  process.exit(2);
}
const SCALES = scalesArg >= 0 ? argv[scalesArg + 1].split(",").map(Number) : [2, 4];

function readPNG(file) {
  const buf = fs.readFileSync(file);
  let off = 8, w = 0, h = 0, depth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9];
      if (data[12] !== 0) throw new Error(file + ": interlaced PNG unsupported");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8) throw new Error(file + ": only 8-bit PNG supported");
  const ch = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : -1;
  if (ch < 0) throw new Error(file + ": unsupported color type " + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = new Uint8Array(w * h * ch);
  let prev = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[p++];
    const cur = new Uint8Array(raw.subarray(p, p + stride));
    p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      switch (ft) {
        case 0: break;
        case 1: cur[i] = (cur[i] + a) & 255; break;
        case 2: cur[i] = (cur[i] + b) & 255; break;
        case 3: cur[i] = (cur[i] + ((a + b) >> 1)) & 255; break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          cur[i] = (cur[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
          break;
        }
        default: throw new Error(file + ": bad filter " + ft);
      }
    }
    out.set(cur, y * stride);
    prev = cur;
  }
  return { w, h, ch, data: out };
}


// Top-decile gradient mask, fixed by the truth so runs are comparable.
function edgeBand(truth, w, h) {
  const g = new Float64Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      g[i] = Math.abs(truth[i + 1] - truth[i - 1]) + Math.abs(truth[i + w] - truth[i - w]);
    }
  const cut = Array.from(g).sort((a, b) => b - a)[Math.floor(g.length * 0.1)];
  return (out) => {
    let se = 0, n = 0;
    for (let i = 0; i < g.length; i++)
      if (g[i] >= cut) { const e = out[i] - truth[i]; se += e * e; n++; }
    return n ? 10 * Math.log10(65025 / (se / n)) : NaN;
  };
}

function ringing(out, truth, w, h) {
  let sum = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let lo = 1e9, hi = -1e9;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx));
          const v = truth[yy * w + xx];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      const v = out[y * w + x];
      if (v > hi + 2) sum += v - hi;
      else if (v < lo - 2) sum += lo - v;
    }
  return sum / (w * h);
}

// Structural similarity on luma, 8x8 uniform windows over the whole image,
// computed from summed-area tables so the cost is linear in pixels. PSNR cannot
// see the trade this engine keeps making (sharper edges, more ringing); SSIM
// tracks local structure and contrast, so it makes that trade visible.
function ssim(out, truth, w, h) {
  const n = w * h;
  const sat = (a) => {
    const t = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowAcc = 0;
      for (let x = 0; x < w; x++) {
        rowAcc += a[y * w + x];
        t[(y + 1) * (w + 1) + (x + 1)] = t[y * (w + 1) + (x + 1)] + rowAcc;
      }
    }
    return t;
  };
  const rect = (t, x0, y0, x1, y1) =>
    t[y1 * (w + 1) + x1] - t[y0 * (w + 1) + x1] - t[y1 * (w + 1) + x0] + t[y0 * (w + 1) + x0];

  const a2 = new Float64Array(n), b2 = new Float64Array(n), ab = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    a2[i] = out[i] * out[i];
    b2[i] = truth[i] * truth[i];
    ab[i] = out[i] * truth[i];
  }
  const sa = sat(out), sb = sat(truth), sa2 = sat(a2), sb2 = sat(b2), sab = sat(ab);
  const W = 8;
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let total = 0, count = 0;
  for (let y = 0; y + W <= h; y += W) {
    for (let x = 0; x + W <= w; x += W) {
      const x1 = x + W, y1 = y + W, m = W * W;
      const muA = rect(sa, x, y, x1, y1) / m;
      const muB = rect(sb, x, y, x1, y1) / m;
      const varA = rect(sa2, x, y, x1, y1) / m - muA * muA;
      const varB = rect(sb2, x, y, x1, y1) / m - muB * muB;
      const cov = rect(sab, x, y, x1, y1) / m - muA * muB;
      total += ((2 * muA * muB + C1) * (2 * cov + C2)) /
        ((muA * muA + muB * muB + C1) * (varA + varB + C2));
      count++;
    }
  }
  return count ? total / count : NaN;
}

function boxDown(src, w, h, s, ch) {
  const lw = (w / s) | 0, lh = (h / s) | 0, out = new Float64Array(lw * lh * ch);
  for (let y = 0; y < lh; y++)
    for (let x = 0; x < lw; x++)
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        for (let dy = 0; dy < s; dy++)
          for (let dx = 0; dx < s; dx++) acc += src[((y * s + dy) * w + x * s + dx) * ch + c];
        out[(y * lw + x) * ch + c] = acc / (s * s);
      }
  return { d: out, w: lw, h: lh };
}

// --- fixed-kernel baselines (report only) -------------------------------
// Same kernels, mirror edges and per-pixel weight normalisation as
// core/src/kernels.cpp, so a baseline differs from the engine only in how
// the samples between grid points are chosen. Each baseline is quantised
// s x s at a time under the same exact-sum contract, otherwise the comparison
// would confound reconstruction quality with the quantiser.
function sinc(x) { if (x === 0) return 1; const px = Math.PI * x; return Math.sin(px) / px; }
const lanczos3W = (x) => (Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0);
function bicubicW(x) {
  const ax = Math.abs(x), a = -0.5;
  if (ax < 1) return (a + 2) * ax * ax * ax - (a + 3) * ax * ax + 1;
  if (ax < 2) return a * ax * ax * ax - 5 * a * ax * ax + 8 * a * ax - 4 * a;
  return 0;
}
function mitchellW(x) {
  const ax = Math.abs(x), B = 1 / 3, C = 1 / 3;
  if (ax < 1) return ((12 - 9 * B - 6 * C) * ax ** 3 + (-18 + 12 * B + 6 * C) * ax * ax + (6 - 2 * B)) / 6;
  if (ax < 2) return ((-B - 6 * C) * ax ** 3 + (6 * B + 30 * C) * ax * ax + (-12 * B - 48 * C) * ax + (8 * B + 24 * C)) / 6;
  return 0;
}
const mirror = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);

function resample(src, w, h, s, radius, wf) {
  const ow = w * s, oh = h * s;
  const out = new Float64Array(ow * oh), tmp = new Float64Array(ow * h);
  const taps = (c, n) => {
    const lo = Math.floor(c - radius) + 1, hi = Math.ceil(c + radius) - 1;
    const list = []; let sum = 0;
    for (let i = lo; i <= hi; i++) { const t = wf(c - i); if (t !== 0) { list.push([i, t]); sum += t; } }
    return sum === 0 ? [] : list.map(([i, t]) => [mirror(i, n), t / sum]);
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < ow; x++) {
      const ts = taps((x + 0.5) / s - 0.5, w);
      let acc = 0;
      for (const [ix, t] of ts) acc += src[y * w + ix] * t;
      tmp[y * ow + x] = acc;
    }
  for (let y = 0; y < oh; y++) {
    const ts = taps((y + 0.5) / s - 0.5, h);
    for (let x = 0; x < ow; x++) {
      let acc = 0;
      for (const [iy, t] of ts) acc += tmp[iy * ow + x] * t;
      out[y * ow + x] = acc;
    }
  }
  return out;
}

// Same integer-exact rule as api.cpp's quantize_exact.
function quantizePlane(f, w, h, s, target) {
  const ow = w * s, oh = h * s, out = new Uint8Array(ow * oh);
  const n = s * s;
  for (let by = 0; by < h; by++)
    for (let bx = 0; bx < w; bx++) {
      const vals = new Array(n), frac = new Array(n);
      for (let dy = 0; dy < s; dy++)
        for (let dx = 0; dx < s; dx++) {
          const i = dy * s + dx;
          const c = Math.max(0, Math.min(255, f[(by * s + dy) * ow + bx * s + dx]));
          vals[i] = Math.floor(c + 0.5);
          frac[i] = c - vals[i];
        }
      let sum = 0;
      for (let i = 0; i < n; i++) sum += vals[i];
      let err = Math.round(s * s * target[by * w + bx]) - sum;
      while (err !== 0) {
        let best = -1;
        if (err > 0) { let bf = -1e9; for (let i = 0; i < n; i++) if (vals[i] < 255 && frac[i] > bf) { bf = frac[i]; best = i; } if (best < 0) break; vals[best]++; frac[best] -= 1; err--; }
        else { let bf = 1e9; for (let i = 0; i < n; i++) if (vals[i] > 0 && frac[i] < bf) { bf = frac[i]; best = i; } if (best < 0) break; vals[best]--; frac[best] += 1; err++; }
      }
      for (let dy = 0; dy < s; dy++)
        for (let dx = 0; dx < s; dx++) out[(by * s + dy) * ow + bx * s + dx] = vals[dy * s + dx];
    }
  return out;
}

const KERNELS = [
  ["lanczos3", 3, lanczos3W],
  ["bicubic", 2, bicubicW],
  ["mitchell", 2, mitchellW],
];

function runKernel(radius, wf, bytes, lw, lh, s, ch) {
  const ow = lw * s, oh = lh * s;
  const out = new Uint8Array(ow * oh * ch);
  for (let c = 0; c < ch; c++) {
    const plane = new Float64Array(lw * lh), target = new Uint8Array(lw * lh);
    for (let i = 0; i < lw * lh; i++) { target[i] = bytes[i * ch + c]; plane[i] = target[i]; }
    const up = resample(plane, lw, lh, s, radius, wf);
    const q = quantizePlane(up, lw, lh, s, target);
    for (let i = 0; i < ow * oh; i++) out[i * ch + c] = q[i];
  }
  return out;
}

const mod = await import(pathToFileURL(WASM).href);
const core = await mod.default();
const ABI = core._vice_abi_version();
if (ABI !== 10) { console.error("WASM ABI mismatch: " + ABI + " (want 10)"); process.exit(1); }

function upscale(bytes, lw, lh, ch, s) {
  const ow = lw * s, oh = lh * s;
  const pin = core._malloc(bytes.length), pout = core._malloc(ow * oh * ch);
  if (!pin || !pout) throw new Error("WASM OOM");
  core.HEAPU8.set(bytes, pin);
  const rc = s === 8 ? core._vice_upscale_progressive(pin, lw, lh, ch, s, pout)
                     : core._vice_upscale(pin, lw, lh, ch, s, pout);
  const residual = core._vice_last_residual();
  if (rc !== 0) { core._free(pin); core._free(pout); throw new Error("vice_upscale rc=" + rc); }
  const out = Uint8Array.from(core.HEAPU8.subarray(pout, pout + ow * oh * ch));
  core._free(pin); core._free(pout);
  return { out, residual, ow, oh };
}

if (!fs.existsSync(CORPUS) || fs.readdirSync(CORPUS).filter((f) => f.endsWith(".png")).length === 0) {
  console.error("No corpus found at " + path.relative(ROOT, CORPUS));
  console.error("Download it first (see the header of this file) — 24 Kodak PNGs, ~15 MB.");
  process.exit(1);
}

const files = fs.readdirSync(CORPUS).filter((f) => f.endsWith(".png")).sort();
const results = {};
const t0 = Date.now();
let checked = 0;

for (const file of files) {
  const img = readPNG(path.join(CORPUS, file));
  const { w, h, ch } = img;
  const truth = toY(img.data, ch);
  const band = edgeBand(truth, w, h);
  for (const s of SCALES) {
    if (w % s || h % s) continue;
    const lr = boxDown(img.data, w, h, s, ch);
    const bytes = Uint8Array.from(lr.d, (x) => Math.max(0, Math.min(255, Math.round(x))));
    const r = upscale(bytes, lr.w, lr.h, ch, s);
    const y = toY(r.out, ch);
    const key = file.replace(/\.png$/, "") + "@" + s + "x";
    // Exact-sum contract must hold on every case, or nothing else means much.
    let sumErr = 0;
    for (let by = 0; by < lr.h; by++)
      for (let bx = 0; bx < lr.w; bx++)
        for (let c = 0; c < ch; c++) {
          let acc = 0;
          for (let dy = 0; dy < s; dy++)
            for (let dx = 0; dx < s; dx++)
              acc += r.out[((by * s + dy) * r.ow + bx * s + dx) * ch + c];
          sumErr = Math.max(sumErr, Math.abs(acc - s * s * bytes[(by * lr.w + bx) * ch + c]));
        }
    let kernels = null;
    if (BASELINES_MODE) {
      kernels = {};
      for (const [name, radius, wf] of KERNELS) {
        const kp = runKernel(radius, wf, bytes, lr.w, lr.h, s, ch);
        kernels[name] = psnr(toY(kp, ch), truth);
      }
    }
    results[key] = {
      kernels,
      psnr: psnr(y, truth),
      edgePsnr: band(y),
      ringing: ringing(y, truth, w, h),
      ssim: ssim(y, truth, w, h),
      residual: r.residual,
      sumError: sumErr,
    };
    checked++;
    if (VERBOSE) {
      const q = results[key];
      console.log("  " + key.padEnd(16) + " psnr " + (q.psnr === Infinity ? "inf" : q.psnr.toFixed(2)) +
        "  edge " + q.edgePsnr.toFixed(2) + "  ring " + q.ringing.toFixed(3) +
        "  ssim " + q.ssim.toFixed(4) + "  res " + q.residual.toExponential(1) + "  sumErr " + q.sumError);
    }
  }
}

const mean = (f) => {
  const vals = Object.values(results).map(f).filter((v) => Number.isFinite(v));
  return vals.reduce((a, b) => a + b, 0) / vals.length;
};
const summary = {
  cases: checked,
  psnr: mean((r) => r.psnr),
  edgePsnr: mean((r) => r.edgePsnr),
  ringing: mean((r) => r.ringing),
  ssim: mean((r) => r.ssim),
};
if (BASELINES_MODE) {
  const byScale = {};
  for (const [key, r] of Object.entries(results)) {
    if (!r.kernels) continue;
    const sc = key.split("@")[1];
    (byScale[sc] ||= []).push(r);
  }
  console.log("\nengine vs fixed kernels (same exact-sum quantisation, same test set):");
  console.log("  scale   engine   lanczos3   bicubic   mitchell");
  for (const [sc, rows] of Object.entries(byScale).sort()) {
    const avg = (f) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
    const eng = avg((r) => r.psnr);
    const d = (name) => {
      const v = avg((r) => r.kernels[name]);
      return v.toFixed(2) + " (" + (v - eng >= 0 ? "+" : "") + (v - eng).toFixed(2) + ")";
    };
    console.log("  " + sc.padEnd(6) + " " + eng.toFixed(2) + "   " +
      d("lanczos3").padEnd(11) + " " + d("bicubic").padEnd(11) + " " + d("mitchell"));
  }
}

const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log("\ncorpus: " + files.length + " images, " + checked + " cases, scales " + SCALES.join("/") + "x, " + secs + "s");
console.log("mean PSNR " + summary.psnr.toFixed(3) + " dB | edge " + summary.edgePsnr.toFixed(3) +
  " dB | ringing " + summary.ringing.toFixed(3) + " levels/px | SSIM " + summary.ssim.toFixed(4));

if (UPDATE) {
  // Merge instead of overwrite: `--update --scales 2` must not delete the
  // 4x baselines it never measured.
  const prev = fs.existsSync(BASELINES)
    ? JSON.parse(fs.readFileSync(BASELINES, "utf8"))
    : { cases: {} };
  const merged = {
    tolerance: TOLERANCE_DB,
    scales: SCALES,
    cases: { ...prev.cases, ...results },
  };
  fs.writeFileSync(BASELINES, JSON.stringify(merged, null, 2) + "\n");
  const kept = Object.keys(prev.cases ?? {}).filter((k) => !(k in results));
  console.log(
    "baselines written: " + path.relative(ROOT, BASELINES) +
      (kept.length ? " (kept " + kept.length + " unmeasured case(s))" : ""),
  );
  process.exit(0);
}

if (!fs.existsSync(BASELINES)) {
  console.error("no baselines yet — run with --update");
  process.exit(1);
}
const base = JSON.parse(fs.readFileSync(BASELINES, "utf8"));
let failures = 0;
// A tolerance change is a deliberate policy change: comparing new numbers to
// old baselines under a silently different bar is not a measurement.
if (base.tolerance !== undefined && base.tolerance !== TOLERANCE_DB) {
  console.log("FAIL baseline tolerance " + base.tolerance + " != current " + TOLERANCE_DB + " - re-baseline deliberately");
  failures++;
}
for (const [key, got] of Object.entries(results)) {
  const want = base.cases[key];
  if (!want) {
    // A partial corpus or a different scale set must not leave the gate green
    // while checking less than it claims.
    console.log("FAIL " + key + " (no baseline - run --update)");
    failures++;
    continue;
  }
  const dP = got.psnr - want.psnr;
  const dR = got.ringing - want.ringing;
  const dS = want.ssim === undefined ? 0 : got.ssim - want.ssim;
  const fail =
    dP < -TOLERANCE_DB || dR > MAX_RINGING_GROWTH || got.sumError !== 0 || dS < -MAX_SSIM_DROP;
  if (fail) {
    failures++;
    console.log("FAIL " + key + "  dPSNR " + dP.toFixed(3) + "  dSSIM " + dS.toFixed(4) +
      "  dRing " + dR.toFixed(3) + "  sumErr " + got.sumError);
  }
}
for (const key of Object.keys(base.cases)) {
  if (!(key in results)) {
    console.log("FAIL MISSING " + key + " (baselined but not measured this run)");
    failures++;
  }
}
console.log(failures ? failures + " case(s) regressed" : "all " + checked + " cases within tolerance");
process.exit(failures ? 1 : 0);