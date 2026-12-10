// Vice WASM core surface (ABI 12). The Emscripten glue is served from
// public/wasm at runtime (non-literal runtime-only dynamic import in
// lib/engine.ts), so it has no bundled types; this declares what the
// engine layer may call. Kept in sync with core/wasm-build.ps1
// EXPORTED_FUNCTIONS.
export interface ViceCore {
  readonly HEAPU8: Uint8Array<ArrayBuffer>;
  readonly HEAPU16: Uint16Array<ArrayBuffer>;
  readonly _malloc: (n: number) => number;
  readonly _free: (p: number) => void;
  readonly _vice_abi_version: () => number;
  readonly _vice_last_residual: () => number;
  readonly _vice_upscale: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
  ) => number;
  readonly _vice_upscale_ranged: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    clampLoHiPtr: number,
  ) => number;
  // ABI v6: 16-bit samples, same contract; scales 2, 3, 4, 8 (4 and 8 staged).
  readonly _vice_upscale_u16: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
  ) => number;
  // ABI v7: tiled 16-bit reconstruction (clamp range in 16-bit sample units).
  readonly _vice_upscale_ranged_u16: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    clampLoHiPtr: number,
  ) => number;
  // ABI v8/10: opt-in noise tolerance (guarantee waived on this path).
  readonly _vice_upscale_noisy: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    eps: number,
  ) => number;
  readonly _vice_upscale_noisy_u16: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    eps: number,
  ) => number;
  // ABI v10: tiled noise tolerance (global clamp range, byte units).
  // shot_k > 0 selects the signal-dependent threshold eps(y) = k*sqrt(a*y+b);
  // shot_k == 0 uses the scalar eps. Pass zeros for the scalar form.
  readonly _vice_upscale_ranged_noisy: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    eps: number,
    clampLoHiPtr: number,
    shotA: number,
    shotB: number,
    shotK: number,
  ) => number;
  readonly _vice_upscale_progressive: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
  ) => number;
  readonly _vice_upscale_ranged_progressive: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    clampLoHiPtr: number,
  ) => number;
  readonly _vice_upscale_burst: (
    frameTablePtr: number,
    n: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    shiftsPtr: number, // 0 = NULL (in-core registration + gating)
  ) => number;
  // Optional H11 extension: PSF-aware reconstruction. Waives exact sums.
  readonly _vice_upscale_psf?: (
    inPtr: number,
    w: number,
    h: number,
    ch: number,
    scale: number,
    outPtr: number,
    sigma: number,
    iters: number,
    eta2: number,
  ) => number;
  readonly _vice_psf_last_residual?: () => number;
}