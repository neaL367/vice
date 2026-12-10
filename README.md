# Vice — deterministic image enlargement

Vice enlarges images with mathematics, not models. No neural nets, no training
data, no hallucination: a guarded reconstruction loop whose every output pixel
traces to the input through stated operations. It runs entirely on your device —
drop an image, pick 2×–8×, drag to compare against the original.

## Why it exists

Most upscalers are black boxes: impressive until they invent texture that was
never there. Vice takes the opposite position — every claim is a measurement,
every guarantee is enforced in code:

- **Range guarantee.** Each output block averages to exactly its source pixel.
  Downscale any result with any ordinary tool and you recover the input,
  pixel-for-pixel.
- **Residual guarantee.** The loop projects against the observation every pass;
  final forward residuals sit at ~1e-14.
- **Determinism.** Same bytes in, same bytes out across runs within each build.
  Cross-language parity is held to the documented envelopes, not byte identity:
  the TypeScript reference vs the C++ core stays within ≤2 levels at ringing
  zones, and native vs WASM within ≤1 level / ≥55 dB PSNR
  (`tools/wasm/parity.mjs`); compilers reassociate float sums.
- **Falsification discipline.** 20 hypotheses were killed in the open
  (linear-light, adaptive policies, tapered projection, multi-scale pyramid…)
  before the survivors shipped. What remains earned its place by measurement.

## The engine

Per channel, in float64: Lanczos-3 init → 4 guarded IBP passes (bilinear
residual upsample, edge-overshoot penalty, clamp to the observed range, exact
box projection) → integer-exact block quantization.

- Scales 2×/3× run single-stage; **4× stages 2→4** (+0.07 dB, no reversals);
  **8× chains 2→4→8**, each stage projecting against the original input.
- **16-bit I/O (ABI v6).** `vice_upscale_u16` takes and returns unsigned 16-bit
  samples and enforces the exact block-sum guarantee at 16-bit granularity. The
  reconstruction runs in the engine's native 0–255 level units (sample/257,
  exact since 65535 = 255×257), so no constant is re-tuned and an 8-bit image
  promoted to 16-bit reproduces the 8-bit result to within the finer rounding
  grid. Structure narrower than one 8-bit level survives end to end: on a 16-bit
  synthetic carrying 0.7-level detail the 16-bit path measures **63.34 dB**
  against **55.38 dB** for the 8-bit path (`node tools/eval/check-16bit.mjs`,
  which now covers scales 2/3/4/8).
  The studio takes 16-bit PNGs directly: samples are decoded at full depth
  (canvas would round them), the result is badged **16-bit** and downloads as a
  16-bit PNG. WebP/JPEG export stays 8-bit — neither format has a 16-bit form.
- **Overshoot regularization (retuned 2026-11).** The R_edge penalty suppresses
  ringing by pulling pixels back inside the LR-derived envelope before each
  projection. Raising `REG_ETA2_DEFAULT` 0.05 → 0.50 lifted mean PSNR **+0.15 dB
  at 2× / +0.13 dB at 4×** across the 24-image Kodak corpus with **zero**
  regressions (24/24 held at every value up to 2.0, response flat 0.5–2.0) and
  cut ringing 3.4× at 2×. Reproduce: `node tools/eval/bench-photos.mjs`.
- **JPEG/block awareness (H10), default off.** Detection and the gated boundary
  coupling are implemented and unit-gated, but measurement retired it from the
  product path: with the correction disabled PSNR rose +0.01 dB at 2× / +0.02 dB
  at 4× on clean inputs *and* +0.01 dB on JPEG-blocky LR inputs (ffmpeg q:v 8) —
  the case it exists for. The ±0.25-level cap is too small to pull a real block
  boundary back while the ratio gate fires on natural 8-grid content. `kDeblockEta3`
  in `api.cpp` re-enables it for experiments.
- **Noise tolerance (opt-in, ABI v8).** Noisy input is where the range guarantee
  costs the most: pinning every block mean to the observation pins the noise too.
  `vice_upscale_noisy` relaxes the data term to |DHx−y| ≤ ε instead, and the
  studio arms it from **EXIF ISO** (never from pixel statistics — a clean texture
  reads as noisy as a real ISO 3200 frame). Measured on the Kodak corpus at 2×:
  **+0.29 dB** at σ 8 uniform noise and **+0.22 dB** under the shot-noise regime
  the gate measures (σ 3→10.5; stronger shot noise measured up to +0.49 dB in
  the sweep documented in `tools/eval/README.md`), ≈+0.03 dB when enabled with
  ε=0 (no measurable cost), and −0.19 dB if the level is over-declared. Mild noise (σ≈2.5) gains
  nothing, so the studio offers the toggle only when the file carries an EXIF
  ISO and never auto-arms it (the constant is not yet calibrated against real
  camera files, and over-declaring costs fidelity). The engine also carries a
  signal-dependent threshold ε(y) = k·√(a·y+b), selected by passing shot_k > 0
  to `vice_upscale_ranged_noisy` (k = 0 gives the scalar form). It is gated but
  not the shipped default: it measures +0.260/+0.487 dB against a per-image
  tuned constant, i.e. robustness across ISO rather than a higher ceiling. It
  used to be a separate whole-image-only entry that nothing called and that had
  no tiled form; folding it into the tiled entry gave it both shapes.
  The studio never arms the mode by itself — with the constant still
  uncalibrated, an automatic switch could cost fidelity on a clean frame — and
  the dock states the ε it would apply before you turn it on. Large frames tile
  (`vice_upscale_ranged_noisy`, ABI v10): tiles carry the global clamp range and
  stitch bit-exactly against a whole-image run, so noise tolerance is not limited
  to small images. Results carry a "sums waived" badge because this
  path deliberately does not downscale back to its input.
- **Burst fusion.** Multi-frame sub-pixel registration with confidence gating,
  reconstructing a high-resolution frame from up to 8 low-light/burst captures.
- **High-throughput 4K pipeline.** Zero-allocation IBP inner loop with precomputed
  upsample plans, shared bilinear sampling in regularization maps with
  row-invariant geometry hoisted out of the expansion, WASM SIMD (f64x2) on the
  vertical sampler and the regularization update, and an instant mathematical
  bypass for constant/alpha channels (saving 25% compute on RGBA and 100% on
  flat tiles). The optimised paths keep each lane/expression in the scalar
  order, so output stays bit-identical (characterization 12/12); measured about
  15–25% end-to-end faster at 2×/4× versus the pre-optimisation engine.
- **Parallel multi-worker tiling.** Large inputs split into overlapping halo tiles;
  tiles are scheduled concurrently across a Web Worker pool scaling up to 8 CPU
  cores with real-time per-tile progress. Tiled output is bit-exact versus
  whole-image at 2×/3×/4× (the sample grid is tile-origin independent; gated by
  `node tools/wasm/tiling-check.mjs`).
- Measured quality: +0.52 dB over the best fixed kernel on Set5 2×, ringing
  down 3–6× on photos, loop ahead of fixed kernels on every Kodak image at
  4× and 8×. The reproducible half of that record lives in `tools/eval`:
  `bench-photos.mjs` gates mean PSNR, edge-band PSNR and ringing on the 24-image
  Kodak corpus (currently 27.377 dB / 21.301 dB / 0.160 levels-per-pixel over
  48 cases), and fails the build if any case drops >0.05 dB or rings >0.15
  more than its baseline. `--baselines` scores Lanczos-3, bicubic and Mitchell
  through the same exact-sum quantiser: the loop leads the best fixed kernel by
  **+0.18 dB at 2× and +0.18 dB at 4×** on that corpus (29.26 vs 29.08, 25.49
  vs 25.31).

## The studio

A single-surface comparison workspace:
- **Input:** Drag & drop single images or bursts, browse files, or paste directly
  from your clipboard (`Ctrl+V`).
- **Verify, on your own result:** one click checks every output block against the
  pixel it came from and reports `exact · N blocks` — the range guarantee,
  measured on the pixels you are looking at rather than asserted in a README. On
  the opt-in noise path it reports the deviation instead (`N/M off · max X`),
  because that path waives the guarantee on purpose.
- **Interactive inspection:** Drag the divider to reveal original vs enlarged,
  zoom and pan freely with high-DPI canvas rendering.
- **Measured memory ceiling.** The studio refuses a job by a byte model fitted to
  measured WASM heap growth, not by a guess: peak tracks float64 HR planes, so it
  depends on scale (≈2.5 / ≈5.7 / 8.7 / 9.1 measured planes per HR pixel at
  2/3/4/8×; the admission model rounds up to 4 / 8 / 9.5 / 10) and
  barely on channel count — 512² at 8× needs ~1.3 GB whether the image is RGBA or
  grayscale. The 768 MB ceiling caps a **whole-image** 8× run at 384 px; larger
  inputs use 256 px halo tiles through the tiled progressive entry, one lane
  under the cap, so 8× is no longer gated by input size.
  `tools/wasm/mem-check.mjs` re-measures the model and fails if it under-counts.
- **Control & cancellation:** Scale toggles (2×, 3×, 4×, 8×) with instant job
  cancellation to regain control on long runs. Batch mode processes multiple
  files sequentially and keeps every result for individual download.
- **Opt-in softness correction:** For lens-blurred inputs, the user declares σ
  and the engine reconstructs against a blurred forward model (+0.31 dB at
  σ=0.45 LR px). It costs ~7× more time, is capped to ≤512px inputs, and is
  badged "sums waived" — it deliberately waives exact block sums and is never
  auto-armed.
- **Export options:** Download in lossless **PNG**, high-efficiency **WebP**
  (~70% smaller), **AVIF**, or **JPEG** (with automatic alpha-background
  compositing). The filename always reflects the bytes the browser actually
  produced, so an unsupported AVIF/WebP encoder degrades to PNG honestly.
- **PWA & Offline:** Complete offline functionality via Service Worker caching
  and native standalone installation (`manifest.ts`, vector icons). 100% browser-local,
  zero telemetry, zero server dependencies.

> `research/`, `.agents/`, `.scratch/`, `docs/` are local-only by policy and
> never pushed — see `.gitignore`. Datasets under `tools/eval/data/` likewise.

## Layout

```
vice/
├─ research/          # math program: reference TS, battery, benches, verdicts
│  ├─ REPORT.md                 # iteration synthesis (start here)
│  ├─ falsification.md          # every verdict + 20 killed hypotheses
│  ├─ ref/                      # zero-dependency TS reference (64 tests)
│  └─ results/                  # benchmark tables (battery, Kodak, full sets)
├─ core/              # C++20 engine (ABI 12)
│  ├─ include/vice.h            # C ABI: upscale, tiled, progressive, burst, noisy, PSF
│  ├─ src/                      # kernels, forward, descriptors, burst,
│  │                            # regularization, ibp, progressive, color, api
│  ├─ tests/test_all.cpp        # native gates incl. tile bit-exactness & burst
│  ├─ apps/vice_upscale.cpp     # PPM CLI (validation bridge)
│  ├─ wasm-build.sh             # em++ bash build script
│  └─ wasm-build.ps1            # em++ PowerShell build script (Windows)
├─ tools/wasm/        # entry.cpp, smoke/parity/tiling/memory/characterization, bench
├─ web/               # Next.js 16.5 + React 19.3 studio (bun, Turbopack)
├─ web/app/           # PWA manifest, viewport metadata, service worker register
├─ web/domain/        # shared vocabulary: image/job types, policy, typed errors
├─ web/engine/        # plan/execute facade, tiling, memory model, worker protocol
├─ web/application/   # workspace session: job lifecycle, options, batch, errors
├─ web/platform/      # decode/export adapters: canvas, 16-bit PNG, encoders
├─ web/features/      # React studio: workspace, viewport, controls, dropzone
├─ web/lib/           # codecs and pure helpers: PNG, EXIF, 16-bit samples, verify
└─ tools/eval/data/   # gitignored datasets (Kodak, Set5/14, BSD100, Urban100)
```

## Verify it yourself

```bash
bun run test                             # gate that works on a fresh clone (golden)
bun run test:ref                         # reference suite (64 tests; needs local research/)
cmake -S core -B core/build -G "Visual Studio 17 2022" -A x64
cmake --build core/build --config Release
./core/build/Release/vice_tests.exe      # zero warnings, ALL PASS
powershell -File core/wasm-build.ps1     # or bash core/wasm-build.sh (needs emsdk)
node tools/wasm/smoke.mjs                # ABI + residual + exact block sums
node tools/wasm/bench.mjs                # informational: median 2x/4x/8x wall time
node tools/wasm/parity.mjs               # committed WASM vs native core (pixels + ABI)
node tools/wasm/mem-check.mjs            # measured heap vs the engine's memory model
node tools/wasm/tiling-check.mjs         # tiled-vs-whole agreement (bit-exact, inf dB)
cd web && bun install && bun run lint    # ESLint + TypeScript check
```

Reference numbers stand for the core: the C++ port cross-validates against the
TypeScript reference within the exact-sum envelope (≤2 levels at ringing
zones), and the WASM binary is rebuilt from the same sources the tests gate.
