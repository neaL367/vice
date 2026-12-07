#pragma once
#include <vector>

namespace vice {

struct ShiftEst {
  double dx = 0.0;
  double dy = 0.0;
  double confidence = 0.0;  // 1 − best/second-best SSD over distinct minima
};

struct BurstResult {
  std::vector<double> x;
  std::vector<ShiftEst> shifts;
  std::vector<int> kept;  // frame indices fused (0 = reference)
  double residual_vs_ref = 0.0;
};

// Registration shared by every channel of one burst: estimating shifts and
// deciding which frames to trust is a property of the scene, not of a color
// channel. The product path used to re-run this whole search per channel (3x
// the cost) and could keep different frames for R, G and B.
struct BurstRegistration {
  std::vector<ShiftEst> shifts;  // one per frame; frame 0 is {0, 0, 1}
  std::vector<int> keep;         // fused frame indices, always starts with 0
  // True when shifts/keep came from estimate_registration. Only then does the
  // joint loop derive per-frame weights from alignment residuals; oracle shifts
  // (probes) keep weight 1 for every frame.
  bool estimated = false;
};

// Estimate + gate on one plane (the caller passes luma, or the plane itself for
// grayscale) at scale s: confidence threshold, aliasing trap over the kept set,
// prediction gate. Never returns an empty keep: a rejected burst falls back to
// the reference frame alone.
BurstRegistration estimate_registration(const std::vector<std::vector<double>>& frames, int lw,
                                        int lh, int s, double min_confidence);

// SSD shift of mov relative to ref (LR pixels, ±1 range, 0.25 precision).
// Gradient-magnitude fields, coarse (±1 step 0.5) to fine (±0.25).
ShiftEst estimate_shift(const std::vector<double>& ref, const std::vector<double>& mov, int w, int h);

// Joint guarded loop over frames (all lw×lh) at scale s, using one registration
// (shifts + kept set) for every channel. Frame 0 is the reference.
BurstResult reconstruct_burst(const std::vector<std::vector<double>>& frames, int lw, int lh,
                              int s, int iters, const BurstRegistration& registration);

}  // namespace vice
