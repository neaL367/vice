import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePng16 } from "../lib/png";
import { ioForChannels, needsTiling } from "../engine/memory";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Insert an eXIf TIFF with IFD0 orientation into a 16-bit PNG. */
function withOrientation(png: Uint8Array, orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  const chunkData = Buffer.concat([Buffer.from("eXIf", "ascii"), tiff]);
  const body = Buffer.alloc(4 + chunkData.length + 4);
  body.writeUInt32BE(tiff.length, 0);
  chunkData.copy(body, 4);
  body.writeUInt32BE(crc32(chunkData), 4 + chunkData.length);
  const bytes = Buffer.from(png);
  const insertAt = 8 + 12 + bytes.readUInt32BE(8); // after IHDR
  return Buffer.concat([bytes.subarray(0, insertAt), body, bytes.subarray(insertAt)]);
}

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
// A 16-bit source large enough to tile takes the ranged 16-bit lane, which is a
// different code path from the whole-image one: tiles carry the global clamp
// range so they stitch bit-exactly against a whole-image run. 600x48 (the old
// fixture) does NOT need tiling — whole-image is cheaper there — so the test
// silently exercised runSingle. This geometry is asserted against the same
// needsTiling() the studio dispatches with.
test("16-bit source wider than a tile reconstructs through the tiled lane", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  // 1600² makes the tiled peak (8 lanes × one padded tile) cheaper than the
  // whole-image estimate at 2x, which is exactly what dispatch checks.
  const w = 1600;
  const h = 1600;
  const ch = 3 as const;
  expect(needsTiling(w, h, 2, ioForChannels(ch))).toBe(true);
  const samples = new Uint16Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) {
        // Structure that straddles tile seams (x = 512/1024), plus detail below
        // one 8-bit level so a silent drop to 8 bits would change the result.
        const base = (x / (w - 1)) * 65535;
        const fine = 220 * Math.sin((x - 512) * 0.9 + c) * Math.cos(y * 0.4);
        samples[(y * w + x) * ch + c] = Math.max(0, Math.min(65535, Math.round(base + fine)));
      }
  const fixture = path.join(os.tmpdir(), "vice-16bit-tiled-1600.png");
  fs.writeFileSync(fixture, await encodePng16(w, h, ch, samples));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);

  // Tiled runs report per-tile progress; the whole-image lane shows an elapsed
  // timer instead. Seeing the bar proves this lane was actually entered.
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByRole("progressbar")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("16-bit", { exact: true })).toBeVisible({ timeout: 200_000 });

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
// 16-bit grayscale keeps full sample depth, and at this geometry it also takes
// the tiled lane: the ranged 16-bit entry supports ch = 1 | 3 | 4.
test("16-bit grayscale tiles and keeps its depth", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const w = 1600;
  const h = 1600;
  const ch = 1 as const;
  expect(needsTiling(w, h, 2, ioForChannels(ch))).toBe(true);
  const samples = new Uint16Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const base = (x / (w - 1)) * 65535;
      const fine = 200 * Math.sin(x * 0.8) * Math.cos(y * 0.5);
      samples[y * w + x] = Math.max(0, Math.min(65535, Math.round(base + fine)));
    }
  const fixture = path.join(os.tmpdir(), "vice-16bit-gray-1600.png");
  fs.writeFileSync(fixture, await encodePng16(w, h, ch, samples));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByRole("progressbar")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("16-bit", { exact: true })).toBeVisible({ timeout: 200_000 });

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

test("16-bit EXIF orientation rotates samples before reconstruction", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const w = 48, h = 32, ch = 3 as const;
  const samples = new Uint16Array(w * h * ch);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++)
        samples[(y * w + x) * ch + c] = (x * 1300 + y * 900 + c * 7000) & 0xffff;
  const fixture = path.join(os.tmpdir(), "vice-16bit-oriented.png");
  fs.writeFileSync(fixture, withOrientation(await encodePng16(w, h, ch, samples), 6));

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(fixture);
  await page.getByRole("button", { name: "Upscale" }).click();
  await expect(page.getByText("Ready", { exact: false })).toBeVisible({ timeout: 90_000 });
  const dims = await page.evaluate(() => {
    const c = document.querySelector('[data-role="output"]') as HTMLCanvasElement | null;
    if (!c) throw new Error("output canvas missing");
    return { w: c.width, h: c.height };
  });
  // 48x32 with orientation 6 is displayed as 32x48, then upscaled 2x.
  expect(dims).toEqual({ w: h * 2, h: w * 2 });
  expect(errors).toEqual([]);
});
