#include "kernels.h"
#include <cmath>
#include <stdexcept>

namespace vice {

namespace {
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

  plan.h_spans.resize(ow);
  for (int ox = 0; ox < ow; ox++) {
    const double c = (ox + 0.5) / s - 0.5;
    double wsum = 0.0;
    const int min_ix = (int)std::floor(c - r) + 1;
    const int max_ix = (int)std::ceil(c + r) - 1;
    for (int ix = min_ix; ix <= max_ix; ix++) {
      const double wt = kernel_weight(k, c - ix);
      if (wt != 0.0) wsum += wt;
    }
    auto& span = plan.h_spans[ox];
    span.count = 0;
    if (wsum != 0.0) {
      for (int ix = min_ix; ix <= max_ix; ix++) {
        const double wt = kernel_weight(k, c - ix);
        if (wt == 0.0) continue;
        if (span.count >= kMaxFilterTaps)
          throw std::overflow_error("kernel support exceeds FilterSpan capacity");
        span.taps[span.count++] = {edge_idx(ix, w), wt / wsum};
      }
    }
  }

  plan.v_spans.resize(oh);
  for (int oy = 0; oy < oh; oy++) {
    const double c = (oy + 0.5) / s - 0.5;
    double wsum = 0.0;
    const int min_iy = (int)std::floor(c - r) + 1;
    const int max_iy = (int)std::ceil(c + r) - 1;
    for (int iy = min_iy; iy <= max_iy; iy++) {
      const double wt = kernel_weight(k, c - iy);
      if (wt != 0.0) wsum += wt;
    }
    auto& span = plan.v_spans[oy];
    span.count = 0;
    if (wsum != 0.0) {
      for (int iy = min_iy; iy <= max_iy; iy++) {
        const double wt = kernel_weight(k, c - iy);
        if (wt == 0.0) continue;
        if (span.count >= kMaxFilterTaps)
          throw std::overflow_error("kernel support exceeds FilterSpan capacity");
        span.taps[span.count++] = {edge_idx(iy, h), wt / wsum};
      }
    }
  }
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
    for (int x = 0; x < ow; x++) {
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
