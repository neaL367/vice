// WASM throughput probe: median wall time for the product entries on a
// deterministic photo-like RGB image. Informational, not a gate: the SIMD
// pilot used it to compare builds in the same process. Run the module twice
// (old/new) if you need an A/B; medians of alternating runs are the stable
// comparison, single-run numbers drift by several percent with CPU state.
//
//   node tools/wasm/bench.mjs              # 512x512, 3 runs, scales 2/4/8
//   node tools/wasm/bench.mjs 1024 5       # larger input, more runs
import path from "node:path";
import { pathToFileURL } from "node:url";

const SIZE = Number(process.argv[2] ?? 512);
const RUNS = Number(process.argv[3] ?? 3);
const ENGINE = path.resolve("web/public/wasm/core.js");

const mod = await import(pathToFileURL(ENGINE).href);
const core = await mod.default();
const abi = core._vice_abi_version();
if (abi !== 12) throw new Error(`ABI ${abi}, want 12`);

const rgb = new Uint8Array(SIZE * SIZE * 3);
for (let y = 0; y < SIZE; y++)
  for (let x = 0; x < SIZE; x++) {
    const i = (y * SIZE + x) * 3;
    const v = 90 + 70 * Math.sin(x / 41) + 40 * Math.sin(y / 17) +
      (x > SIZE / 2 ? 60 : 0) + ((x * 7 + y * 13) % 19);
    const c = Math.max(0, Math.min(255, Math.round(v)));
    rgb[i] = c;
    rgb[i + 1] = Math.max(0, Math.min(255, 220 - c));
    rgb[i + 2] = Math.max(0, Math.min(255, Math.round((c / 2 + ((x + y) % 11)) % 256)));
  }

const pin = core._malloc(rgb.length);
core.HEAPU8.set(rgb, pin);
console.log(`abi=${abi} input=${SIZE}x${SIZE} RGB runs=${RUNS}`);
for (const scale of [2, 4, 8]) {
  const ow = SIZE * scale, oh = ow;
  const pout = core._malloc(ow * oh * 3);
  if (!pout) { console.log(`  ${scale}x: OOM`); continue; }
  const run = () => {
    const t0 = performance.now();
    const rc = scale === 8
      ? core._vice_upscale_progressive(pin, SIZE, SIZE, 3, scale, pout)
      : core._vice_upscale(pin, SIZE, SIZE, 3, scale, pout);
    const ms = performance.now() - t0;
    if (rc !== 0) throw new Error(`rc=${rc} at ${scale}x`);
    return ms;
  };
  run(); // warm
  const times = [];
  for (let i = 0; i < RUNS; i++) times.push(run());
  times.sort((a, b) => a - b);
  const ms = times[Math.floor(times.length / 2)];
  const mp = (ow * oh) / 1e6;
  console.log(`  ${scale}x: median ${ms.toFixed(0)} ms (${(mp / (ms / 1000)).toFixed(2)} MP/s)`);
  core._free(pout);
}
core._free(pin);
