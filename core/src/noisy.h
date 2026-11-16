#pragma once
#include <vector>

namespace vice {

// Noise-tolerant reconstruction (ABI v8, opt-in).
//
// The shipped loop pins every s x s block mean to the observation, which is what
// the range guarantee promises -- and what bakes sensor noise into the output.
// This path relaxes the data term to |DHx - y| <= eps instead: the residual is
// soft-thresholded before back-projection and nothing is projected afterwards,
// so block sums are NOT exact. That trade is the whole point, and callers must
// surface it (see README "noise tolerance").
//
// Learned from the H13 measurements: the mode only pays when eps is close to the
// real noise level (0.5x-1x), the R_edge penalty is welcome here (it damps the
// amplified noise), and more passes help (8 rather than 4).
struct NoisyParams {
  int iters = 8;
  double eta2 = 0.5;
  double eps = 0.0;   // in the sample units of the observation (levels or 16-bit)
};

// Returns the final RMS forward residual ||DHx - y|| in the same units.
double reconstruct_noisy(const std::vector<double>& lr, int lw, int lh, int scale,
                         const NoisyParams& p, std::vector<double>& x,
                         const double* clamp_lo_hi = nullptr,
                         const std::vector<double>* x0 = nullptr);

}  // namespace vice
