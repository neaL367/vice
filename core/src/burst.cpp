#include "burst.h"
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>
#include "forward.h"
#include "ibp.h"
#include "kernels.h"

namespace vice {

namespace {
double ssd_field(const std::vector<double>& a, const std::vector<double>& b) {
  double s = 0.0;
  for (size_t i = 0; i < a.size(); i++) {
    const double d = a[i] - b[i];
    s += d * d;
  }
  return s;
}

std::vector<double> gradient_magnitude(const std::vector<double>& src, int w, int h) {
  std::vector<double> out(static_cast<size_t>(w) * h, 0.0);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      const double xm = x > 0 ? src[(size_t)y * w + x - 1] : src[(size_t)y * w + x];
      const double xp = x < w - 1 ? src[(size_t)y * w + x + 1] : src[(size_t)y * w + x];
      const double ym = y > 0 ? src[(size_t)(y - 1) * w + x] : src[(size_t)y * w + x];
      const double yp = y < h - 1 ? src[(size_t)(y + 1) * w + x] : src[(size_t)y * w + x];
      out[(size_t)y * w + x] = std::fabs(xp - xm) + std::fabs(yp - ym);
    }
  }
  return out;
}
}  // namespace

ShiftEst estimate_shift(const std::vector<double>& ref, const std::vector<double>& mov, int w, int h) {
  const auto R = gradient_magnitude(ref, w, h);
  const auto M = gradient_magnitude(mov, w, h);
  std::vector<double> shifted(static_cast<size_t>(w) * h);
  const auto at = [&](double dx, double dy) {
    shift_image(M, w, h, dx, dy, shifted);
    return ssd_field(R, shifted);
  };
  double bx = 0.0, by = 0.0, best = std::numeric_limits<double>::infinity();
  for (double dy = -1.0; dy <= 1.001; dy += 0.5)
    for (double dx = -1.0; dx <= 1.001; dx += 0.5) {
      const double s = at(dx, dy);
      if (s < best) {
        best = s;
        bx = dx;
        by = dy;
      }
    }
  double mx = bx, my = by;
  best = std::numeric_limits<double>::infinity();
  for (double dy = -0.5; dy <= 0.50001; dy += 0.5)
    for (double dx = -0.5; dx <= 0.50001; dx += 0.5) {
      const double s = at(bx + dx, by + dy);
      if (s < best) {
        best = s;
        mx = bx + dx;
        my = by + dy;
      }
    }
  best = std::numeric_limits<double>::infinity();
  double second = std::numeric_limits<double>::infinity();
  double fx = mx, fy = my;
  for (double dy = -0.25; dy <= 0.25001; dy += 0.25)
    for (double dx = -0.25; dx <= 0.25001; dx += 0.25) {
      if (dx == 0.0 && dy == 0.0) continue;
      const double s = at(mx + dx, my + dy);
      if (s < best) {
        second = best;
        best = s;
        fx = mx + dx;
        fy = my + dy;
      } else if (s < second) {
        second = s;
      }
    }
  const double mid = at(mx, my);
  if (mid < best) {
    second = best;
    best = mid;
    fx = mx;
    fy = my;
  } else if (mid < second) {
    second = mid;
  }
  double conf = 0.0;
  if (second != std::numeric_limits<double>::infinity() && second > 0.0 && std::fabs(fx) <= 1.5 &&
      std::fabs(fy) <= 1.5)
    conf = 1.0 - best / second;
  return {-fx, -fy, conf};
}

BurstRegistration estimate_registration(const std::vector<std::vector<double>>& frames, int lw,
                                        int lh, int s, double min_confidence) {
  if (frames.empty()) throw std::invalid_argument("need at least one frame");
  if (lw <= 0 || lh <= 0) throw std::invalid_argument("bad dims");
  for (const auto& f : frames)
    if (f.size() != (size_t)lw * lh) throw std::invalid_argument("frame size mismatch");
  const auto& ref = frames[0];
  BurstRegistration out;
  out.estimated = true;
  out.shifts.push_back({0.0, 0.0, 1.0});
  for (size_t k = 1; k < frames.size(); k++)
    out.shifts.push_back(estimate_shift(ref, frames[k], lw, lh));
  const std::vector<ShiftEst>& reg = out.shifts;

  out.keep = {0};
  for (size_t k = 1; k < frames.size(); k++)
    if (reg[k].confidence >= min_confidence) out.keep.push_back((int)k);
  if (out.keep.size() >= 2) {
    double maxShift = 0.0, diff = 0.0;
    for (int k : out.keep) maxShift = std::max(maxShift, std::fabs(reg[k].dx) + std::fabs(reg[k].dy));
    // The aliasing trap averages over the KEPT frames only: a rejected frame
    // must not be able to disable fusion (it used to loop over all frames).
    for (int k : out.keep) {
      if (k == 0) continue;
      for (size_t i = 0; i < ref.size(); i++) diff += std::fabs(frames[k][i] - ref[i]);
    }
    diff /= ref.size() * (out.keep.size() - 1);
    if (maxShift < 0.25 && diff > 0.5) out.keep = {0};
  }
  if (out.keep.size() >= 2) {
    const auto up0 = upsample(ref, lw, lh, s, kInitKernel);
    // Presized gate scratch (the gate runs once per frame; shared buffers).
    std::vector<double> gate_shift((size_t)lw * s * lh * s);
    std::vector<double> gate_p((size_t)lw * lh);
    const auto predErr = [&](double dx, double dy, const std::vector<double>& f) {
      shift_image(up0, lw * s, lh * s, dx * s, dy * s, gate_shift);
      box_downsample_into(gate_shift, lw * s, lh * s, s, gate_p);
      double e = 0.0;
      for (size_t i = 0; i < gate_p.size(); i++) {
        const double d = gate_p[i] - f[i];
        e += d * d;
      }
      return e / gate_p.size();
    };
    double eEst = 0.0, eZero = 0.0;
    for (int k : out.keep) {
      if (k == 0) continue;
      eEst += predErr(reg[k].dx, reg[k].dy, frames[k]);
      eZero += predErr(0.0, 0.0, frames[k]);
    }
    if (eEst >= eZero) out.keep = {0};
  }
  if (out.keep.size() < 2) out.keep = {0};
  return out;
}

BurstResult reconstruct_burst(const std::vector<std::vector<double>>& frames, int lw, int lh,
                              int s, int iters, const BurstRegistration& registration) {
  if (frames.empty()) throw std::invalid_argument("need at least one frame");
  if (lw <= 0 || lh <= 0 || s <= 0 || iters < 0) throw std::invalid_argument("bad dims");
  for (const auto& f : frames)
    if (f.size() != (size_t)lw * lh) throw std::invalid_argument("frame size mismatch");
  if (registration.shifts.size() != frames.size())
    throw std::invalid_argument("shift count mismatch");
  const auto& ref = frames[0];
  const std::vector<ShiftEst>& reg = registration.shifts;
  std::vector<int> use = registration.keep;
  if (use.empty()) use = {0};
  double lo = std::numeric_limits<double>::infinity();
  double hi = -std::numeric_limits<double>::infinity();
  for (double v : ref) {
    lo = std::min(lo, v);
    hi = std::max(hi, v);
  }
  const int hw = lw * s, hh = lh * s;
  const size_t hr_size = (size_t)hw * hh;
#ifdef VICE_EXPERIMENT_BURST_LOCAL
  const int ow = hw;  // HR row stride for local-weight indexing
#endif
  std::vector<double> x = upsample(ref, lw, lh, s, kInitKernel);
  // Zero-alloc pass loop: buffers are sized once above the loop; arithmetic
  // order is unchanged, so results are float-identical to the allocating
  // reference flow.
  UpsamplePlan bilinear_plan = make_upsample_plan(lw, lh, s, kBpKernel);
  std::vector<double> shifted(hr_size);
  std::vector<double> pred((size_t)lw * lh);
  std::vector<double> rlr((size_t)lw * lh);
  std::vector<double> up(hr_size);
  std::vector<double> back(hr_size);
  std::vector<double> horiz((size_t)hw * lh);
  std::vector<double> corr(hr_size, 0.0);
  std::vector<double> nd(hr_size);
  // Residual/confidence-weighted fusion:
  // Outlier or poorly registered frames get penalized via their alignment
  // residual ||shifted(ref) - frame_k|| relative to median residual.
  std::vector<double> weights(use.size(), 1.0);
#ifdef VICE_EXPERIMENT_BURST_LOCAL
  std::vector<std::vector<double>> local_w;
  std::vector<double> local_sum;
#endif
  double total_weight = 0.0;
  if (registration.estimated && use.size() > 1) {
    std::vector<double> residuals(use.size(), 0.0);
    std::vector<double> sorted_residuals;
    std::vector<double> ref_shifted((size_t)lw * lh);
    for (size_t idx = 0; idx < use.size(); idx++) {
      int k = use[idx];
      if (k == 0) {
        residuals[idx] = 0.0;
      } else {
        shift_image(ref, lw, lh, reg[k].dx, reg[k].dy, ref_shifted);
        double diff = 0.0;
        for (size_t i = 0; i < ref.size(); i++) {
          double d = ref_shifted[i] - frames[k][i];
          diff += d * d;
        }
        residuals[idx] = std::sqrt(diff / ref.size());
        sorted_residuals.push_back(residuals[idx]);
      }
    }
    double med = 1.0;
    if (!sorted_residuals.empty()) {
      std::sort(sorted_residuals.begin(), sorted_residuals.end());
      med = sorted_residuals[sorted_residuals.size() / 2];
      if (med < 1e-6) med = 1e-6;
    }
    for (size_t idx = 0; idx < use.size(); idx++) {
      int k = use[idx];
      if (k == 0) {
        weights[idx] = 1.0;
      } else {
        double r = residuals[idx] / med;
        // Damp outlier contribution; factor in registration confidence
        weights[idx] = std::clamp(reg[k].confidence, 0.1, 1.0) * std::exp(-0.5 * r * r);
      }
      total_weight += weights[idx];
    }
#ifdef VICE_EXPERIMENT_BURST_LOCAL
    // E6: per-LR-pixel reliability from the local alignment residual, blended
    // with the frame's global confidence weight. Sums are normalized per pixel
    // so the fusion still projects exactly against frame 0.
    local_w.assign(use.size(), std::vector<double>((size_t)lw * lh, 0.0));
    local_sum.assign((size_t)lw * lh, 0.0);
    for (size_t idx = 0; idx < use.size(); idx++) {
      const int k = use[idx];
      double confidence = 1.0;
      if (k != 0) {
        confidence = std::clamp(reg[k].confidence, 0.1, 1.0);
        shift_image(ref, lw, lh, reg[k].dx, reg[k].dy, ref_shifted);
      }
      for (size_t i = 0; i < local_sum.size(); i++) {
        double w = weights[idx] * confidence;
        if (k != 0) {
          const double d = ref_shifted[i] - frames[k][i];
          w *= std::exp(-0.5 * (d / med) * (d / med));
        }
        local_w[idx][i] = w;
        local_sum[i] += w;
      }
    }
#endif
  } else {
    for (size_t idx = 0; idx < use.size(); idx++) total_weight += weights[idx];
  }
  if (total_weight <= 0.0) total_weight = (double)use.size();

  for (int t = 0; t < iters; t++) {
    std::fill(corr.begin(), corr.end(), 0.0);
    for (size_t idx = 0; idx < use.size(); idx++) {
      int k = use[idx];
      double w_k = weights[idx] / total_weight;
      shift_image(x, hw, hh, reg[k].dx * s, reg[k].dy * s, shifted);
      box_downsample_into(shifted, hw, hh, s, pred);
      for (size_t i = 0; i < rlr.size(); i++) rlr[i] = frames[k][i] - pred[i];
      upsample_apply(bilinear_plan, rlr, up, horiz);
      shift_image(up, hw, hh, -reg[k].dx * s, -reg[k].dy * s, back);
      for (size_t i = 0; i < corr.size(); i++) {
#ifdef VICE_EXPERIMENT_BURST_LOCAL
        if (!local_w.empty()) {
          const size_t li = (size_t)(i / (ow * s)) * lw + (size_t)((i % ow) / s);
          w_k = local_w[idx][li] / std::max(local_sum[li], 1e-12);
        }
#endif
        corr[i] += back[i] * w_k;
      }
    }
    for (size_t i = 0; i < nd.size(); i++) {
      const double v = x[i] + corr[i];
      nd[i] = v < lo ? lo : v > hi ? hi : v;
    }
    project_box_inplace(nd, hw, hh, ref, lw, lh, s);
    x.swap(nd);
  }
  BurstResult out;
  out.x = x;
  out.kept = use;
  for (size_t k = 0; k < frames.size(); k++) out.shifts.push_back({reg[k].dx, reg[k].dy, reg[k].confidence});
  out.residual_vs_ref = forward_residual(x, lw * s, lh * s, ref, lw, lh, s);
  return out;
}

}  // namespace vice
