// Native throughput probe for the release CLI.
//
// Generates a deterministic PPM, runs vice_upscale.exe N times per scale and
// reports the median wall time. Used to compare build variants (e.g. AVX2 on vs
// off) before committing to an explicit SIMD path; the CLI is the same engine
// the tests gate, so a win here is a win in the product kernel.
//
//   node tools/eval/bench-native.mjs                 # default 1024x1024, 2x/4x
//   VICE_CLI=path node tools/eval/bench-native.mjs --size 512 --runs 7
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const SIZE = arg("size", 1024);
const RUNS = arg("runs", 5);
const SCALES = [2, 4];
const CLI = process.env.VICE_CLI
  ? resolve(process.env.VICE_CLI)
  : resolve("core/build/Release/vice_upscale.exe");

// Deterministic photo-like RGB: gradient, edges, texture so kernels and
// regularization do representative work.
const rgb = Buffer.alloc(SIZE * SIZE * 3);
for (let y = 0; y < SIZE; y++)
  for (let x = 0; x < SIZE; x++) {
    const i = (y * SIZE + x) * 3;
    const v = 90 + Math.round(70 * Math.sin(x / 41)) + Math.round(40 * Math.sin(y / 17)) +
      (x > SIZE / 2 ? 60 : 0) + ((x * 7 + y * 13) % 19);
    const c = Math.max(0, Math.min(255, v));
    rgb[i] = c;
    rgb[i + 1] = Math.max(0, Math.min(255, 220 - c));
    rgb[i + 2] = Math.max(0, Math.min(255, Math.round(c / 2) + ((x + y) % 11)));
  }

const dir = mkdtempSync(join(tmpdir(), "vice-bench-"));
const inPpm = join(dir, "in.ppm");
writeFileSync(inPpm, Buffer.concat([Buffer.from(`P6\n${SIZE} ${SIZE}\n255\n`), rgb]));

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

console.log(`cli: ${CLI}\ninput: ${SIZE}x${SIZE} RGB, runs: ${RUNS}`);
for (const scale of SCALES) {
  const out = join(dir, `out${scale}.ppm`);
  execFileSync(CLI, [inPpm, String(scale), out], { stdio: "ignore" }); // warm
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    execFileSync(CLI, [inPpm, String(scale), out], { stdio: "ignore" });
    times.push(performance.now() - t0);
  }
  const ms = median(times);
  const mp = (SIZE * SIZE * scale * scale) / 1e6;
  console.log(`  ${scale}x: median ${ms.toFixed(0)} ms  (${(mp / (ms / 1000)).toFixed(1)} MP/s output)`);
}
rmSync(dir, { recursive: true, force: true });
