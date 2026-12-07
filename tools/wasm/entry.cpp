// WASM entry point: links the vice static core with Emscripten exports.
// The export list lives in core/wasm-build.sh / .ps1 (source of truth); the JS
// glue is MODULARIZE+ES6. Buffers cross the boundary as WASM-heap pointers; the
// worker owns layout.
#include "vice.h"

#ifdef __cplusplus
extern "C" {
#endif

// Version string for the UI/about surface (informational only, not a contract).
const char* vice_build_info(void) { return "vice-wasm guarded-loop ref port"; }

#ifdef __cplusplus
}
#endif
