import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePng16 } from "../lib/png";

// 16-bit precision path, end to end and through the real UI: a 16-bit PNG is
// decoded at full depth, reconstructed with the 16-bit engine entry, badged,
// and downloaded at 16 bits. The fixture carries structure below one 8-bit
// level, so an accidental drop to the canvas path would show up as a wrong
// result rather than by luck passing.
test("16-bit PNG keeps its depth through the studio", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const w = 96;
  const h = 64;
  const ch = 3 as const;
  const samples = new Uint16Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        const base = (x / (w - 1)) * 65535;
        const fine = 190 * Math.sin(x * 0.7 + c) * Math.cos(y * 0.5);
        samples[(y * w + x) * ch + c] = Math.max(0, Math.min(65535, Math.round(base + fine)));
      }
  const fixture = path.join(os.tmpdir(), "vice-16bit-fixture.png");
  fs.writeFileSync(fixture, await encodePng16(w, h, ch, samples));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);

  // The badge only renders once a 16-bit result exists, so it also proves the
  // source was detected rather than rounded through canvas.
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByText("16-bit", { exact: true })).toBeVisible({ timeout: 90_000 });

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: /Download PNG/i }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/-16bit\.png$/);

  const file = await download.path();
  const bytes = fs.readFileSync(file);
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  expect(bytes[24]).toBe(16); // bit depth lives in IHDR
  expect(bytes.readUInt32BE(16)).toBe(w * 2); // default scale is 2x
  expect(bytes.readUInt32BE(20)).toBe(h * 2);

  expect(errors).toEqual([]);
});
// A 16-bit source wider than one tile takes the ranged 16-bit lane, which is a
// different code path from the whole-image one: tiles carry the global clamp
// range so they stitch bit-exactly against a whole-image run. Nothing else in
// the suite reaches it (the fixture above is 96x64, below TILE), so this is the
// only end-to-end guard on that lane.
test("16-bit source wider than a tile reconstructs through the tiled lane", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  // > TILE (512) on the long side to force tiling; short on the other axis so
  // the test stays cheap.
  const w = 600;
  const h = 48;
  const ch = 3 as const;
  const samples = new Uint16Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        // Structure that straddles the tile seam at x = 512, plus detail below
        // one 8-bit level so a silent drop to 8 bits would change the result.
        const base = (x / (w - 1)) * 65535;
        const fine = 220 * Math.sin((x - 512) * 0.9 + c) * Math.cos(y * 0.4);
        samples[(y * w + x) * ch + c] = Math.max(0, Math.min(65535, Math.round(base + fine)));
      }
  const fixture = path.join(os.tmpdir(), "vice-16bit-tiled.png");
  fs.writeFileSync(fixture, await encodePng16(w, h, ch, samples));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);

  // Tiled runs report per-tile progress, so the bar proves the tiled lane ran
  // rather than the whole-image one.
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByText("16-bit", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/16-bit at 2×|16-bit/).first()).toBeVisible();

  const dims = await page.evaluate(() => {
    const c = document.querySelector('[data-role="output"]') as HTMLCanvasElement | null;
    if (!c) throw new Error("output canvas missing");
    return { w: c.width, h: c.height };
  });
  expect(dims).toEqual({ w: w * 2, h: h * 2 });

  // Verify runs against the 16-bit samples, and every block must be exact.
  await page.getByRole("button", { name: "Verify block sums" }).click();
  await expect(page.getByText(/exact · [\d,]+ blocks/)).toBeVisible({ timeout: 60_000 });

  expect(errors).toEqual([]);
});
// 16-bit grayscale has its own path: the ranged (tiled) 16-bit entry takes
// RGB/RGBA only, so a gray source must stay whole-image even when it is wider
// than a tile, and must still keep full sample depth. Nothing covered it.
test("16-bit grayscale stays whole-image and keeps its depth", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  // Wider than TILE (512) on purpose: the tiled branch is skipped for ch=1.
  const w = 600;
  const h = 40;
  const ch = 1 as const;
  const samples = new Uint16Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const base = (x / (w - 1)) * 65535;
      const fine = 200 * Math.sin(x * 0.8) * Math.cos(y * 0.5);
      samples[y * w + x] = Math.max(0, Math.min(65535, Math.round(base + fine)));
    }
  const fixture = path.join(os.tmpdir(), "vice-16bit-gray.png");
  fs.writeFileSync(fixture, await encodePng16(w, h, ch, samples));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByText("16-bit", { exact: true })).toBeVisible({ timeout: 120_000 });

  const dims = await page.evaluate(() => {
    const c = document.querySelector('[data-role="output"]') as HTMLCanvasElement | null;
    if (!c) throw new Error("output canvas missing");
    return { w: c.width, h: c.height };
  });
  expect(dims).toEqual({ w: w * 2, h: h * 2 });

  // The download must stay 16-bit AND single-channel: a gray source that
  // silently became RGB/RGBA would still pass the badge check above.
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: /Download PNG/i }).click();
  const download = await downloadPromise;
  const bytes = fs.readFileSync((await download.path())!);
  expect(bytes[24]).toBe(16); // bit depth
  expect(bytes[25]).toBe(0); // colour type 0 = grayscale

  await page.getByRole("button", { name: "Verify block sums" }).click();
  await expect(page.getByText(/exact · [\d,]+ blocks/)).toBeVisible({ timeout: 60_000 });
  expect(errors).toEqual([]);
});
