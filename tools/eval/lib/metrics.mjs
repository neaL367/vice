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
