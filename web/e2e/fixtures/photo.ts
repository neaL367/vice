// Self-contained stand-ins for the gitignored Kodak corpus. Generated once
// into the OS temp dir at import time, with the same dimensions and enough
// structure (gradient + texture + edges) for the studio assertions. A fresh
// clone can now run the whole e2e suite without a 15 MB download.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { makeBmp } from "./bmp";

function photoValue(x: number, y: number): number {
  const v = 120 + 90 * Math.sin(x / 41) + 45 * Math.sin(y / 17) +
            25 * Math.sin((x + y) / 9) + (((x >> 4) & 1) ? 18 : -18);
  return Math.max(0, Math.min(255, Math.round(v)));
}

function ensure(name: string, w: number, h: number): string {
  // Version the cache directory: a fixture generator change must not keep
  // serving a bitmap another checkout/run wrote under the same name.
  const dir = path.join(os.tmpdir(), "vice-e2e-fixtures-v2");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, makeBmp({ width: w, height: h, value: photoValue }));
  return file;
}

/** 768×512 landscape, matching the old kodim23.png fixture. */
export const PHOTO = ensure("vice-e2e-landscape.bmp", 768, 512);
/** 512×768 portrait, matching the old kodim04.png fixture. */
export const PORTRAIT = ensure("vice-e2e-portrait.bmp", 512, 768);
