#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Vice deterministic reconstruction engine (C++ port of research/ref).
 * Pipeline per channel (float64): lanczos3 init → 4× guarded IBP passes
 * (bilinear residual upsample, clamp to [minLR,maxLR], exact box projection).
 * Product v1 processes gamma bytes per channel; linear-light path is future
 * work (constants already mirror research in color.cpp).
 * All functions are thread-unsafe w.r.t. the residual slot; one render per
 * thread at a time (workers use separate threads, never shared calls).
 */

#define VICE_ABI_VERSION 10u /* v10: adds tiled (ranged) noise tolerance */
#define VICE_ITERS 4

unsigned vice_abi_version(void);

/* Upscale w×h×ch bytes (ch = 1, 3, or 4) by scale (2, 3, 4) into out
 * (caller allocates w*scale*h*scale*ch bytes). Returns 0 on success,
 * -1 on bad arguments. Output is rounded to bytes (product path).
 * Scale 4 runs hierarchical 2→4 staging internally (Stage-4 adoption). */
int vice_upscale(const unsigned char* in, int w, int h, int ch, int scale, unsigned char* out);

/* Tiled-reconstruction entry: same contract as vice_upscale (scales 2, 3, 4)
 * except the per-channel clamp range is caller-supplied (2×ch doubles:
 * lo,hi per channel) instead of tile-local — keeps tiled runs consistent
 * with whole-image runs. clamp_lo_hi entries must be finite with lo ≤ hi
 * per channel (NaN/inf or an inverted range returns -1). Used by the web
 * worker for large inputs. */
int vice_upscale_ranged(const unsigned char* in, int w, int h, int ch, int scale,
                        unsigned char* out, const double* clamp_lo_hi);

/* Burst fusion (Stage 5): n frames (all w×h×ch) with subpixel displacements
 * reconstruct jointly at scale (2 or 4). shifts is 2×n LR-pixel doubles or
 * NULL to estimate + gate internally (confidence, aliasing trap, prediction
 * gate; <2 kept falls back to single-frame on frame 0). Frame 0 is the
 * reference for projection and quantization. Same return contract. */
int vice_upscale_burst(const unsigned char* const* in, int n, int w, int h, int ch, int scale,
                       unsigned char* out, const double* shifts_or_null);

/* shifts_or_null entries must all be finite (any NaN or ±inf returns -1;
 * no partial reconstruction is started). */

/* Hierarchical progressive upscale by scale (2, 4, 8): float64 staging
 * through 2x steps, every stage projecting against the input; integer-exact
 * block quantization applies once at the final scale. Same return contract. */
int vice_upscale_progressive(const unsigned char* in, int w, int h, int ch, int scale,
                             unsigned char* out);

/* ABI v5: Ordered dither at quantization (Bayer 8×8). mode=0 → none (legacy
 * path, bit-identical to vice_upscale); mode=1 → ordered (kills 8-bit banding
 * in smooth gradients). Same return contract as vice_upscale. */
int vice_upscale_dithered(const unsigned char* in, int w, int h, int ch, int scale,
                          unsigned char* out, int mode);

/* ABI v6: 16-bit reconstruction. Same contract as vice_upscale (ch = 1, 3 or 4;
 * scales 2, 3, 4, 8 — 4 and 8 staged) but samples are unsigned 16-bit, 0..65535,
 * and the exact block-sum guarantee is enforced at 16-bit granularity: every
 * s×s output block sums to exactly s² × the source sample.
 *
 * The reconstruction itself runs in 0..255 level units (sample/257, exact since
 * 65535 = 255×257), so eta2 and the descriptor thresholds keep their calibrated
 * meaning and a u16 image whose samples are all k×257 reproduces the 8-bit
 * result scaled by k, bit for bit. Precision above 8 bits is therefore carried
 * by the quantiser and the target, not by re-tuning the engine. */
int vice_upscale_u16(const uint16_t* in, int w, int h, int ch, int scale, uint16_t* out);

/* ABI v7: tiled 16-bit reconstruction. Same contract as vice_upscale_ranged
 * (scales 2, 3, 4; the per-channel clamp range is supplied by the caller so
 * tiles stitch exactly), with 16-bit samples and 16-bit exact sums. The clamp
 * range is in 16-bit sample units (0..65535), not the engine's internal levels. */
int vice_upscale_ranged_u16(const uint16_t* in, int w, int h, int ch, int scale,
                            uint16_t* out, const double* clamp_lo_hi);

/* ABI v8: noise tolerance, OPT-IN and NOT covered by the range guarantee.
 *
 * The default entries pin every block mean to the observation, which bakes
 * sensor noise into the output. These relax the data term to |DHx - y| <= eps
 * instead (soft-thresholded before back-projection, no projection after), so
 * block sums are deliberately NOT exact and the result does not downscale back
 * to the input. eps is the declared noise level in the buffer's own sample units
 * (0..255 or 0..65535); pass 0 to reduce to plain (unprojected) back-projection.
 *
 * Measured on the Kodak corpus with synthetic noise (see tools/eval/check-noise.mjs):
 * +0.33 dB at sigma 8 and +0.83 dB at sigma 16 when eps is near the true level,
 * against a clean-input cost of about 0.02 dB. eps is NOT estimated in-engine —
 * it must come from the caller (the studio derives it from EXIF ISO). Scales
 * 2, 3, 4, 8 (4 and 8 staged). */
int vice_upscale_noisy(const uint8_t* in, int w, int h, int ch, int scale,
                       uint8_t* out, double eps);
int vice_upscale_noisy_u16(const uint16_t* in, int w, int h, int ch, int scale,
                           uint16_t* out, double eps);

/* ABI v9: signal-dependent noise tolerance. eps is not one number in a real
 * frame -- shot noise grows with signal -- so this thresholds by
 * eps(y) = k * sqrt(a*y + b) per sample (y in 0..255 levels, k typically 0.5).
 * Same waiver as vice_upscale_noisy: no exact block sums. */
int vice_upscale_noisy_shot(const uint8_t* in, int w, int h, int ch, int scale,
                            uint8_t* out, double a, double b, double k);

/* ABI v10: tiled noise tolerance. Same waiver as vice_upscale_noisy, with the
 * ranged contract: clamp_lo_hi is the GLOBAL per-channel range (2 x ch doubles,
 * byte units) so tiles reconstruct exactly as they would whole-image. Scales
 * 2, 3, 4. */
int vice_upscale_ranged_noisy(const uint8_t* in, int w, int h, int ch, int scale,
                              uint8_t* out, double eps, const double* clamp_lo_hi);

/* RMS forward residual ‖DHx−y‖ of the last vice_upscale* call, in levels
 * (shared by the 8-bit and 16-bit paths). */
double vice_last_residual(void);

#ifdef __cplusplus
}
#endif
