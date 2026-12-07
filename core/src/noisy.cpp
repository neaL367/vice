#include "noisy.h"

#include <algorithm>
#include <cmath>
#include <stdexcept>

#include "forward.h"
#include "kernels.h"
#include "regularization.h"

namespace vice {

double reconstruct_noisy(const std::vector<double>& lr, int lw, int lh, int scale,
                         const NoisyParams& p, std::vector<double>& x,
                         const double* clamp_lo_hi, const std::vector<double>* x0) {
  if (lw <= 0 || lh <= 0 || scale <= 0 || p.iters < 0 || lr.size() != (size_t)lw * lh)
    throw std::invalid_argument("bad dims");
  const int hw = lw * scale;
  const int hh = lh * scale;
  const size_t n = (size_t)hw * hh;

  double lo = 1e300, hi = -1e300;
  for (double v : lr) {
    lo = std::min(lo, v);
    hi = std::max(hi, v);
  }
  if (clamp_lo_hi) {
    lo = clamp_lo_hi[0];
    hi = clamp_lo_hi[1];
  }

  x = (x0 && x0->size() == n) ? *x0 : upsample(lr, lw, lh, scale, Kernel::Lanczos3);
  RegMaps maps = regularization_maps(lr, lw, lh, scale, /*need_freq=*/false);
  UpsamplePlan bilinear = make_upsample_plan(lw, lh, scale, Kernel::Bilinear);
  RegScratch scratch;

  std::vector<double> down, horiz, rlr((size_t)lw * lh), corr, corrected, reg;
  for (int t = 0; t < p.iters; t++) {
    box_downsample_into(x, hw, hh, scale, down);
    double se = 0.0;
    const bool adaptive = p.k > 0.0;
    for (size_t i = 0; i < down.size(); i++) {
      double d = lr[i] - down[i];
      se += d * d;
      const double eps = adaptive ? p.k * std::sqrt(p.a * lr[i] + p.b) : p.eps;
      if (d > eps) d -= eps;
      else if (d < -eps) d += eps;
      else d = 0.0;
      rlr[i] = d;
    }
    // Dedicated horizontal scratch: reusing `down` made the buffer alternate
    // between LR and HR sizes, so it was reallocated on every pass.
    upsample_apply(bilinear, rlr, corr, horiz);
    corrected.resize(n);
    for (size_t i = 0; i < n; i++) corrected[i] = x[i] + corr[i];
    regularization_step(corrected, hw, hh, maps, 0.0, p.eta2, reg, scratch);
    for (size_t i = 0; i < n; i++) {
      double v = corrected[i] - reg[i];
      corrected[i] = v < lo ? lo : v > hi ? hi : v;
    }
    x.swap(corrected);
  }
  // Report the residual of the iterate actually returned. The loop above
  // measured x before its last update, so the old return value described the
  // previous iterate (and 0.0 for iters == 0, even though x was the init).
  box_downsample_into(x, hw, hh, scale, down);
  double se = 0.0;
  for (size_t i = 0; i < down.size(); i++) {
    const double d = lr[i] - down[i];
    se += d * d;
  }
  return std::sqrt(se / down.size());
}

}  // namespace vice
