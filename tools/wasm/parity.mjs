// Parity guard: the committed WASM core must reproduce the native core.
//
// The WASM binary in web/public/wasm is build output, but it is committed
// because the deploy target has no emsdk. That makes it the only engine code
// most users ever run — and nothing was checking that it still matches
// core/src. A stale binary is silent: same API, same block sums, different
// pixels.
//
// Two independent checks:
//   1. Version: wasm ABI == VICE_ABI_VERSION in core/include/vice.h.
//   2. Pixels: native vice_upscale.exe vs the wasm entry on the same PPM,
//      every supported scale. Natural images are built here (not read from
//      disk) so the gate needs no gitignored corpus.
//
// Envelope: worst byte diff <= 1 and PSNR >= 55 dB. Different compilers
// reassociate float sums, so bit-exactness is not available; a stale binary
// shows up at 35-45 dB with diffs of 10-46 levels (measured), far outside it.
//
// Run: node tools/wasm/parity.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import createCore from "../../web/public/wasm/core.js";

// fileURLToPath, not URL.pathname: pathname is percent-encoded and keeps the
// leading slash on Windows, so a checkout path containing spaces would break.
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
// VICE_NATIVE_CLI lets a reviewer point the guard at any native binary (used to
// prove the pixel half actually trips on a changed engine, not just passes).
const CLI = process.env.VICE_NATIVE_CLI || join(ROOT, "core/build/Release/vice_upscale.exe");
const HEADER = join(ROOT, "core/include/vice.h");
const SCALES = [2, 3, 4, 8];
const WORST_LIMIT = 1;
const PSNR_LIMIT = 55;

function fail(msg) {
  console.error("PARITY FAIL: " + msg);
  process.exit(1);
}

if (!existsSync(CLI)) fail(`native CLI missing at ${CLI} — build core first (cmake --build core/build --config Release)`);
if (!existsSync(HEADER)) fail("core/include/vice.h missing");

// --- 1. ABI version ------------------------------------------------------
const headerAbi = Number(readFileSync(HEADER, "utf8").match(/#define\s+VICE_ABI_VERSION\s+(\d+)/)?.[1]);
if (!Number.isInteger(headerAbi)) fail("could not read VICE_ABI_VERSION from vice.h");

const core = await createCore();
const wasmAbi = core._vice_abi_version();
if (wasmAbi !== headerAbi) {
  fail(
    `wasm ABI ${wasmAbi} != vice.h ABI ${headerAbi} — the committed wasm is stale. ` +
      "Rebuild it with core/wasm-build.ps1 (or .sh) and commit core.js + core.wasm.",
  );
}
console.log(`abi: wasm ${wasmAbi} == vice.h ${headerAbi} ok`);

// --- 2. Pixels -----------------------------------------------------------
// Deterministic "photo": gradients, hard edges, a smooth ramp and a texture
// patch, so kernels, the descriptor maps and the exact-sum quantiser all get
// exercised. 96x72 keeps 8x inside a second or two.
const W = 96;
const H = 72;
const rgb = new Uint8Array(W * H * 3);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    const grad = Math.round((x / (W - 1)) * 200 + (y / (H - 1)) * 40);
    const edge = x > 48 && y > 24 && y < 56 ? 60 : 0;
    const ramp = Math.round(30 * Math.sin((x + y) * 0.12));
    const tex = (x * 7 + y * 13) % 23;
    rgb[i] = Math.max(0, Math.min(255, grad + edge + ramp + tex));
    rgb[i + 1] = Math.max(0, Math.min(255, 255 - grad + ramp));
    rgb[i + 2] = Math.max(0, Math.min(255, Math.round((grad + edge) / 2) + tex));
  }
}

const tmp = mkdtempSync(join(tmpdir(), "vice-parity-"));
const inPpm = join(tmp, "in.ppm");
const outPpm = join(tmp, "out.ppm");
writeFileSync(inPpm, Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), Buffer.from(rgb)]));

let failed = 0;
try {
  for (const s of SCALES) {
    execFileSync(CLI, [inPpm, String(s), outPpm], { stdio: "ignore" });
    const ppm = readFileSync(outPpm);
    // P6 header: three newlines (magic/comment-free form the CLI writes).
    let nl = 0;
    let hdrEnd = 0;
    for (let i = 0; i < ppm.length; i++) {
      if (ppm[i] === 10 && ++nl === 3) {
        hdrEnd = i + 1;
        break;
      }
    }
    const native = ppm.subarray(hdrEnd);

    const ow = W * s;
    const oh = H * s;
    const pin = core._malloc(rgb.length);
    core.HEAPU8.set(rgb, pin);
    const pout = core._malloc(ow * oh * 3);
    const rc =
      s === 8
        ? core._vice_upscale_progressive(pin, W, H, 3, s, pout)
        : core._vice_upscale(pin, W, H, 3, s, pout);
    if (rc !== 0) fail(`wasm upscale failed at ${s}x (rc=${rc})`);
    const wasm = core.HEAPU8.slice(pout, pout + ow * oh * 3);
    core._free(pin);
    core._free(pout);

    if (native.length !== wasm.length) fail(`byte count mismatch at ${s}x: ${native.length} vs ${wasm.length}`);
    let worst = 0;
    let se = 0;
    for (let i = 0; i < native.length; i++) {
      const d = Math.abs(native[i] - wasm[i]);
      if (d > worst) worst = d;
      se += d * d;
    }
    const mse = se / native.length;
    const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
    const ok = worst <= WORST_LIMIT && psnr >= PSNR_LIMIT;
    console.log(
      `  ${s}x: worst diff ${worst} level(s), PSNR ${psnr.toFixed(2)} dB ` +
        `(limit: <=${WORST_LIMIT}, >=${PSNR_LIMIT}) ${ok ? "ok" : "FAIL"}`,
    );
    if (!ok) failed++;
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed > 0) {
  fail(
    `${failed} scale(s) outside the parity envelope — web/public/wasm/core.* does not match core/src. ` +
      "Rebuild with core/wasm-build.ps1 and commit the artifacts.",
  );
}
console.log("WASM PARITY PASS");
