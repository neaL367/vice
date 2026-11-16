#pragma once
#include <vector>

namespace vice {

// Box decimation D (s×s block means). Requires w,h divisible by s.
std::vector<double> box_downsample(const std::vector<double>& hr, int w, int h, int s);
// Allocation-free variant for hot loops: identical arithmetic and word
// ordering to box_downsample; out is resized only when needed.
void box_downsample_into(const std::vector<double>& hr, int w, int h, int s,
                         std::vector<double>& out);

// Full forward simulation DHx (H = identity in product v1).
//
// H11 (PSF-aware forward model, evaluated 2026-11, verdict: SHELVED — not
// shippable without a blur estimator). H = identity is the engine's weakest
// assumption on real camera input: those LR frames are lens-blurred before
// sampling. A prototype carrying a gaussian PSF (forward: blur at HR then box;
// back-projection: box-adjoint then the same blur; no exact box projection,
// since Dx = y is the wrong constraint once B != I) measured on the Kodak
// corpus at 2x, LR blurred with sigma=0.45 LR px:
//   box-mode (shipped)                      27.30 dB
//   PSF mode, correct sigma, 48 iters       27.84 dB   (+0.54)
//   PSF mode, correct sigma, 12/24 iters    27.49/27.66 (gain needs passes;
//                                                     the R_edge penalty must
//                                                     be off: it suppresses
//                                                     exactly the deconvolution
//                                                     detail the mode is for)
// The blocking problem is sigma. Sensitivity around a 0.45 truth: model 0.30
// and 0.45 both hold +0.48/+0.54, but 0.15 gives +0.04, 0.60 gives +0.06 and
// 0.75 gives -0.33; on CLEAN input a spurious sigma costs -0.18 (0.15), -0.83
// (0.30) or -1.24 dB (0.45). And sigma cannot be recovered from the engine's
// own forward residual: ||DBx - y|| falls monotonically as the model sigma
// shrinks (0.0, 0.95, 2.07, 2.95 for model 0.0/0.30/0.45/0.75 on blurred
// input) because the box model has enough null space to fit a blurred
// observation exactly. Consistency is anti-correlated with fidelity here, so
// the mode needs an EXTERNAL sigma: a user-facing "input softness" control, or
// a spectral/statistical estimator that does not exist yet. Cost is also 10x
// (48 passes with two blurs each, 1.47 s vs 0.14 s per 768x512 at 2x).
// Reproduce: .scratch/probe/psf_experiment.cpp + psfsweep.mjs/psfsigma.mjs.
std::vector<double> simulate_forward(const std::vector<double>& hr, int w, int h, int s);

// RMS residual ‖DHx − y‖ over LR pixels.
double forward_residual(const std::vector<double>& hr, int w, int h, const std::vector<double>& lr,
                        int lw, int lh, int s);

// Compute residual rlr = lr - DHx directly into destination vector without intermediate allocations.
void compute_residual_lr(const std::vector<double>& hr, int w, int h, const std::vector<double>& lr,
                         int lw, int lh, int s, std::vector<double>& rlr);

// Exact box projection Π: every s×s block mean equals the LR sample.
void project_box_inplace(std::vector<double>& hr, int w, int h,
                         const std::vector<double>& lr, int lw, int lh, int s);
std::vector<double> project_box(std::vector<double>&& hr, int w, int h,
                                const std::vector<double>& lr, int lw, int lh, int s);
std::vector<double> project_box(const std::vector<double>& hr, int w, int h,
                                const std::vector<double>& lr, int lw, int lh, int s);

}  // namespace vice
