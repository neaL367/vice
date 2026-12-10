# WASM build for Windows PowerShell using emsdk
$ErrorActionPreference = "Stop"
$ROOT = Split-Path -Parent $PSScriptRoot
$OUT = Join-Path $ROOT "web/public/wasm"

if (-not (Test-Path $OUT)) {
    New-Item -ItemType Directory -Path $OUT -Force | Out-Null
}

if (-not (Get-Command em++ -ErrorAction SilentlyContinue)) {
    # Set the Windows paths explicitly instead of dot-sourcing emsdk_env.ps1:
    # under a Git-Bash-influenced session that script writes POSIX-style PATH
    # entries ("/d/emsdk:..."), which PowerShell cannot resolve. These paths are
    # the pinned emsdk layout and deterministic on purpose.
    $env:PATH = "D:\emsdk;D:\emsdk\upstream\emscripten;D:\emsdk\node\24.19.0_64bit;D:\emsdk\python\3.13.3_64bit;" + $env:PATH
    $env:EMSDK = "D:/emsdk"
    $env:EMSDK_NODE = "D:\emsdk\node\24.19.0_64bit\node.exe"
    $env:EMSDK_PYTHON = "D:\emsdk\python\3.13.3_64bit\python.exe"
}

# The WASM binary is committed, so rebuilds must be reproducible: pin emsdk.
# Checked after the env setup above, so em++ is already on PATH.
$EMSCRIPTEN_VERSION = (em++ --version 2>&1 | Select-Object -First 1)
if ($EMSCRIPTEN_VERSION -notmatch "6\.0\.12") {
  throw "emsdk $EMSCRIPTEN_VERSION, expected 6.0.12 (pinned)"
}

# Every source in core/src, so the list cannot drift from CMakeLists.txt, plus
# the wasm entry point. (A stale object for a removed source used to survive in
# the native build tree; a hardcoded list is the same failure mode.)
$sources = @(Get-ChildItem (Join-Path $ROOT "core/src") -Filter *.cpp | ForEach-Object { $_.FullName })
$sources += (Join-Path $ROOT "tools/wasm/entry.cpp")

$includeDir = Join-Path $ROOT "core/include"
$outFile = Join-Path $OUT "core.js"

Write-Host "Compiling WASM core to $outFile..."
em++ -O3 -msimd128 -flto -std=c++20 `
    -I "$includeDir" `
    @sources `
    -s MODULARIZE=1 `
    -s EXPORT_ES6=1 `
    -s EXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU16"]' `
    -s EXPORTED_FUNCTIONS='["_vice_abi_version","_vice_upscale","_vice_upscale_progressive","_vice_upscale_u16","_vice_upscale_noisy","_vice_upscale_noisy_u16","_vice_upscale_ranged_noisy","_vice_upscale_ranged_u16","_vice_upscale_ranged","_vice_upscale_burst","_vice_upscale_ranged_progressive","_vice_upscale_psf","_vice_psf_last_residual","_vice_last_residual","_malloc","_free"]' `
    -s ALLOW_MEMORY_GROWTH=1 `
    -s INITIAL_MEMORY=67108864 `
    -s FILESYSTEM=0 `
    -s ENVIRONMENT=web,worker,node `
    -s ASSERTIONS=0 `
    -o "$outFile"

Write-Host "Build complete:"
Get-ChildItem -Path $OUT