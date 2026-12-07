import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// This package is ESM ("type": "module"), so __dirname does not exist here.
const HERE = path.dirname(fileURLToPath(import.meta.url));

// Noise tolerance is an OPT-IN path that waives the exact block-sum guarantee,
// and its ISO -> eps constant is not calibrated against real camera files yet.
// So the safety property is: an ISO-tagged photo must NOT arm it by itself. This
// guards that, plus the badge that tells the user what they got.
const FIXTURE = path.resolve(HERE, "fixtures/iso3200.jpg");

test("high-ISO photo offers noise tolerance but never auto-arms it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  // The fixture is a 64x64 frame carrying EXIF ISO 3200.
  const copy = path.join(os.tmpdir(), "vice-iso3200.jpg");
  fs.copyFileSync(FIXTURE, copy);

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(copy);

  const toggle = page.getByRole("button", { name: /Noise · ISO 3200/ });
  await expect(toggle).toBeVisible();
  // The property under test: present, but off.
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByText(/sums waived/)).toBeVisible({ timeout: 90_000 });

  expect(errors).toEqual([]);
});
// A noisy photo is normally larger than one tile, so the noise path has to tile.
// This is the only end-to-end proof that it does: 700px wide forces the tiled
// branch (TILE=512) and the result must still come back badged.
test("noise tolerance tiles on an image larger than one tile", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const copy = path.join(os.tmpdir(), "vice-iso3200-large.jpg");
  fs.copyFileSync(path.resolve(HERE, "fixtures/iso3200-large.jpg"), copy);

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(copy);
  await page.getByRole("button", { name: /Noise · ISO 3200/ }).click();
  await page.getByRole("button", { name: "Upscale" }).click();

  await expect(page.getByText("Ready", { exact: false })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/sums waived/)).toBeVisible();
  // 700x500 at the default 2x.
  const dims = await page.evaluate(() => {
    const c = document.querySelector('[data-role="output"]') as HTMLCanvasElement;
    return { w: c.width, h: c.height };
  });
  expect(dims).toEqual({ w: 1400, h: 1000 });

  // Verify must surface the waiver rather than pretending: this path does not
  // pin block sums, and the readout says by how much.
  await page.getByRole("button", { name: "Verify block sums" }).click();
  await expect(page.getByText(/\d+\/[\d,]+ off · max/)).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});