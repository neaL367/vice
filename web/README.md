# Vice — studio

The Next.js 16 studio for the Vice engine. Product documentation lives in the
[repository README](../README.md); this file covers only working on the app.

## Run

```bash
bun install
bun run dev          # http://localhost:3000
```

The engine is a committed WebAssembly build in `public/wasm` (there is no emsdk
on the deploy target), loaded at runtime by `lib/engine.ts` inside a Web Worker.
If you change anything under `core/`, rebuild it and commit both artifacts:

```bash
../core/wasm-build.ps1        # or ../core/wasm-build.sh
node ../tools/wasm/parity.mjs # fails if the binary no longer matches core/src
```

## Check

```bash
bun run lint                  # ESLint (includes the React hooks rules)
bunx tsc --noEmit             # types
bun run build                 # production build + service-worker precache
bunx playwright test          # e2e; serve a fresh `bun run build` first
```

Playwright reuses an existing server on port 3102, so a stale `next start` from
an earlier session can silently serve old chunks. Kill it if a run hangs with no
test output.

## Layout

- `app/` — PWA shell, manifest, service-worker registration.
- `features/studio/` — the workspace: job state machine, controls, viewport.
- `lib/` — engine wrapper (WASM, tiling, memory model), PNG I/O, EXIF, verify.
- `workers/vice.worker.ts` — message protocol; one WASM core per worker.
