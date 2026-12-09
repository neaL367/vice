#!/usr/bin/env node
// Download the standard single-image SR corpora used for report-only validation.
//
//   node tools/eval/fetch-sets.mjs                 # Set5 + Set14
//   node tools/eval/fetch-sets.mjs --sets set5
//   node tools/eval/fetch-sets.mjs --sets bsd100,urban100
//
// Files land under the gitignored tools/eval/data/sets/<Set>/ and a manifest
// records the source URL, byte count, SHA-256, and PNG dimensions. Kodak stays
// the committed gate corpus; these sets are report-only until deliberately
// promoted (see bench-photos.mjs --corpus).
//
// Licenses: these are public research datasets and are not redistributed by
// this repository; each retains its original terms. Verify before publishing a
// derived corpus. The downloader depends on the public GitHub mirror
// jbhuang0604/SelfExSR; pass --source to use another mirror (GitHub repo slug
// whose `data/<Set>` directory contains PNG/JPG files).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, "data/sets");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SETS = String(arg("--sets", "set5,set14")).split(",").map((s) => s.trim());
const SOURCE = String(arg("--source", "jbhuang0604/SelfExSR"));
const LIMIT = Math.max(0, Number(arg("--limit", "0")) || 0);

const NAMES = { set5: "Set5", set14: "Set14", bsd100: "BSD100", urban100: "Urban100" };

async function listRepoDir(set) {
  const url = `https://api.github.com/repos/${SOURCE}/contents/data/${set}`;
  const res = await fetch(url, { headers: { "User-Agent": "vice-eval-fetch" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}; pass --source <owner/repo>`);
  const entries = await res.json();
  if (!Array.isArray(entries)) throw new Error(`${url} did not return a directory listing`);
  return entries.filter((e) => e.type === "file" && /\.(png|jpe?g)$/i.test(e.name));
}

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

for (const key of SETS) {
  const set = NAMES[key];
  if (!set) throw new Error(`unknown set '${key}' (known: ${Object.keys(NAMES).join(", ")})`);
  const dir = path.join(DATA, set);
  fs.mkdirSync(dir, { recursive: true });
  let entries = await listRepoDir(set);
  if (LIMIT > 0) entries = entries.slice(0, LIMIT);
  const manifest = [];
  for (const e of entries) {
    const dest = path.join(dir, e.name);
    const res = await fetch(e.download_url, { headers: { "User-Agent": "vice-eval-fetch" } });
    if (!res.ok) throw new Error(`${e.download_url} -> HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
    const size = pngSize(buf);
    manifest.push({
      file: e.name,
      source: e.download_url,
      bytes: buf.length,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      ...(size ?? {}),
    });
    console.log(`  ${set}/${e.name}  ${buf.length} bytes${size ? `  ${size.w}x${size.h}` : ""}`);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
    set, source: `https://github.com/${SOURCE}/tree/master/data/${set}`, files: manifest,
  }, null, 2) + "\n");
  console.log(`${set}: ${manifest.length} files -> ${path.relative(process.cwd(), dir)}`);
}
