// Vice service worker: the studio is browser-local by design — this makes
// offline a real property instead of an accident. Precache the shell + WASM
// core on install (covers first-visit-then-offline); runtime cache-first for
// same-origin GETs (JS chunks, WASM); network-first for navigations so an
// online load always boots fresh HTML and can never stick on a stale shell —
// cache fallback only serves reloads that truly fail (offline/dev restart).
// Version the cache name to roll forward; old caches are purged on activate,
// which also heals clients stuck on a previous version's entries. The name is
// rewritten by scripts/generate-sw-precache.mjs from a hash of the precached
// assets' CONTENT, so a rebuild that changes the wasm (same URL, same chunk
// names) still updates the worker instead of serving stale bytes forever.
const CACHE = "vice-786919e49783";
const PRECACHE = ["/","/wasm/core.js","/wasm/core.wasm","/favicon.ico","/icon.svg","/manifest.webmanifest","/_next/static/chunks/0cz1d0mv5g_q7.js","/_next/static/chunks/0uyl-6artxdov.js","/_next/static/chunks/1jj068hno147f.js","/_next/static/chunks/1ns6smzz0vpvs.js","/_next/static/chunks/1pjxzz0efzdkp.js","/_next/static/chunks/25ocqb32mutkc.css","/_next/static/chunks/3-tnfsmfboyis.js","/_next/static/chunks/3mek53snp3sju.js","/_next/static/chunks/3vabu0-g5ebln.js","/_next/static/chunks/40x24_svp_9bi.js","/_next/static/chunks/turbopack-0tk76v_9mjztm.js","/_next/static/chunks/turbopack-2lihmh2pdnr2x.js","/_next/static/media/07c7676b89ed2778-s.p.2bn3s6zvc0dyp.woff2","/_next/static/media/2fb76073e23fd9e4-s.3lvt2whj97whp.woff2","/_next/static/media/45462fd7b7c12654-s.0k62hbripvv8p.woff2","/_next/static/media/46a9e2f250689b4a-s.0-dom-5bn10r2.woff2","/_next/static/media/6131cbbf5549afa2-s.2uwcyprjm3xu3.woff2","/_next/static/media/76b70a1dbe058eb5-s.1y4-pdgsjb-pw.woff2","/_next/static/media/ba63f6a0e436df8e-s.3-6t-g6q0vh0a.woff2","/_next/static/chunks/turbopack-worker-1hrsqshz0gfey.js#params=%5B%5B%22%2F_next%2Fstatic%2Fchunks%2Fturbopack-2lihmh2pdnr2x.js%22%2C%22%2F_next%2Fstatic%2Fchunks%2Fturbopack-0tk76v_9mjztm.js%22%2C%22%2F_next%2Fstatic%2Fchunks%2F3vabu0-g5ebln.js%22%5D%2C%22%22%2C%22%2F_next%2F%22%2Cnull%2Cnull%5D"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // One missing URL must not discard the whole offline shell: addAll is
      // atomic, so a single stale entry used to leave nothing cached at all.
      .then((c) => Promise.allSettled(PRECACHE.map((u) => c.add(u))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      // Only purge THIS app's caches: the origin may host other tools whose
      // cache-first navigation data must not be deleted by a Vice deploy.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("vice-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // fonts/CDN stay network
  if (req.mode === "navigate") {
    // Reloads must work offline: try network, fall back to cached shell.
    event.respondWith(
      fetch(req)
        .then((res) => {
          // A redirected response cannot be served back for this request later
          // (the response URL no longer matches), so it is never cached.
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          // Never cache failed/redirected responses — a poisoned cache-first
          // entry would serve the error forever.
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
