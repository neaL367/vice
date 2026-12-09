// Shared scoring helpers for the eval benches.
//
// bench-photos.mjs and check-noise.mjs each carried byte-identical copies of
// toY() and psnr(). Two copies of a metric is a measurement hazard: a change to
// one silently makes the two benches report numbers on different scales, and
// every table in README/REPORT was produced by these functions.

/** Luma plane (BT.601 weights) from interleaved samples. */
export function toY(d, ch) {
  const n = d.length / ch;
  const y = new Float64Array(n);
  if (ch === 1) {
    for (let i = 0; i < n; i++) y[i] = d[i];
    return y;
  }
  for (let i = 0; i < n; i++)
    y[i] = 0.299 * d[i * ch] + 0.587 * d[i * ch + 1] + 0.114 * d[i * ch + 2];
  return y;
}

/** PSNR in dB on 8-bit levels (peak 255). Infinity for identical input. */
export function psnr(a, b) {
  let se = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    se += d * d;
  }
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255) / (se / a.length));
}

/** PSNR for 16-bit samples, i.e. the same expression with peak 65535. */
export function psnr16(a, b) {
  let se = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    se += d * d;
  }
  return se === 0 ? Infinity : 10 * Math.log10((65535 * 65535) / (se / a.length));
}

/** PSNR over every interleaved sample (RGB/RGBA); peak stays 255. */
export function psnrRgb(a, b) {
  return psnr(a, b);
}

/** Cb/Cr planes (BT.601, 0..255) from interleaved RGB. */
export function toChroma(d, ch) {
  if (ch < 3) throw new Error("toChroma needs at least 3 channels");
  const n = d.length / ch;
  const out = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    const r = d[i * ch], g = d[i * ch + 1], b = d[i * ch + 2];
    out[i * 2] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
    out[i * 2 + 1] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
  }
  return out;
}

/** PSNR over both chroma planes. */
export function psnrChroma(a, b, ch) {
  return psnr(toChroma(a, ch), toChroma(b, ch));
}

// Top-decile gradient mask, fixed by the truth so runs stay comparable.
export function edgeBand(truth, w, h) {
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
      if (g[i] >= cut) {
        const e = out[i] - truth[i];
        se += e * e;
        n++;
      }
    return n ? 10 * Math.log10(65025 / (se / n)) : NaN;
  };
}

/** Mean overshoot beyond the truth's own 3×3 range, levels/pixel. */
export function ringing(out, truth, w, h) {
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

// Structural similarity, 8x8 uniform windows over the whole plane, computed
// from summed-area tables so the cost is linear in pixels. PSNR cannot see the
// trade this engine keeps making (sharper edges, more ringing); SSIM tracks
// local structure and contrast, so it makes that trade visible.
export function ssim(out, truth, w, h) {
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

function down2(a, w, h) {
  const ow = w >> 1, oh = h >> 1, out = new Float64Array(ow * oh);
  for (let y = 0; y < oh; y++)
    for (let x = 0; x < ow; x++)
      out[y * ow + x] =
        (a[(2 * y) * w + 2 * x] + a[(2 * y) * w + 2 * x + 1] +
         a[(2 * y + 1) * w + 2 * x] + a[(2 * y + 1) * w + 2 * x + 1]) * 0.25;
  return { data: out, w: ow, h: oh };
}

/** Multi-scale SSIM (5 scales, standard weights) on luma. */
export function msSsim(out, truth, w, h) {
  const weights = [0.0448, 0.2856, 0.3001, 0.2363, 0.1333];
  let a = out, b = truth, ww = w, hh = h, score = 1;
  for (let i = 0; i < weights.length; i++) {
    if (ww < 8 || hh < 8) break;
    const s = ssim(a, b, ww, hh);
    score *= Math.max(0, Number.isFinite(s) ? s : 1) ** weights[i];
    if (i === weights.length - 1) break;
    const da = down2(a, ww, hh), db = down2(b, ww, hh);
    a = da.data; b = db.data; ww = da.w; hh = da.h;
  }
  return score;
}

/**
 * Banding proxy: mean |second difference| of the output in the flattest half of
 * the truth (low gradient), levels. Steps between nearby plateaus — the visible
 * form of banding — raise it; fine texture in the mask is excluded. Deterministic
 * and report-only until a baseline is deliberately accepted.
 */
export function bandingScore(out, truth, w, h) {
  const n = w * h;
  const grad = new Float64Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : x, xp = x < w - 1 ? x + 1 : x;
      const ym = y > 0 ? y - 1 : y, yp = y < h - 1 ? y + 1 : y;
      grad[y * w + x] =
        Math.abs(truth[y * w + xp] - truth[y * w + xm]) +
        Math.abs(truth[yp * w + x] - truth[ym * w + x]);
    }
  const sorted = Array.from(grad).sort((a, b) => a - b);
  const cut = sorted[Math.floor(sorted.length * 0.5)];
  let sum = 0, count = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (grad[i] > cut) continue;
      const lx = out[i - 1] - 2 * out[i] + out[i + 1];
      const ly = out[i - w] - 2 * out[i] + out[i + w];
      sum += Math.abs(lx) + Math.abs(ly);
      count++;
    }
  return count ? sum / count : 0;
}

// --- CIEDE2000 on 8-bit sRGB ------------------------------------------------

function srgbToLab(r8, g8, b8) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r8), G = lin(g8), B = lin(b8);
  const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const Y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
  const Z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE2000Lab(lab1, lab2) {
  const [L1, a1, b1] = lab1, [L2, a2, b2] = lab2;
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = C1p === 0 ? 0 : (Math.atan2(b1, a1p) * deg + 360) % 360;
  const h2p = C2p === 0 ? 0 : (Math.atan2(b2, a2p) * deg + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);
  const Lbar = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) > 180) hbarp += h1p + h2p < 360 ? 360 : -360;
    hbarp /= 2;
  }
  const T = 1 - 0.17 * Math.cos((hbarp - 30) * rad) +
    0.24 * Math.cos(2 * hbarp * rad) + 0.32 * Math.cos((3 * hbarp + 6) * rad) -
    0.20 * Math.cos((4 * hbarp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const Cbarp7 = Cbarp ** 7;
  const Rc = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbar - 50) ** 2) / Math.sqrt(20 + (Lbar - 50) ** 2);
  const Sc = 1 + 0.045 * Cbarp;
  const Sh = 1 + 0.015 * Cbarp * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt(
    (dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 +
      Rt * (dCp / Sc) * (dHp / Sh),
  );
}

/** Mean CIEDE2000 over interleaved RGB samples. */
export function deltaE2000(out, truth, ch) {
  if (ch < 3) return NaN;
  const n = out.length / ch;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const o = i * ch, t = i * ch;
    sum += deltaE2000Lab(
      srgbToLab(out[o], out[o + 1], out[o + 2]),
      srgbToLab(truth[t], truth[t + 1], truth[t + 2]),
    );
  }
  return sum / n;
}
