// WASM entry point: the C++ core is compiled directly from core/src by the
// build scripts (no extra symbols needed). Emscripten exports only the ABI
// functions listed in wasm-build.sh / .ps1.
#include "vice.h"
