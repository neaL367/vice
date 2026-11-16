import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Noise tolerance is an OPT-IN path that waives the exact block-sum guarantee,
// and its ISO -> eps constant is not calibrated against real camera files yet.
// So the safety property is: an ISO-tagged photo must NOT arm it by itself. This
// guards that, plus the badge that tells the user what they got.
const FIXTURE = path.resolve(__dirname, "fixtures/iso3200.jpg");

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
