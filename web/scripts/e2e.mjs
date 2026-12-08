// E2E runner that owns the web server instead of letting Playwright spawn it.
//
// Why: when Playwright starts the server itself, the run prints its results and
// then never exits on Node 24 / Windows — the runner waits on a child it cannot
// reap. Measured on this repo: every run that spawns the server hangs after
// "N passed"; every run where the server was already listening exits in ~2s
// with code 0. `next start` itself is single-process and dies cleanly on kill,
// so the fault is in the spawn/reap path, not in the server or its config.
//
// So this script starts the server, waits until it answers, and then runs
// Playwright with the server already up. Playwright sees the port in use,
// reuses it, and takes the path that is proven to exit.
//
//   bun run e2e            # or: node scripts/e2e.mjs --grep "burst"
//
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PORT ?? 3102);
const URL = `http://localhost:${PORT}`;

const isWindows = process.platform === "win32";

/** Kill a process and everything it spawned; a bare kill orphans the child. */
function killTree(child) {
  if (!child || child.killed) return;
  if (isWindows) {
    // taskkill /T walks the tree; the child alone would leave next.exe behind.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

async function waitForServer(deadlineMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    try {
      const res = await fetch(URL, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

const server = await startServer();

async function startServer() {
  // An already-running server on the port is reused DELIBERATELY (and said
  // out loud), never by accident: previously we always spawned one, it died
  // with EADDRINUSE (stdio ignored), and Playwright silently tested the old
  // build on the port.
  // Give a server that is already starting time to answer. The old 1.5s probe
  // could miss one, spawn a second, and then report the first as "stale".
  if (await waitForServer(5000)) {
    console.warn(`e2e: reusing the server already running on ${URL} (kill it if results look stale)`);
    return null;
  }
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "node_modules/next/dist/bin/next"), "start", "--port", String(PORT)],
    { cwd: ROOT, stdio: "ignore", detached: !isWindows, env: process.env },
  );
  let exited = null;
  child.on("exit", (code, signal) => { exited = { code, signal }; });
  if (!(await waitForServer())) {
    killTree(child);
    console.error(`e2e: server never answered on ${URL}`);
    process.exit(1);
  }
  // The answer may have come from a server that was already starting; give our
  // child a moment to report EADDRINUSE before trusting the URL.
  await new Promise((r) => setTimeout(r, 250));
  if (exited) {
    console.error(
      `e2e: the server we spawned exited (${JSON.stringify(exited)}) while another one answered on ${URL} — kill the stale server and retry`,
    );
    process.exit(1);
  }
  return child;
}

const cleanup = () => killTree(server);
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

// Server is up, so Playwright reuses it and never enters the hanging path.
const args = process.argv.slice(2);
const playwright = spawn(
  process.execPath,
  [path.join(ROOT, "node_modules/@playwright/test/cli.js"), "test", ...args],
  { cwd: ROOT, stdio: "inherit", env: { ...process.env, PORT: String(PORT) } },
);

const code = await new Promise((resolve) => playwright.on("exit", (c, sig) => resolve(c ?? (sig ? 1 : 0))));
cleanup();
process.exit(code);
