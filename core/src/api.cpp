#include "vice.h"
#include <cmath>
#include <vector>
#include "burst.h"
#include "color.h"
#include "dither.h"
#include "ibp.h"
#include "kernels.h"
#include "noisy.h"
#include "progressive.h"

namespace {
double g_last_residual = -1.0;

// Product deblock policy (H10): OFF by default.
// Measured 2026-11 on the 24-image Kodak corpus (tools/eval/bench-photos.mjs):
// with the correction disabled, mean PSNR rises +0.01 dB at 2x and +0.02 dB at
// 4x on clean inputs — and +0.01 dB on JPEG-blocky LR inputs (ffmpeg q:v 8),
// the case it exists for. The +-0.25-level cap is too small to pull a real
// block boundary back, while the ratio gate fires on natural 8-grid content,
// so every pass it takes is currently a small loss. The machinery stays wired
// for experiments: eta3 > 0 re-enables it unchanged.
constexpr double kDeblockEta3 = 0.0;

double clamp_byte(double v) { return v < 0.0 ? 0.0 : v > 255.0 ? 255.0 : v; }

// Ranged-entry contract guard: both endpoints finite and ordered. NaN/inf or
// an inverted range would otherwise poison clamp+project silently.
bool valid_range(double lo, double hi) {
  return std::isfinite(lo) && std::isfinite(hi) && lo <= hi;
}

// Noise-level guard. Sign alone is not enough: NaN fails every comparison in
// the soft threshold (data term collapses to zero) and +inf zeroes every
// residual (the loop returns its lanczos init untouched). Both would come back
// with rc=0 and look like a successful reconstruction.
bool valid_eps(double eps) { return std::isfinite(eps) && eps >= 0.0; }

// Integer-exact block quantization: round, then push ±1 levels along largest
// fractional headroom until the block sums to s²× the source byte exactly.
// Always terminates exact: target ∈ [0, 255s²], and err ≠ 0 implies some pixel
// has headroom in the needed direction. Kills ringing residue as a side effect
// (overshoot pixels are the first donors/recipients).
void quantize_exact(const double* blk, int s, double target, unsigned char* out) {
  const int n = s * s;
  int stack_vals[64];
  double stack_frac[64];
  std::vector<int> heap_vals;
  std::vector<double> heap_frac;
  int* vals = stack_vals;
  double* frac = stack_frac;
  if (n > 64) {
    heap_vals.resize(n);
    heap_frac.resize(n);
    vals = heap_vals.data();
    frac = heap_frac.data();
  }
  long sum = 0;
  for (int i = 0; i < n; i++) {
    double c = clamp_byte(blk[i]);
    int q = (int)std::floor(c + 0.5);
    if (q < 0) q = 0;
    if (q > 255) q = 255;
    vals[i] = q;
    frac[i] = c - q;  // ∈ [-0.5, 0.5]: >0 wants up, <0 wants down
    sum += q;
  }
  long err = std::lround(target) - sum;
  while (err != 0) {
    int best = -1;
    if (err > 0) {
      double bf = -1e9;
      for (int i = 0; i < n; i++)
        if (vals[i] < 255 && frac[i] > bf) { bf = frac[i]; best = i; }
      if (best < 0) break;
      vals[best]++;
      frac[best] -= 1.0;
      err--;
    } else {
      double bf = 1e9;
      for (int i = 0; i < n; i++)
        if (vals[i] > 0 && frac[i] < bf) { bf = frac[i]; best = i; }
      if (best < 0) break;
      vals[best]--;
      frac[best] += 1.0;
      err++;
    }
  }
  for (int i = 0; i < n; i++) out[i] = (unsigned char)vals[i];
}
}  // namespace

unsigned vice_abi_version(void) { return VICE_ABI_VERSION; }

namespace {
// One channel of reconstruction, no quantisation: the float64 HR plane in
// 0..255 "level" units, which is what every tuned constant (eta2, descriptor
// thresholds) is calibrated in. Constant channels are reported, not expanded.
// Scales 4 and 8 stage hierarchically (2→4, 2→4→8); 2 and 3 are single-stage.
struct ChannelFit {
  std::vector<double> x;
  double worst = 0.0;   // worst stage residual vs the observation
  bool constant = false;
  double value = 0.0;
};

ChannelFit fit_channel(const std::vector<double>& lr, int w, int h, int scale,
                       const double* clamp_lo_hi) {
  ChannelFit fit;
  const size_t n_lr = static_cast<size_t>(w) * h;
  const double v0 = lr[0];
  bool is_constant = true;
  for (size_t i = 1; i < n_lr; ++i) {
    if (lr[i] != v0) { is_constant = false; break; }
  }
  if (is_constant) {
    fit.constant = true;
    fit.value = v0;
    return fit;
  }
  const vice::DeblockParams deblock{kDeblockEta3, 0.5};
  if (scale == 4 || scale == 8) {
    auto p = vice::reconstruct_progressive(lr, w, h, scale, VICE_ITERS, clamp_lo_hi, &deblock);
    for (const auto& st : p.stages) fit.worst = std::max(fit.worst, st.residual_vs_y);
    fit.x = std::move(p.final);
  } else {
    auto r = vice::reconstruct_ibp(lr, w, h, scale, VICE_ITERS, nullptr, clamp_lo_hi, &deblock);
    fit.worst = r.residuals.back();
    fit.x = std::move(r.x);
  }
  return fit;
}

// One byte channel: fit, then integer-exact quantisation against the source.
// Optional clamp override keeps tiled runs consistent with whole-image runs.
double upscale_channel(const std::vector<double>& lr, int w, int h, int scale,
                       unsigned char* out, int ow, int ch, int c, const double* clamp_lo_hi) {
  // Constant-channel fast path: all pixels identical (alpha=255 in 4-channel
  // images, uniform background tiles) reconstructs to an exact constant field,
  // so block sums are preserved with zero quantisation error.
  ChannelFit fit = fit_channel(lr, w, h, scale, clamp_lo_hi);
  if (fit.constant) {
    const unsigned char b0 =
        static_cast<unsigned char>(std::round(std::max(0.0, std::min(255.0, fit.value))));
    const int oh = h * scale;
    for (int by = 0; by < oh; ++by) {
      const size_t row_offset = static_cast<size_t>(by) * ow * ch + c;
      for (int bx = 0; bx < ow; ++bx) out[row_offset + static_cast<size_t>(bx) * ch] = b0;
    }
    return 0.0;
  }
  const int s2 = scale * scale;
  std::vector<double> blk((size_t)s2);
  std::vector<unsigned char> qblk((size_t)s2);
  for (int by = 0; by < h; by++)
    for (int bx = 0; bx < w; bx++) {
      for (int dy = 0; dy < scale; dy++)
        for (int dx = 0; dx < scale; dx++)
          blk[(size_t)dy * scale + dx] = fit.x[(size_t)(by * scale + dy) * ow + bx * scale + dx];
      quantize_exact(blk.data(), scale, (double)s2 * lr[(size_t)by * w + bx], qblk.data());
      for (int dy = 0; dy < scale; dy++)
        for (int dx = 0; dx < scale; dx++)
          out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
              qblk[(size_t)dy * scale + dx];
    }
  return fit.worst;
}

// 16-bit sibling of quantize_exact: identical greedy rule, 0..65535 headroom.
void quantize_exact_u16(const double* blk, int s, double target, unsigned short* out) {
  const int n = s * s;
  int stack_vals[64];
  double stack_frac[64];
  std::vector<int> heap_vals;
  std::vector<double> heap_frac;
  int* vals = stack_vals;
  double* frac = stack_frac;
  if (n > 64) {
    heap_vals.resize(n);
    heap_frac.resize(n);
    vals = heap_vals.data();
    frac = heap_frac.data();
  }
  long sum = 0;
  for (int i = 0; i < n; i++) {
    const double c = std::max(0.0, std::min(65535.0, blk[i]));
    int q = (int)std::floor(c + 0.5);
    if (q < 0) q = 0;
    if (q > 65535) q = 65535;
    vals[i] = q;
    frac[i] = c - q;
    sum += q;
  }
  long err = std::lround(target) - sum;
  while (err != 0) {
    int best = -1;
    if (err > 0) {
      double bf = -1e9;
      for (int i = 0; i < n; i++)
        if (vals[i] < 65535 && frac[i] > bf) { bf = frac[i]; best = i; }
      if (best < 0) break;
      vals[best]++;
      frac[best] -= 1.0;
      err--;
    } else {
      double bf = 1e9;
      for (int i = 0; i < n; i++)
        if (vals[i] > 0 && frac[i] < bf) { bf = frac[i]; best = i; }
      if (best < 0) break;
      vals[best]--;
      frac[best] += 1.0;
      err++;
    }
  }
  for (int i = 0; i < n; i++) out[i] = (unsigned short)vals[i];
}

// 16-bit channel. The reconstruction runs in level units (u16 scaled by
// 255/65535 = 1/257), so every tuned constant keeps its meaning and a u16 image
// whose samples are exactly k*257 reconstructs to exactly k times the 8-bit
// result. The fit is then scaled back to full 16-bit range and quantised with
// block sums pinned to s^2 * source, at 16-bit granularity.
double upscale_channel_u16(const std::vector<double>& lr, const unsigned short* src,
                           int w, int h, int scale, unsigned short* out, int ow, int ch, int c,
                           const double* clamp_lo_hi) {
  ChannelFit fit = fit_channel(lr, w, h, scale, clamp_lo_hi);
  if (fit.constant) {
    const double v = std::round(std::max(0.0, std::min(65535.0, fit.value * 257.0)));
    const unsigned short b0 = (unsigned short)v;
    const int oh = h * scale;
    for (int by = 0; by < oh; ++by) {
      const size_t row_offset = static_cast<size_t>(by) * ow * ch + c;
      for (int bx = 0; bx < ow; ++bx) out[row_offset + static_cast<size_t>(bx) * ch] = b0;
    }
    return 0.0;
  }
  const int s2 = scale * scale;
  std::vector<double> blk((size_t)s2);
  std::vector<unsigned short> qblk((size_t)s2);
  for (int by = 0; by < h; by++)
    for (int bx = 0; bx < w; bx++) {
      for (int dy = 0; dy < scale; dy++)
        for (int dx = 0; dx < scale; dx++)
          blk[(size_t)dy * scale + dx] =
              fit.x[(size_t)(by * scale + dy) * ow + bx * scale + dx] * 257.0;
      quantize_exact_u16(blk.data(), scale,
                         (double)s2 * (double)src[(size_t)(by * w + bx) * ch + c], qblk.data());
      for (int dy = 0; dy < scale; dy++)
        for (int dx = 0; dx < scale; dx++)
          out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
              qblk[(size_t)dy * scale + dx];
    }
  return fit.worst;
}
}  // namespace

int vice_upscale(const unsigned char* in, int w, int h, int ch, int scale, unsigned char* out) {
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4))
    return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    // Scale 4 uses hierarchical 2→4 staging (Stage-4 adoption: +0.07 dB mean,
    // no reversals); 2/3 stay single-stage. Intermediates are float64;
    // exact-sum quantization applies once at the final scale below.
    worst = std::max(worst, upscale_channel(lr, w, h, scale, out, ow, ch, c, nullptr));
  }
  g_last_residual = worst;
  return 0;
}

// ABI v6: 16-bit path. Samples are 0..65535. The reconstruction runs in the
// engine's native level units (sample / 257, because 65535 = 255 * 257), so
// eta2, the descriptor thresholds and the stage policy all keep their meaning;
// the fit is then scaled back and quantised with every s x s block summing to
// exactly s^2 * source at 16-bit granularity. Scales 2, 3, 4, 8 (4 and 8 staged
// 2->4 and 2->4->8, same as the 8-bit path).
int vice_upscale_u16(const unsigned short* in, int w, int h, int ch, int scale,
                     unsigned short* out) {
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4 && scale != 8))
    return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c] / 257.0;
    worst = std::max(worst,
                     upscale_channel_u16(lr, in, w, h, scale, out, ow, ch, c, nullptr));
  }
  g_last_residual = worst;
  return 0;
}

// ABI v7: tiled 16-bit. Same per-channel contract as vice_upscale_u16, except
// the clamp range is caller-supplied (global channel range, in 16-bit sample
// units) so tiles stitch bit-exactly against a whole-image run.
int vice_upscale_ranged_u16(const unsigned short* in, int w, int h, int ch, int scale,
                            unsigned short* out, const double* clamp_lo_hi) {
  if (!in || !out || !clamp_lo_hi || w <= 0 || h <= 0 ||
      (ch != 1 && ch != 3 && ch != 4) || (scale != 2 && scale != 3 && scale != 4))
    return -1;
  for (int c = 0; c < ch; c++)
    if (!valid_range(clamp_lo_hi[(size_t)c * 2], clamp_lo_hi[(size_t)c * 2 + 1]) ||
        clamp_lo_hi[(size_t)c * 2] < 0.0 || clamp_lo_hi[(size_t)c * 2 + 1] > 65535.0)
      return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c] / 257.0;
    // The clamp reaches fit_channel in level units, like every other constant.
    const double range[2] = {clamp_lo_hi[(size_t)c * 2] / 257.0,
                             clamp_lo_hi[(size_t)c * 2 + 1] / 257.0};
    worst = std::max(worst,
                     upscale_channel_u16(lr, in, w, h, scale, out, ow, ch, c, range));
  }
  g_last_residual = worst;
  return 0;
}


// ABI v8: noise tolerance (opt-in). See noisy.h — this path deliberately does
// NOT honour the exact block-sum guarantee, because that guarantee is what pins
// sensor noise into the output. eps is the declared noise level in the sample
// units of the buffer (0..255 or 0..65535); it is soft-thresholded out of the
// data term and nothing is projected afterwards.
namespace {
vice::NoisyParams noisy_params(double eps) {
  vice::NoisyParams p;
  p.iters = 8;
  p.eta2 = 0.5;
  p.eps = eps;
  return p;
}

vice::NoisyParams shot_params(double a, double b, double k) {
  vice::NoisyParams p;
  p.iters = 8;
  p.eta2 = 0.5;
  p.a = a;
  p.b = b;
  p.k = k;
  return p;
}

// Stage policy mirrors the product path: 2 and 3 single-stage, 4 as 2->4,
// 8 as 2->4->8, each stage fitting against the original observation.
double noisy_channel(const std::vector<double>& lr, int w, int h, int scale,
                     std::vector<double>& x, const vice::NoisyParams& p,
                     const double* clamp_lo_hi = nullptr) {
  if (scale == 2 || scale == 3) return vice::reconstruct_noisy(lr, w, h, scale, p, x, clamp_lo_hi);
  double worst = 0.0;
  std::vector<double> prior, init, stage_x;
  for (int stage = 2;; stage *= 2) {
    const std::vector<double>* initp = nullptr;
    if (!prior.empty()) {
      init = vice::upsample(prior, w * (stage / 2), h * (stage / 2), 2, vice::Kernel::Lanczos3);
      initp = &init;
    }
    worst = std::max(worst, vice::reconstruct_noisy(lr, w, h, stage, p, stage_x, clamp_lo_hi, initp));
    if (stage == scale) {
      x = std::move(stage_x);
      return worst;
    }
    prior = std::move(stage_x);
  }
}
}  // namespace

int vice_upscale_noisy(const unsigned char* in, int w, int h, int ch, int scale,
                       unsigned char* out, double eps) {
  // Finiteness, not just sign: a NaN eps makes every comparison in the
  // soft-threshold false, so the data term collapses and the call silently
  // returns a regularized blur with rc=0. Reject it at the boundary.
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4 && scale != 8) || !valid_eps(eps))
    return -1;
  const int ow = w * scale;
  std::vector<double> lr((size_t)w * h), x;
  double worst = 0.0;
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    worst = std::max(worst, noisy_channel(lr, w, h, scale, x, noisy_params(eps)));
    const int oh = h * scale;
    for (int y = 0; y < oh; y++)
      for (int x2 = 0; x2 < ow; x2++) {
        const double v = x[(size_t)y * ow + x2];
        const int q = (int)std::floor(v + 0.5);
        out[(size_t)(y * ow + x2) * ch + c] =
            (unsigned char)(q < 0 ? 0 : q > 255 ? 255 : q);
      }
  }
  g_last_residual = worst;
  return 0;
}

// ABI v10: tiled noise-tolerant reconstruction. Same trade as vice_upscale_noisy
// (no exact block sums) with the ranged contract: the caller supplies the global
// per-channel clamp range so tiles stitch against a whole-image run.
int vice_upscale_ranged_noisy(const unsigned char* in, int w, int h, int ch, int scale,
                              unsigned char* out, double eps, const double* clamp_lo_hi) {
  if (!in || !out || !clamp_lo_hi || w <= 0 || h <= 0 ||
      (ch != 1 && ch != 3 && ch != 4) || (scale != 2 && scale != 3 && scale != 4) ||
      !valid_eps(eps))
    return -1;
  // Same domain rule as vice_upscale_ranged_u16 (which bounds 0..65535): the
  // 8-bit entries work in 0..255 level units, so a range outside that is a
  // caller bug, not a clamp to honour.
  for (int c = 0; c < ch; c++)
    if (!valid_range(clamp_lo_hi[(size_t)c * 2], clamp_lo_hi[(size_t)c * 2 + 1]) ||
        clamp_lo_hi[(size_t)c * 2] < 0.0 || clamp_lo_hi[(size_t)c * 2 + 1] > 255.0)
      return -1;
  const int ow = w * scale;
  std::vector<double> lr((size_t)w * h), x;
  double worst = 0.0;
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    const double range[2] = {clamp_lo_hi[(size_t)c * 2], clamp_lo_hi[(size_t)c * 2 + 1]};
    worst = std::max(worst, noisy_channel(lr, w, h, scale, x, noisy_params(eps), range));
    const int oh = h * scale;
    for (int y = 0; y < oh; y++)
      for (int x2 = 0; x2 < ow; x2++) {
        const double v = x[(size_t)y * ow + x2];
        const int q = (int)std::floor(v + 0.5);
        out[(size_t)(y * ow + x2) * ch + c] =
            (unsigned char)(q < 0 ? 0 : q > 255 ? 255 : q);
      }
  }
  g_last_residual = worst;
  return 0;
}

// Signal-dependent variant: eps(y) = k * sqrt(a*y + b) per sample, the shot-noise
// shape. One constant eps has to be wrong somewhere in a real frame because the
// noise level varies with signal; this follows it.
int vice_upscale_noisy_shot(const unsigned char* in, int w, int h, int ch, int scale,
                            unsigned char* out, double a, double b, double k) {
  // Same boundary discipline as the constant-eps entry: eps(y) = k*sqrt(a*y+b)
  // is NaN for any non-finite input, and NaN defeats the soft threshold.
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4 && scale != 8) || !valid_eps(a) || !valid_eps(b) ||
      !std::isfinite(k) || !(k > 0.0))
    return -1;
  const int ow = w * scale;
  std::vector<double> lr((size_t)w * h), x;
  const vice::NoisyParams p = shot_params(a, b, k);
  double worst = 0.0;
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    worst = std::max(worst, noisy_channel(lr, w, h, scale, x, p));
    const int oh = h * scale;
    for (int y = 0; y < oh; y++)
      for (int x2 = 0; x2 < ow; x2++) {
        const double v = x[(size_t)y * ow + x2];
        const int q = (int)std::floor(v + 0.5);
        out[(size_t)(y * ow + x2) * ch + c] =
            (unsigned char)(q < 0 ? 0 : q > 255 ? 255 : q);
      }
  }
  g_last_residual = worst;
  return 0;
}

int vice_upscale_noisy_u16(const unsigned short* in, int w, int h, int ch, int scale,
                           unsigned short* out, double eps) {
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4 && scale != 8) || !valid_eps(eps))
    return -1;
  const int ow = w * scale;
  std::vector<double> lr((size_t)w * h), x;
  double worst = 0.0;
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c] / 257.0;
    worst = std::max(worst, noisy_channel(lr, w, h, scale, x, noisy_params(eps / 257.0)));
    const int oh = h * scale;
    for (int y = 0; y < oh; y++)
      for (int x2 = 0; x2 < ow; x2++) {
        const double v = x[(size_t)y * ow + x2] * 257.0;
        const int q = (int)std::floor(v + 0.5);
        out[(size_t)(y * ow + x2) * ch + c] =
            (unsigned short)(q < 0 ? 0 : q > 65535 ? 65535 : q);
      }
  }
  g_last_residual = worst;
  return 0;
}

// Tiled-reconstruction entry: identical to vice_upscale per channel except
// the clamp range is caller-supplied (global channel range) instead of
// tile-local. Scales 2, 3, 4 (4 staged, matching vice_upscale).
int vice_upscale_ranged(const unsigned char* in, int w, int h, int ch, int scale,
                        unsigned char* out, const double* clamp_lo_hi) {
  if (!in || !out || !clamp_lo_hi || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4))
    return -1;
  for (int c = 0; c < ch; c++)
    if (!valid_range(clamp_lo_hi[(size_t)c * 2], clamp_lo_hi[(size_t)c * 2 + 1]) ||
        clamp_lo_hi[(size_t)c * 2] < 0.0 || clamp_lo_hi[(size_t)c * 2 + 1] > 255.0)
      return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    const double range[2] = {clamp_lo_hi[(size_t)c * 2], clamp_lo_hi[(size_t)c * 2 + 1]};
    worst = std::max(worst, upscale_channel(lr, w, h, scale, out, ow, ch, c, range));
  }
  g_last_residual = worst;
  return 0;
}

// Hierarchical progressive upscale (2, 4, or 8): float64 staging through
// 2x steps, each projecting against the input; integer-exact block
// quantization applies once, at the final scale, against source bytes.
int vice_upscale_progressive(const unsigned char* in, int w, int h, int ch, int scale,
                             unsigned char* out) {
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 4 && scale != 8))
    return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  std::vector<double> blk(static_cast<size_t>(scale) * scale);
  std::vector<unsigned char> qblk(static_cast<size_t>(scale) * scale);
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    const size_t n_lr = static_cast<size_t>(w) * h;
    const double v0 = lr[0];
    bool is_constant = true;
    for (size_t i = 1; i < n_lr; ++i) {
      if (lr[i] != v0) {
        is_constant = false;
        break;
      }
    }
    if (is_constant) {
      const unsigned char b0 = static_cast<unsigned char>(std::round(std::max(0.0, std::min(255.0, v0))));
      const int oh = h * scale;
      for (int by = 0; by < oh; ++by) {
        const size_t row_offset = static_cast<size_t>(by) * ow * ch + c;
        for (int bx = 0; bx < ow; ++bx) {
          out[row_offset + static_cast<size_t>(bx) * ch] = b0;
        }
      }
      continue;
    }

    const vice::DeblockParams deblock{kDeblockEta3, 0.5};
    auto p = vice::reconstruct_progressive(lr, w, h, scale, VICE_ITERS, nullptr, &deblock);
    for (const auto& st : p.stages) worst = std::max(worst, st.residual_vs_y);
    for (int by = 0; by < h; by++)
      for (int bx = 0; bx < w; bx++) {
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            blk[(size_t)dy * scale + dx] = p.final[(size_t)(by * scale + dy) * ow + bx * scale + dx];
        quantize_exact(blk.data(), scale, (double)(scale * scale) * lr[(size_t)by * w + bx], qblk.data());
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
                qblk[(size_t)dy * scale + dx];
      }
  }
  g_last_residual = worst;
  return 0;
}

// ABI v5: Ordered dither at quantization (Bayer 8x8). mode=0 delegates to
// vice_upscale (zero extra cost, bit-identical bytes). mode=1 perturbs each
// float block pixel with a spatially-periodic Bayer threshold before calling
// quantize_exact, biasing the greedy correction to spread error spatially and
// break 8-bit banding in smooth gradients. Exact block sums are still enforced
// by quantize_exact after dithering. Scales 2, 3, 4 (not 8; use progressive).
int vice_upscale_dithered(const unsigned char* in, int w, int h, int ch, int scale,
                          unsigned char* out, int mode) {
  if (mode != 0 && mode != 1) return -1;
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4))
    return -1;
  // mode=0: legacy path — delegate to vice_upscale, zero extra cost.
  if (mode == 0) return vice_upscale(in, w, h, ch, scale, out);
  // mode=1: ordered Bayer 8x8 dither before quantize_exact.
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> lr(static_cast<size_t>(w) * h);
  std::vector<double> blk(static_cast<size_t>(scale) * scale);
  std::vector<unsigned char> qblk(static_cast<size_t>(scale) * scale);
  const vice::DeblockParams deblock{kDeblockEta3, 0.5};
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    // Constant-channel fast path: all pixels identical, no dither needed.
    const size_t n_lr = static_cast<size_t>(w) * h;
    const double v0 = lr[0];
    bool is_constant = true;
    for (size_t i = 1; i < n_lr; ++i) {
      if (lr[i] != v0) { is_constant = false; break; }
    }
    if (is_constant) {
      const unsigned char b0 = static_cast<unsigned char>(
          std::round(std::max(0.0, std::min(255.0, v0))));
      const int oh = h * scale;
      for (int by = 0; by < oh; ++by) {
        const size_t row_offset = static_cast<size_t>(by) * ow * ch + c;
        for (int bx = 0; bx < ow; ++bx)
          out[row_offset + static_cast<size_t>(bx) * ch] = b0;
      }
      continue;
    }
    std::vector<double> x;
    if (scale == 4) {
      auto p = vice::reconstruct_progressive(lr, w, h, 4, VICE_ITERS, nullptr, &deblock);
      for (const auto& st : p.stages) worst = std::max(worst, st.residual_vs_y);
      x = std::move(p.final);
    } else {
      auto r = vice::reconstruct_ibp(lr, w, h, scale, VICE_ITERS, nullptr, nullptr, &deblock);
      worst = std::max(worst, r.residuals.back());
      x = std::move(r.x);
    }
    for (int by = 0; by < h; by++)
      for (int bx = 0; bx < w; bx++) {
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            blk[(size_t)dy * scale + dx] =
                x[(size_t)(by * scale + dy) * ow + bx * scale + dx];
        // Apply Bayer threshold to float block before rounding.
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++) {
            double t = vice::bayer_threshold(bx, by, dx, dy, scale);
            blk[(size_t)dy * scale + dx] = std::max(0.0, std::min(255.0,
                blk[(size_t)dy * scale + dx] + t));
          }
        quantize_exact(blk.data(), scale,
                       (double)(scale * scale) * lr[(size_t)by * w + bx], qblk.data());
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
                qblk[(size_t)dy * scale + dx];
      }
  }
  g_last_residual = worst;
  return 0;
}

int vice_upscale_burst(const unsigned char* const* in, int n, int w, int h, int ch, int scale,
                       unsigned char* out, const double* shifts_or_null) {
  if (!in || !out || n < 1 || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 4))
    return -1;
  for (int k = 0; k < n; k++)
    if (!in[k]) return -1;
  if (shifts_or_null)
    for (int k = 0; k < n * 2; k++)
      if (!std::isfinite(shifts_or_null[k])) return -1;
  const int ow = w * scale;
  double worst = 0.0;
  std::vector<double> blk(static_cast<size_t>(scale) * scale);
  std::vector<unsigned char> qblk(static_cast<size_t>(scale) * scale);
  std::vector<std::pair<double, double>> oracle;
  if (shifts_or_null)
    for (int k = 0; k < n; k++) oracle.emplace_back(shifts_or_null[(size_t)k * 2], shifts_or_null[(size_t)k * 2 + 1]);
  // Reference frame drives quantization targets (block sums match frame 0).
  std::vector<double> lr0(static_cast<size_t>(w) * h);
  for (int c = 0; c < ch; c++) {
    std::vector<std::vector<double>> frames((size_t)n, std::vector<double>((size_t)w * h));
    for (int k = 0; k < n; k++)
      for (int i = 0; i < w * h; i++) frames[(size_t)k][(size_t)i] = in[k][(size_t)i * ch + c];
    for (int i = 0; i < w * h; i++) lr0[(size_t)i] = in[0][(size_t)i * ch + c];
    auto b = vice::reconstruct_burst(frames, w, h, scale, VICE_ITERS,
                                     shifts_or_null ? &oracle : nullptr, 0.05);
    worst = std::max(worst, b.residual_vs_ref);
    for (int by = 0; by < h; by++)
      for (int bx = 0; bx < w; bx++) {
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            blk[(size_t)dy * scale + dx] = b.x[(size_t)(by * scale + dy) * ow + bx * scale + dx];
        quantize_exact(blk.data(), scale, (double)(scale * scale) * lr0[(size_t)by * w + bx], qblk.data());
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
                qblk[(size_t)dy * scale + dx];
      }
  }
  g_last_residual = worst;
  return 0;
}

double vice_last_residual(void) { return g_last_residual; }

namespace vice {
// H9 driver: sRGB bytes → linear×255 working planes → per-channel IBP
// staging (mirrors upscale_channel's scale policy) → sRGB float → exact
// quantization against sRGB source bytes.
double linear_upscale(const unsigned char* in, int w, int h, int ch, int scale,
                      unsigned char* out, int iters) {
  if (!in || !out || w <= 0 || h <= 0 || (ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3 && scale != 4) || iters < 0)
    return -1.0;
  const int n = w * h, ow = w * scale;
  const int planes = ch;
  std::vector<std::vector<double>> LR((size_t)planes, std::vector<double>((size_t)n));
  for (int i = 0; i < n; i++)
    for (int c = 0; c < ch; c++)
      LR[(size_t)c][(size_t)i] = srgb_to_linear(in[(size_t)i * ch + c] / 255.0) * 255.0;
  std::vector<std::vector<double>> HR((size_t)planes);
  double worst = 0.0;
  const vice::DeblockParams deblock{kDeblockEta3, 0.5};
  for (int c = 0; c < ch; c++) {
    if (scale == 4) {
      auto p = vice::reconstruct_progressive(LR[(size_t)c], w, h, 4, iters, nullptr, &deblock);
      for (const auto& st : p.stages) worst = std::max(worst, st.residual_vs_y);
      HR[(size_t)c] = std::move(p.final);
    } else {
      auto r = vice::reconstruct_ibp(LR[(size_t)c], w, h, scale, iters, nullptr, nullptr, &deblock);
      worst = r.residuals.back();
      HR[(size_t)c] = std::move(r.x);
    }
  }
  std::vector<double> blk((size_t)scale * scale);
  std::vector<unsigned char> qblk((size_t)scale * scale);
  for (int by = 0; by < h; by++)
    for (int bx = 0; bx < w; bx++) {
      const size_t s0 = ((size_t)by * w + bx) * ch;
      for (int c = 0; c < ch; c++) {
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++) {
            double lin = HR[(size_t)c][(size_t)(by * scale + dy) * ow + bx * scale + dx] / 255.0;
            blk[(size_t)dy * scale + dx] = linear_to_srgb(lin) * 255.0;
          }
        quantize_exact(blk.data(), scale, (double)(scale * scale) * in[s0 + c], qblk.data());
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
                qblk[(size_t)dy * scale + dx];
      }
    }
  return worst;
}
}  // namespace vice

namespace vice {
// H8 driver: product-shape upscale with per-channel H6 auto budgets.
// Scales 2,3 (direct); per-channel clamp from the observation, exact-sum
// quantization per channel — the same contract as vice_upscale, so RGB
// exact block sums hold by construction.
AutoImageResult upscale_auto_rgb(const unsigned char* in, int w, int h, int ch, int scale,
                                 unsigned char* out, const AutoIters& policy) {
  AutoImageResult res;
  if (!in || !out || w <= 0 || h <= 0 || (ch != 1 && ch != 3 && ch != 4) ||
      (scale != 2 && scale != 3))
    return res;
  const int ow = w * scale;
  std::vector<double> lr((size_t)w * h);
  std::vector<double> blk((size_t)scale * scale);
  std::vector<unsigned char> qblk((size_t)scale * scale);
  double worst = 0.0;
  for (int c = 0; c < ch; c++) {
    for (int i = 0; i < w * h; i++) lr[(size_t)i] = in[(size_t)i * ch + c];
    auto r = vice::reconstruct_ibp_auto(lr, w, h, scale, policy);
    worst = std::max(worst, r.residuals.back());
    res.iters_used[c] = r.iters_used;
    for (int by = 0; by < h; by++)
      for (int bx = 0; bx < w; bx++) {
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            blk[(size_t)dy * scale + dx] = r.x[(size_t)(by * scale + dy) * ow + bx * scale + dx];
        quantize_exact(blk.data(), scale, (double)(scale * scale) * lr[(size_t)by * w + bx],
                       qblk.data());
        for (int dy = 0; dy < scale; dy++)
          for (int dx = 0; dx < scale; dx++)
            out[(size_t)((by * scale + dy) * ow + bx * scale + dx) * ch + c] =
                qblk[(size_t)dy * scale + dx];
      }
  }
  res.residual = worst;
  return res;
}
}  // namespace vice
