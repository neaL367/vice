#pragma once
#include <vector>

namespace vice {

enum class Kernel {
  Nearest, Bilinear, Bicubic, Mitchell, Lanczos2, Lanczos3,
  // Experiment-only kernels (E2): Lanczos-4 and a Kaiser-windowed sinc.
  Lanczos4, Kaiser,
};

double kernel_weight(Kernel k, double x);
double kernel_radius(Kernel k);

// Experiment hooks (E1/E2). Defaults are the shipped choices, so every normal
// build is bit-identical; variant builds override with -D... on the compiler
// line and score through tools/eval/bench-photos.mjs --engine.
#ifndef VICE_INIT_KERNEL
#define VICE_INIT_KERNEL Kernel::Lanczos3
#endif
#ifndef VICE_BP_KERNEL
#define VICE_BP_KERNEL Kernel::Bilinear
#endif
inline constexpr Kernel kInitKernel = VICE_INIT_KERNEL;
inline constexpr Kernel kBpKernel = VICE_BP_KERNEL;

// Separable upscale with mirror (whole-sample symmetric) edges.
// src: h×w row-major. Returns (h*s)×(w*s). Weights renormalized per pixel.
struct FilterTap {
  int idx;
  double wt;
};

// Capacity of one span: the widest supported kernel (Lanczos-3, radius 3) has
// at most 6 non-zero taps, so 16 is generous headroom. Writes are bounds-checked
// in make_upsample_plan, so a future wider kernel fails loudly instead of
// silently corrupting the next span.
inline constexpr int kMaxFilterTaps = 16;

struct FilterSpan {
  int count = 0;
  FilterTap taps[kMaxFilterTaps];
};

struct UpsamplePlan {
  int w = 0, h = 0, s = 0;
  Kernel k = Kernel::Bilinear;
  int ow = 0, oh = 0;
  std::vector<FilterSpan> h_spans;
  std::vector<FilterSpan> v_spans;
};

UpsamplePlan make_upsample_plan(int w, int h, int s, Kernel k);
void upsample_apply(const UpsamplePlan& plan, const std::vector<double>& src,
                    std::vector<double>& out, std::vector<double>& horiz_buf);

std::vector<double> upsample(const std::vector<double>& src, int w, int h, int s, Kernel k);

// Bilinear subpixel translation with CLAMPED edges (matches research/ref
// burst.ts shiftImage exactly, including edge policy — required for TS
// cross-validation of the burst path).
void shift_image(const std::vector<double>& src, int w, int h, double dx, double dy, std::vector<double>& out);
std::vector<double> shift_image(const std::vector<double>& src, int w, int h, double dx, double dy);

}  // namespace vice
