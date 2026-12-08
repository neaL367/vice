import { defineConfig } from "@playwright/test";

// Port 3102 rather than 3000 so a dev server can run alongside the suite.
const PORT = Number(process.env.PORT ?? 3102);
const baseURL = `http://localhost:${PORT}`;

/**
 * Run with `bun run e2e` (scripts/e2e.mjs), which starts the server and then
 * invokes Playwright. That ordering matters: when Playwright spawns the server
 * itself, the run reports its results and then never exits on Node 24 /
 * Windows. With the server already listening, Playwright reuses it and exits
 * in ~2s — measured both ways on this repo.
 *
 * The webServer block below still exists so `bunx playwright test` works on its
 * own (CI, editor integrations); it is the path that hangs locally, hence the
 * wrapper.
 */
export default defineConfig({
  testDir: "./e2e",
  // Heavy tiled/burst cases need more than the per-assertion budget below; a
  // 120s ceiling used to clamp a 180s visibility wait to dead code.
  timeout: 240_000,
  forbidOnly: !!process.env.CI,
  retries: 0,
  outputDir: "test-results/",
  use: {
    baseURL,
    // Google Chrome, not Playwright's bundled Chromium: the suite runs on the
    // same engine the studio ships against. CI has no Chrome, so it falls back.
    channel: process.env.CI ? undefined : "chrome",
    launchOptions: { args: ["--no-sandbox"] },
    // retry-with-trace records nothing when retries are 0 (the local default).
    trace: "retain-on-failure",
  },
  webServer: {
    // Wait on the URL, not the port: a bound socket is not a server that
    // answers, and Next binds before it can serve.
    command: `node node_modules/next/dist/bin/next start --port ${PORT}`,
    url: baseURL,
    timeout: 120_000,
    reuseExistingServer: true,
  },
});
