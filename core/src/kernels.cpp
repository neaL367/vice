#include "kernels.h"
#include <algorithm>
#include <cmath>
#include <stdexcept>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

namespace vice {

namespace {
// Experiment-only: Kaiser window needs the modified Bessel I0. A short power
// series is exact enough for beta <= 8 and is deterministic on every platform.
double bessel_i0(double x) {
  double sum = 1.0, term = 1.0;
  const double half = x * 0.5;
  for (int k = 1; k <= 40; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < 1e-17 * sum) break;
  }
  return sum;
}

double sinc(double x) {
  if (x == 0.0) return 1.0;
  const double px = M_PI * x;
  return std::sin(px) / px;
}
// Whole-sample-symmetric mirror, total for every i and every n >= 1.
//
// The old two-branch form only folded once: for a width-2 image and Lanczos-3
// support it could return -1 or 3, i.e. an out-of-bounds tap index, and a
// width-1 image sent every negative tap to a positive index. Reducing modulo
// the mirror period first makes repeated folds exact, and n == 1 maps to the
// only valid index instead of arithmetic that assumes n >= 2.
int edge_idx(int i, int n) {
  if (n <= 1) return 0;
  const int period = 2 * n - 2;
  i %= period;
  if (i < 0) i += period;
  if (i >= n) i = period - i;
  return i;
}
}  // namespace

double kernel_weight(Kernel k, double x) {
  const double ax = std::fabs(x);
  switch (k) {
    case Kernel::Nearest:
      return ax < 0.5 ? 1.0 : 0.0;
    case Kernel::Bilinear:
      return ax < 1.0 ? 1.0 - ax : 0.0;
    case Kernel::Bicubic: {
      constexpr double a = -0.5;  // Catmull-Rom
      if (ax < 1.0) return (a + 2.0) * ax * ax * ax - (a + 3.0) * ax * ax + 1.0;
      if (ax < 2.0) return a * ax * ax * ax - 5.0 * a * ax * ax + 8.0 * a * ax - 4.0 * a;
      return 0.0;
    }
    case Kernel::Mitchell: {
      constexpr double B = 1.0 / 3.0, C = 1.0 / 3.0;
      if (ax < 1.0)
        return ((12.0 - 9.0 * B - 6.0 * C) * ax * ax * ax + (-18.0 + 12.0 * B + 6.0 * C) * ax * ax +
                (6.0 - 2.0 * B)) / 6.0;
      if (ax < 2.0)
        return ((-B - 6.0 * C) * ax * ax * ax + (6.0 * B + 30.0 * C) * ax * ax +
                (-12.0 * B - 48.0 * C) * ax + (8.0 * B + 24.0 * C)) / 6.0;
      return 0.0;
    }
    case Kernel::Lanczos2:
      return ax < 2.0 ? sinc(x) * sinc(x / 2.0) : 0.0;
    case Kernel::Lanczos3:
      return ax < 3.0 ? sinc(x) * sinc(x / 3.0) : 0.0;
    case Kernel::Lanczos4:
      return ax < 4.0 ? sinc(x) * sinc(x / 4.0) : 0.0;
    case Kernel::Kaiser: {
      if (ax >= 4.0) return 0.0;
#ifndef VICE_KAISER_BETA
#define VICE_KAISER_BETA 6.0
#endif
      constexpr double beta = VICE_KAISER_BETA;
      const double z = std::sqrt(std::max(0.0, 1.0 - (x / 4.0) * (x / 4.0)));
      return sinc(x) * bessel_i0(beta * z) / bessel_i0(beta);
    }
  }
  return 0.0;
}

double kernel_radius(Kernel k) {
  switch (k) {
    case Kernel::Nearest:
      return 0.5;
    case Kernel::Bilinear:
      return 1.0;
    case Kernel::Bicubic:
    case Kernel::Mitchell:
    case Kernel::Lanczos2:
      return 2.0;
    case Kernel::Lanczos3:
      return 3.0;
    case Kernel::Lanczos4:
    case Kernel::Kaiser:
      return 4.0;
  }
  return 1.0;
}

UpsamplePlan make_upsample_plan(int w, int h, int s, Kernel k) {
  const double r = kernel_radius(k);
  const int ow = w * s, oh = h * s;
  UpsamplePlan plan;
  plan.w = w;
  plan.h = h;
  plan.s = s;
  plan.k = k;
  plan.ow = ow;
  plan.oh = oh;

  // Translation-invariant sample geometry: c = base + frac, where base = o/s
  // and frac depends only on o mod s. Distances c − ix are evaluated as
  // frac − off (off = ix − base), so shifting the plane origin by an integer LR
  // pixel leaves the rounded weights unchanged. Computing (o + 0.5)/s − 0.5
  // and subtracting ix was origin-dependent at the ulp level for scale 3
  // (division by 3 is inexact), which made tiled 3× output differ from a
  // whole-image run by one level even with a full halo. Scales 2/4 divide
  // exactly, so their taps are bit-identical to the old expression.
  auto build_spans = [&](int n, int on, std::vector<FilterSpan>& spans) {
    spans.resize(on);
    for (int o = 0; o < on; o++) {
      const int base = o / s;
      const double frac = ((o - base * s) + 0.5) / s - 0.5;
      const int min_off = static_cast<int>(std::floor(frac - r)) + 1;
      const int max_off = static_cast<int>(std::ceil(frac + r)) - 1;
      double wsum = 0.0;
      for (int off = min_off; off <= max_off; off++) {
        const double wt = kernel_weight(k, frac - off);
        if (wt != 0.0) wsum += wt;
      }
      auto& span = spans[o];
      span.count = 0;
      if (wsum == 0.0) continue;
      for (int off = min_off; off <= max_off; off++) {
        const double wt = kernel_weight(k, frac - off);
        if (wt == 0.0) continue;
        if (span.count >= kMaxFilterTaps)
          throw std::overflow_error("kernel support exceeds FilterSpan capacity");
        span.taps[span.count++] = {edge_idx(base + off, n), wt / wsum};
      }
    }
  };
  build_spans(w, ow, plan.h_spans);
  build_spans(h, oh, plan.v_spans);
  return plan;
}

void upsample_apply(const UpsamplePlan& plan, const std::vector<double>& src,
                    std::vector<double>& out, std::vector<double>& horiz_buf) {
  const int w = plan.w, h = plan.h;
  const int ow = plan.ow, oh = plan.oh;
  if (horiz_buf.size() < (size_t)ow * h) horiz_buf.resize((size_t)ow * h);
  if (out.size() < (size_t)ow * oh) out.resize((size_t)ow * oh);

  for (int y = 0; y < h; y++) {
    const size_t row_in = (size_t)y * w;
    const size_t row_out = (size_t)y * ow;
    for (int ox = 0; ox < ow; ox++) {
      const auto& span = plan.h_spans[ox];
      double acc = 0.0;
      for (int t = 0; t < span.count; t++) {
        acc += src[row_in + span.taps[t].idx] * span.taps[t].wt;
      }
      horiz_buf[row_out + ox] = acc;
    }
  }

  for (int oy = 0; oy < oh; oy++) {
    const auto& span = plan.v_spans[oy];
    const size_t row_out = (size_t)oy * ow;
    int x = 0;
#if defined(__wasm_simd128__)
    // Vectorise across output columns: every lane walks the same tap list in
    // the same order with the same weights, so the accumulation and its
    // rounding are unchanged. Source rows are contiguous at this stage, so
    // this is a pair of aligned-enough loads and a multiply-add per tap.
    for (; x + 2 <= ow; x += 2) {
      v128_t acc = wasm_f64x2_splat(0.0);
      for (int t = 0; t < span.count; t++) {
        const double* src = horiz_buf.data() + (size_t)span.taps[t].idx * ow + x;
        acc = wasm_f64x2_add(
            acc, wasm_f64x2_mul(wasm_v128_load(src), wasm_f64x2_splat(span.taps[t].wt)));
      }
      wasm_v128_store(out.data() + row_out + x, acc);
    }
#endif
    for (; x < ow; x++) {
      double acc = 0.0;
      for (int t = 0; t < span.count; t++) {
        acc += horiz_buf[(size_t)span.taps[t].idx * ow + x] * span.taps[t].wt;
      }
      out[row_out + x] = acc;
    }
  }
}

std::vector<double> upsample(const std::vector<double>& src, int w, int h, int s, Kernel k) {
  UpsamplePlan plan = make_upsample_plan(w, h, s, k);
  std::vector<double> out(static_cast<size_t>(plan.ow) * plan.oh);
  std::vector<double> horiz(static_cast<size_t>(plan.ow) * h);
  upsample_apply(plan, src, out, horiz);
  return out;
}

void shift_image(const std::vector<double>& src, int w, int h, double dx, double dy,
                 std::vector<double>& out) {
  // NaN defeats both clamps (std::max(0, NaN) is 0), which used to collapse the
  // whole plane to src[0] and look like a successful shift.
  if (!std::isfinite(dx) || !std::isfinite(dy))
    throw std::invalid_argument("shift_image: non-finite shift");
  if (w <= 0 || h <= 0 || src.size() < static_cast<size_t>(w) * h)
    throw std::invalid_argument("shift_image: plane smaller than its geometry");
  if (out.size() != static_cast<size_t>(w) * h) out.resize(static_cast<size_t>(w) * h);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      const double sx = std::min((double)w - 1.0, std::max(0.0, (double)x - dx));
      const double sy = std::min((double)h - 1.0, std::max(0.0, (double)y - dy));
      const int x0 = (int)std::floor(sx);
      const int y0 = (int)std::floor(sy);
      const double fx = sx - x0;
      const double fy = sy - y0;
      const int x1 = std::min(w - 1, x0 + 1);
      const int y1 = std::min(h - 1, y0 + 1);
      out[(size_t)y * w + x] = src[(size_t)y0 * w + x0] * (1 - fx) * (1 - fy) +
                               src[(size_t)y0 * w + x1] * fx * (1 - fy) +
                               src[(size_t)y1 * w + x0] * (1 - fx) * fy +
                               src[(size_t)y1 * w + x1] * fx * fy;
    }
  }
}

std::vector<double> shift_image(const std::vector<double>& src, int w, int h, double dx, double dy) {
  std::vector<double> out(static_cast<size_t>(w) * h, 0.0);
  shift_image(src, w, h, dx, dy, out);
  return out;
}

}  // namespace vice
