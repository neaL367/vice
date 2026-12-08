#include "forward.h"
#include <cmath>
#include <stdexcept>

namespace vice {

// One box convention for every caller: multiply by the reciprocal, the same
// expression the IBP residual and projection use. Dividing in some functions
// and multiplying in others disagreed by one ulp at non-power-of-two scales
// (scale 3), so the burst gate and the noisy data term were not measuring the
// exact operator the loop optimizes.
void box_downsample_into(const std::vector<double>& hr, int w, int h, int s,
                         std::vector<double>& out) {
  if (s <= 0 || w <= 0 || h <= 0 || w % s != 0 || h % s != 0)
    throw std::invalid_argument("not divisible");
  if (hr.size() < (size_t)w * h) throw std::invalid_argument("box_downsample: short plane");
  const int lw = w / s, lh = h / s;
  if (out.size() != (size_t)lw * lh) out.assign((size_t)lw * lh, 0.0);
  const double inv_s2 = 1.0 / static_cast<double>(s * s);
  for (int y = 0; y < lh; y++)
    for (int x = 0; x < lw; x++) {
      double acc = 0.0;
      for (int dy = 0; dy < s; dy++)
        for (int dx = 0; dx < s; dx++) acc += hr[(size_t)(y * s + dy) * w + x * s + dx];
      out[(size_t)y * lw + x] = acc * inv_s2;
    }
}

std::vector<double> box_downsample(const std::vector<double>& hr, int w, int h, int s) {
  std::vector<double> out;
  box_downsample_into(hr, w, h, s, out);
  return out;
}

namespace {
// The four box operators below share one geometry contract: the HR plane is
// w×h, the LR plane is lw×lh, and w == lw·s, h == lh·s. Validating it here keeps
// an internal arithmetic mistake from reading the neighbor row out of bounds.
void require_box_geometry(size_t hr_size, size_t lr_size, int w, int h, int lw, int lh, int s) {
  if (s <= 0 || lw <= 0 || lh <= 0 || w != lw * s || h != lh * s ||
      hr_size < (size_t)w * h || lr_size < (size_t)lw * lh)
    throw std::invalid_argument("box operator: plane geometry mismatch");
}
}  // namespace

void compute_residual_lr(const std::vector<double>& hr, int w, int h, const std::vector<double>& lr,
                         int lw, int lh, int s, std::vector<double>& rlr) {
  require_box_geometry(hr.size(), lr.size(), w, h, lw, lh, s);
  if (rlr.size() != (size_t)lw * lh) rlr.resize((size_t)lw * lh);
  if (s == 2) {
    constexpr double inv_s2 = 0.25;
    for (int y = 0; y < lh; y++) {
      const size_t row0 = (size_t)(y * 2) * w;
      const size_t row1 = row0 + w;
      const size_t lr_row = (size_t)y * lw;
      for (int x = 0; x < lw; x++) {
        const size_t x2 = (size_t)x * 2;
        const double acc = hr[row0 + x2] + hr[row0 + x2 + 1] +
                           hr[row1 + x2] + hr[row1 + x2 + 1];
        rlr[lr_row + x] = lr[lr_row + x] - acc * inv_s2;
      }
    }
    return;
  }

  const double inv_s2 = 1.0 / static_cast<double>(s * s);
  for (int y = 0; y < lh; y++) {
    for (int x = 0; x < lw; x++) {
      double acc = 0.0;
      for (int dy = 0; dy < s; dy++) {
        for (int dx = 0; dx < s; dx++) {
          acc += hr[(size_t)(y * s + dy) * w + x * s + dx];
        }
      }
      rlr[(size_t)y * lw + x] = lr[(size_t)y * lw + x] - acc * inv_s2;
    }
  }
}

double forward_residual(const std::vector<double>& hr, int w, int h, const std::vector<double>& lr,
                        int lw, int lh, int s) {
  require_box_geometry(hr.size(), lr.size(), w, h, lw, lh, s);
  if (s == 2) {
    constexpr double inv_s2 = 0.25;
    double se = 0.0;
    for (int y = 0; y < lh; y++) {
      const size_t row0 = (size_t)(y * 2) * w;
      const size_t row1 = row0 + w;
      const size_t lr_row = (size_t)y * lw;
      for (int x = 0; x < lw; x++) {
        const size_t x2 = (size_t)x * 2;
        const double acc = hr[row0 + x2] + hr[row0 + x2 + 1] +
                           hr[row1 + x2] + hr[row1 + x2 + 1];
        const double d = acc * inv_s2 - lr[lr_row + x];
        se += d * d;
      }
    }
    return std::sqrt(se / (static_cast<size_t>(lw) * lh));
  }

  const double inv_s2 = 1.0 / static_cast<double>(s * s);
  double se = 0.0;
  for (int y = 0; y < lh; y++) {
    for (int x = 0; x < lw; x++) {
      double acc = 0.0;
      for (int dy = 0; dy < s; dy++) {
        for (int dx = 0; dx < s; dx++) {
          acc += hr[(size_t)(y * s + dy) * w + x * s + dx];
        }
      }
      const double d = acc * inv_s2 - lr[(size_t)y * lw + x];
      se += d * d;
    }
  }
  return std::sqrt(se / (static_cast<size_t>(lw) * lh));
}

void project_box_inplace(std::vector<double>& hr, int w, int h,
                         const std::vector<double>& lr, int lw, int lh, int s) {
  require_box_geometry(hr.size(), lr.size(), w, h, lw, lh, s);
  if (s == 2) {
    constexpr double inv_s2 = 0.25;
    for (int y = 0; y < lh; y++) {
      const size_t row0 = (size_t)(y * 2) * w;
      const size_t row1 = row0 + w;
      const size_t lr_row = (size_t)y * lw;
      for (int x = 0; x < lw; x++) {
        const size_t x2 = (size_t)x * 2;
        const double acc = hr[row0 + x2] + hr[row0 + x2 + 1] +
                           hr[row1 + x2] + hr[row1 + x2 + 1];
        const double corr = lr[lr_row + x] - acc * inv_s2;
        hr[row0 + x2] += corr;
        hr[row0 + x2 + 1] += corr;
        hr[row1 + x2] += corr;
        hr[row1 + x2 + 1] += corr;
      }
    }
    return;
  }

  const double inv_s2 = 1.0 / static_cast<double>(s * s);
  for (int y = 0; y < lh; y++) {
    for (int x = 0; x < lw; x++) {
      double acc = 0.0;
      for (int dy = 0; dy < s; dy++) {
        for (int dx = 0; dx < s; dx++) {
          acc += hr[(size_t)(y * s + dy) * w + x * s + dx];
        }
      }
      const double corr = lr[(size_t)y * lw + x] - acc * inv_s2;
      for (int dy = 0; dy < s; dy++) {
        for (int dx = 0; dx < s; dx++) {
          hr[(size_t)(y * s + dy) * w + x * s + dx] += corr;
        }
      }
    }
  }
}

std::vector<double> project_box(std::vector<double>&& hr, int w, int h,
                                const std::vector<double>& lr, int lw, int lh, int s) {
  project_box_inplace(hr, w, h, lr, lw, lh, s);
  return std::move(hr);
}

std::vector<double> project_box(const std::vector<double>& hr, int w, int h,
                                const std::vector<double>& lr, int lw, int lh, int s) {
  std::vector<double> out = hr;
  project_box_inplace(out, w, h, lr, lw, lh, s);
  return out;
}

}  // namespace vice
