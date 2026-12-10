# Build an experimental WASM core with kernel/stage-policy overrides.
#
#   powershell -File tools/eval/build-variant.ps1 -Out .scratch/probe/out/e1-bicubic/core.js `
#       -BpKernel Bicubic
#   powershell -File tools/eval/build-variant.ps1 -Out ... -InitKernel Lanczos4
#   powershell -File tools/eval/build-variant.ps1 -Out ... -Stage2 2 -Stage4 6 -Stage8 8
#   powershell -File tools/eval/build-variant.ps1 -Out ... -Iters 0 -Eta2 0
#
# The output is a separate core.js; the committed core.js/core.wasm are never
# touched by an experiment. Score it with:
#   node tools/eval/bench-photos.mjs --engine <out/core.js> --no-gate --json <results.json>
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$InitKernel = "Lanczos3",
  [string]$BpKernel = "Bilinear",
  [string]$Stage2 = "",
  [string]$Stage4 = "",
  [string]$Stage8 = "",
  [string]$KaiserBeta = "6.0",
  [string]$Iters = "",
  [string]$Eta2 = "",
  [switch]$Quantizer,
  [switch]$BurstLocal
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$outFile = if ([System.IO.Path]::IsPathRooted($Out)) { $Out } else { Join-Path $root $Out }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $outFile) | Out-Null

if (-not (Get-Command em++ -ErrorAction SilentlyContinue)) {
  if (Test-Path "D:\emsdk\emsdk_env.ps1") {
    . "D:\emsdk\emsdk_env.ps1"
  } else {
    throw "em++ not found and D:\emsdk\emsdk_env.ps1 is missing"
  }
}
if (-not (Get-Command em++ -ErrorAction SilentlyContinue)) {
  # emsdk_env.ps1 sourced from Git Bash leaves POSIX-style PATH entries that
  # PowerShell cannot resolve; force the Windows paths explicitly.
  $env:PATH = "D:\emsdk;D:\emsdk\upstream\emscripten;" + $env:PATH
  $env:EMSDK = "D:/emsdk"
  $env:EMSDK_NODE = "D:\emsdk\node\24.19.0_64bit\node.exe"
  $env:EMSDK_PYTHON = "D:\emsdk\python\3.13.3_64bit\python.exe"
}
if (-not (Get-Command em++ -ErrorAction SilentlyContinue)) { throw "em++ still not found after emsdk setup" }
$version = (em++ --version 2>&1 | Select-Object -First 1)
if ($version -notmatch "6\.0\.12") { throw "emsdk $version, expected 6.0.12 (pinned)" }

$sources = @(Get-ChildItem (Join-Path $root "core/src") -Filter *.cpp | ForEach-Object { $_.FullName })
$sources += (Join-Path $root "tools/wasm/entry.cpp")
$include = Join-Path $root "core/include"

$defines = @(
  "-DVICE_INIT_KERNEL=Kernel::$InitKernel",
  "-DVICE_BP_KERNEL=Kernel::$BpKernel",
  "-DVICE_KAISER_BETA=$KaiserBeta"
)
if ($Stage2 -ne "") { $defines += "-DVICE_STAGE_ITERS_2=$Stage2" }
if ($Stage4 -ne "") { $defines += "-DVICE_STAGE_ITERS_4=$Stage4" }
if ($Stage8 -ne "") { $defines += "-DVICE_STAGE_ITERS_8=$Stage8" }
if ($Iters -ne "") { $defines += "-DVICE_ITERS=$Iters" }
if ($Eta2 -ne "") { $defines += "-DVICE_REG_ETA2=$Eta2" }
if ($Quantizer) { $defines += "-DVICE_EXPERIMENT_QUANTIZER=1" }
if ($BurstLocal) { $defines += "-DVICE_EXPERIMENT_BURST_LOCAL=1" }

Write-Host "Variant: init=$InitKernel bp=$BpKernel stages=$Stage2/$Stage4/$Stage8 iters=$Iters eta2=$Eta2 beta=$KaiserBeta quantizer=$Quantizer burstLocal=$BurstLocal"
em++ -O3 -msimd128 -flto -std=c++20 -I $include @defines @sources `
  -s MODULARIZE=1 -s EXPORT_ES6=1 `
  -s EXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU16"]' `
  -s EXPORTED_FUNCTIONS='["_vice_abi_version","_vice_upscale","_vice_upscale_progressive","_vice_upscale_u16","_vice_upscale_noisy","_vice_upscale_noisy_u16","_vice_upscale_ranged_noisy","_vice_upscale_ranged_u16","_vice_upscale_ranged","_vice_upscale_burst","_vice_upscale_ranged_progressive","_vice_upscale_psf","_vice_psf_last_residual","_vice_last_residual","_malloc","_free"]' `
  -s ALLOW_MEMORY_GROWTH=1 -s INITIAL_MEMORY=67108864 -s FILESYSTEM=0 `
  -s ENVIRONMENT=web,worker,node -s ASSERTIONS=0 -o $outFile
Write-Host "Wrote $outFile"
