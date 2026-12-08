// One constructor for every worker that loads the WASM core.
//
// The ABI handshake cannot live inside the worker: a dedicated worker has no
// `window`, sessionStorage or location.reload. engine.ts posts `abiMismatch`
// on a failed load and `abiOk` on a successful one; this main-thread factory
// owns the reload marker so it is cleared exactly when a load succeeds.
const RELOAD_KEY = "vice:abi-reload";

// Per-document latch: several pool workers can load the stale core at once
// (a tiled run fills every lane), and only the first detection may act.
let reloading = false;

function clearReloadMarker(): void {
  try {
    sessionStorage.removeItem(RELOAD_KEY);
  } catch {
    /* storage blocked */
  }
}

function reloadOnce(abi: number): void {
  if (reloading) return;
  try {
    // A marker means this document already reloaded once and still found a
    // mismatch: surface the engine's error instead of looping.
    if (sessionStorage.getItem(RELOAD_KEY)) return;
    sessionStorage.setItem(RELOAD_KEY, String(abi));
  } catch {
    // Without a persistent marker a reload could loop forever. Do not reload;
    // let the explicit ABI error reach the user.
    return;
  }
  reloading = true;
  void navigator.serviceWorker?.getRegistration?.().then((r) => r?.update()).catch(() => {});
  window.location.reload();
}

export function spawnViceWorker(): Worker {
  const worker = new Worker(new URL("../workers/vice.worker.ts", import.meta.url), {
    type: "module",
  });
  worker.addEventListener("message", (ev: MessageEvent) => {
    const msg = ev.data as { type?: unknown; abi?: unknown } | null;
    if (msg?.type === "abiMismatch" && typeof msg.abi === "number") reloadOnce(msg.abi);
    else if (msg?.type === "abiOk") clearReloadMarker();
  });
  return worker;
}
