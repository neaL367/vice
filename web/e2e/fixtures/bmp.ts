// Shared e2e fixtures.
//
// The 24-bit BMP writer below was copy-pasted into three tests. Beyond the
// duplication, each copy had to re-derive BMP's rules by hand — rows are
// bottom-up and padded to a 4-byte boundary — and one of the copies got the
// padding wrong, which fails as "the app never loaded my image" rather than as
// a fixture error. Building it in one tested place removes that trap.

export interface BmpOptions {
  width: number;
  height: number;
  /** Greyscale value for pixel (x, y), row-major, origin top-left. */
  value: (x: number, y: number) => number;
}

/**
 * 24-bit uncompressed BMP that browsers decode. Rows are padded to 4 bytes and
 * stored bottom-up, as the format requires.
 */
export function makeBmp({ width, height, value }: BmpOptions): Buffer {
  const rowBytes = width * 3;
  const padding = (4 - (rowBytes % 4)) % 4;
  const stride = rowBytes + padding;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    // BMP stores the bottom row first; flip so callers can think top-down.
    const row = (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const v = value(x, y) & 0xff;
      const o = row + x * 3;
      pixels[o] = v;
      pixels[o + 1] = v;
      pixels[o + 2] = v;
    }
  }
  const header = Buffer.alloc(54);
  header.write("BM", 0);
  header.writeUInt32LE(54 + pixels.length, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  return Buffer.concat([header, pixels]);
}
