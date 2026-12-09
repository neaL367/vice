#!/bin/bash
# WASM build: single-thread guarded-loop core for slab workers.
# Requires emsdk 6.0.12 (pinned: the WASM binary is committed, so a rebuild with a
# different emsdk must be a deliberate version bump). Activate with D:/emsdk/emsdk_env.sh.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/web/public/wasm"
mkdir -p "$OUT"
if ! em++ --version 2>&1 | head -1 | grep -q "6\.0\.12"; then
  echo "error: emsdk $(em++ --version 2>&1 | head -1), expected 6.0.12 (pinned)" >&2
  exit 1
fi
em++ -O3 -msimd128 -flto -std=c++20 \
  -I "$ROOT/core/include" \
  "$ROOT/core/src/"*.cpp \
  "$ROOT/tools/wasm/entry.cpp" \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s EXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU16"]' \
  -s EXPORTED_FUNCTIONS='["_vice_abi_version","_vice_upscale","_vice_upscale_progressive","_vice_upscale_u16","_vice_upscale_noisy","_vice_upscale_noisy_u16","_vice_upscale_ranged_noisy","_vice_upscale_ranged_u16","_vice_upscale_ranged","_vice_upscale_burst","_vice_upscale_ranged_progressive","_vice_upscale_psf","_vice_psf_last_residual","_vice_last_residual","_malloc","_free"]' \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=67108864 \
  -s FILESYSTEM=0 \
  -s ENVIRONMENT=web,worker,node \
  -s ASSERTIONS=0 \
  -o "$OUT/core.js"
ls -la "$OUT"