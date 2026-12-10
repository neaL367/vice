// Post-build: fold every emitted static chunk into the service worker's
// precache list so a first visit can go fully offline, including pool worker
// boots. The turbopack worker container needs its #params fragment (the
// bundle's bootstrap config) on the PRECACHED entry too, or the offline
// worker boots without it and throws "Missing worker bootstrap config".
// Precaching the container without the fragment actually breaks offline
// spawn (hashless location), so it is withheld from the plain list.
//
// Discovery is resilient to CI layouts: prefer .next/static/chunks, fall back
// to a recursive scan of .next/static, and finally to chunk names scraped from
// Build manifests. If nothing is found, the deploy still passes (best-effort
// precache; offline stays degraded, nothing crashes).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const webDir = path.resolve(import.meta.dirname, "..");
const nextDir = path.join(webDir, ".next");
const swPath = path.join(webDir, "public", "sw.js");
// The manifest is linked by the shell and needed for install metadata offline.
const MANUAL = ["/", "/wasm/core.js", "/wasm/core.wasm", "/favicon.ico", "/icon.svg", "/manifest.webmanifest"];

const log = (...m) => console.log("[sw-precache]", ...m);

const chunksDir = path.join(nextDir, "static", "chunks");

function scanStatic() {
  // Only `.next/static` maps to public `/_next/static/...` URLs; server
  // output (e.g. .next/server/chunks) would precache unservable paths.
  const staticDir = path.join(nextDir, "static");
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && /\.(js|css|woff2?|ttf)$/.test(e.name)) out.push(p);
    }
  };
  if (fs.existsSync(staticDir)) walk(staticDir);
  return out;
}

// Chunk names referenced by build manifests, relative to .next/ ("static/...").
function manifestChunks() {
  const out = new Set();
  for (const name of ["build-manifest.json", "fallback-build-manifest.json"]) {
    const p = path.join(nextDir, name);
    try {
      const text = fs.readFileSync(p, "utf8");
      for (const m of text.matchAll(/"((?:static|chunks)[^"]*\.js)"/g)) out.add(m[1]);
    } catch {
      /* manifest absent on some CI layouts — skip */
    }
  }
  return [...out];
}

// refs are paths relative to .next ("static/chunks/x.js").
function discover() {
  const canRead = (rel) => {
    const abs = path.join(nextDir, rel);
    try {
      return fs.readFileSync(abs, "utf8");
    } catch {
      return null;
    }
  };

  if (fs.existsSync(chunksDir)) {
    const refs = fs
      .readdirSync(chunksDir)
      .filter((f) => f.endsWith(".js") || f.endsWith(".css"))
      .sort()
      .map((f) => `static/chunks/${f}`);
    // Self-hosted fonts live under static/media; without them offline reload
    // falls back to a system font (the shell still renders).
    const mediaDir = path.join(nextDir, "static", "media");
    if (fs.existsSync(mediaDir)) {
      const walkMedia = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walkMedia(p);
          else if (/\.(woff2?|ttf)$/.test(e.name))
            refs.push(path.relative(nextDir, p).split(path.sep).join("/"));
        }
      };
      walkMedia(mediaDir);
    }
    // Only short-circuit when the directory actually yielded assets: an empty
    // (or cleaned) chunks dir must fall through to the scan/manifest paths
    // instead of keeping the committed precache list forever.
    if (refs.length) {
      log(`discovery: .next/static/chunks (${refs.length} files)`);
      return { refs, canRead };
    }
  }

  const scanned = scanStatic().map((abs) => path.relative(nextDir, abs).split(path.sep).join("/"));
  if (scanned.length) {
    log(`discovery: recursive .next/static scan (${scanned.length} matches)`);
    return { refs: scanned, canRead };
  }

  const mrefs = manifestChunks();
  if (mrefs.length) {
    log(`discovery: manifest scrape (${mrefs.length} refs, file content unavailable)`);
    return { refs: mrefs, canRead };
  }

  log("discovery: no build output found (.next absent or output elsewhere)");
  return { refs: [], canRead };
}

const { refs, canRead } = discover();
if (refs.length === 0) {
  const listing = (() => {
    try {
      return fs.readdirSync(webDir).join(", ");
    } catch {
      return "unreadable";
    }
  })();
  log("web dir contents for diagnostics:", listing || "(empty)");
}

// Worker containers + embedded bootstrap config: find EVERY loader call in the
// client bundles — f("static/chunks/turbopack-worker-*.js",[deps...]). The
// studio has more than one worker (upscale pool + diff), and the old code kept
// only the first match: the second worker's bootstrap URL was never precached,
// so booting it offline failed and Next's error boundary replaced the studio.
// The runtime reverses the dep list and appends the suffix/base config, so each
// fragment must be composed in that same shape.
const workerUrls = new Set();
let workerDiag = null;
for (const rel of refs) {
  const content = canRead(rel);
  if (content == null) continue;
  const re = /f\("static\/chunks\/(turbopack-worker-[A-Za-z0-9_-]+\.js)",\[([^\]]*)\]/g;
  for (const m of content.matchAll(re)) {
    const deps = m[2]
      .split('","')
      .map((x) => x.replaceAll('"', "").trim())
      .filter(Boolean)
      .reverse()
      .map((d) => `/_next/${d}`);
    const cfg = [deps, "", "/_next/", null, null];
    workerUrls.add(
      "/_next/static/chunks/" + m[1] + "#params=" + encodeURIComponent(JSON.stringify(cfg)),
    );
  }
  // No loader call in this file, but it may still be a worker container:
  // remember the first such ref for the failure log.
  if (workerUrls.size === 0 && workerDiag == null && /turbopack-worker-/.test(content)) {
    const idx = content.indexOf("turbopack-worker-");
    workerDiag = `${rel} — first occurrence context: ${JSON.stringify(content.slice(Math.max(0, idx - 40), idx + 100))}`;
  }
}
if (workerUrls.size) log("worker bootstrap entries reconstructed:", workerUrls.size);
else {
  log("worker bootstrap entries not derived (offline worker spawn stays best-effort)");
  log("discovered refs:", refs.join(" | ") || "(none)");
  if (workerDiag) log("worker-related content found:", workerDiag);
}

// Drop fragment-less containers in favor of their fragmented entries: serving
// a container offline without its hash breaks boot with "missing bootstrap
// config". Keep any container that has NO fragmented entry (best effort).
const plain = refs
  .map((rel) => `/_next/${rel}`)
  .filter((u) => ![...workerUrls].some((w) => w.split("#")[0] === u));
plain.push(...workerUrls);

const entries = [...MANUAL, ...plain];
if (entries.length <= MANUAL.length) {
  // Nothing to merge: leave the committed list untouched and ship anyway.
  log("no build chunks to fold in; keeping existing precache list");
  process.exit(0);
}

const sw = fs.readFileSync(swPath, "utf8");
// Presence and change are separate questions: an unchanged list is the normal
// case for a repeated build (same chunk hashes), and must not be reported as a
// missing line. Checking the pattern first keeps the two failures distinct.
const pattern = /^const PRECACHE = .*$/m;
const cachePattern = /^const CACHE = .*$/m;
if (!pattern.test(sw)) throw new Error("PRECACHE line not found in sw.js");
if (!cachePattern.test(sw)) throw new Error("CACHE line not found in sw.js");

// Content-derived cache generation. The URL list alone does not change when
// the wasm at its stable URL is rebuilt (same filename, new bytes), and a
// cache-first SW would then serve the old engine forever. Hash the bytes of
// every entry that resolves to a file, plus the URLs themselves.
//
// The served HTML is the exception: it embeds Turbopack module/runtime IDs that
// change on every build even when nothing meaningful did (measured: identical
// size, different bytes across consecutive `next build`s). Hashing those bytes
// rotated the cache name on every build, dirtying sw.js and forcing clients to
// re-download the whole precache after every deploy. For "/" we hash the asset
// URLs the HTML references instead: they are content-addressed, so any real
// asset change moves them, and volatile runtime IDs are left out.
function generation() {
  // Route URLs whose body Next renders into server output rather than a file
  // under public/. Hashing only the URL left a manifest-only change invisible.
  const routeBodies = {
    "/": path.join(nextDir, "server/app/index.html"),
    "/manifest.webmanifest": path.join(nextDir, "server/app/manifest.webmanifest.body"),
    "/favicon.ico": path.join(nextDir, "server/app/favicon.ico.body"),
  };
  const hash = crypto.createHash("sha256");
  for (const url of [...entries].sort()) {
    hash.update(url).update("\0");
    const clean = url.split("#")[0];
    let file = null;
    if (clean.startsWith("/_next/")) file = path.join(nextDir, clean.slice("/_next/".length));
    else if (routeBodies[clean]) file = routeBodies[clean];
    else if (clean !== "/" && clean.startsWith("/")) file = path.join(webDir, "public", clean);
    if (!file) continue;
    try {
      if (clean === "/") {
        const refs = [
          ...new Set(
            [...fs.readFileSync(file, "utf8").matchAll(/\/_next\/static\/[^"'\\\s<>,]+/g)].map(
              (m) => m[0],
            ),
          ),
        ].sort();
        // Fall back to the bytes if a layout ever stops emitting refs.
        hash.update(refs.length ? refs.join("\n") : fs.readFileSync(file));
      } else {
        hash.update(fs.readFileSync(file));
      }
    } catch {
      /* not on disk: the URL is still part of the hash */
    }
  }
  return "vice-" + hash.digest("hex").slice(0, 12);
}
const cacheName = generation();
const merged = sw
  .replace(pattern, `const PRECACHE = ${JSON.stringify(entries)};`)
  .replace(cachePattern, `const CACHE = ${JSON.stringify(cacheName)};`);
if (merged === sw) {
  log("precache already current; nothing to rewrite");
  process.exit(0);
}
fs.writeFileSync(swPath, merged);
log(`precache merged: ${plain.length} build chunks (total ${entries.length}), cache ${cacheName}`);
