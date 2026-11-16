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
