// User-facing processing policy that is pure data, not UI or engine state.
//
// The ISO mapping is deliberately conservative and easy to replace; keeping it
// here means the session, the dock copy and the gates can share one definition
// without importing the EXIF parser.

/**
 * sigma ≈ 0.9 * sqrt(ISO/100) levels; eps is the half-sigma the engine wants.
 *
 * The 0.9 is NOT calibrated against real camera files — it is a plausibility
 * argument. tools/eval/calibrate-iso.mjs measures the real relationship from a
 * folder of ISO-tagged photos and prints the constant to use. Treat
 * over-declaration as the risk to avoid: it costs ~0.19 dB on a clean image, so
 * the UI never auto-arms the mode and always shows the eps it would apply.
 */
export function epsFromIso(iso: number): number {
  if (!Number.isFinite(iso) || iso <= 0) return 0;
  const sigma = 0.9 * Math.sqrt(iso / 100);
  return Math.min(24, Math.max(0, 0.5 * sigma));
}
