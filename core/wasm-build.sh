#!/bin/bash
# WASM build: single-thread guarded-loop core for slab workers.
# Requires emsdk on PATH (run D:/emsdk/emsdk_env.sh first or set EMSDK).
# Output: web/public/wasm/core.{js,wasm} (committed so deploys work w/o emsdk).
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/web/public/wasm"
mkdir -p "$OUT"
em++ -O3 -msimd128 -flto -std=c++20 \
  -I "$ROOT/core/include" \
  "$ROOT/core/src/kernels.cpp" \
  "$ROOT/core/src/forward.cpp" \
  "$ROOT/core/src/descriptors.cpp" \
  "$ROOT/core/src/regularization.cpp" \
  "$ROOT/core/src/ibp.cpp" \
  "$ROOT/core/src/noisy.cpp" \
  "$ROOT/core/src/progressive.cpp" \
  "$ROOT/core/src/burst.cpp" \
  "$ROOT/core/src/color.cpp" \
  "$ROOT/core/src/api.cpp" \
  "$ROOT/tools/wasm/entry.cpp" \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s EXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU16"]' \
  -s EXPORTED_FUNCTIONS='["_vice_abi_version","_vice_upscale","_vice_upscale_progressive","_vice_upscale_u16","_vice_upscale_noisy","_vice_upscale_noisy_u16","_vice_upscale_noisy_shot","_vice_upscale_ranged_noisy","_vice_upscale_ranged_u16","_vice_upscale_ranged","_vice_upscale_burst","_vice_last_residual","_vice_build_info","_malloc","_free"]' \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=67108864 \
  -s FILESYSTEM=0 \
  -s ENVIRONMENT=web,worker,node \
  -s ASSERTIONS=0 \
  -o "$OUT/core.js"
ls -la "$OUT"