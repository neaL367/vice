// 8-bit greyscale PNG with an eXIf ISO tag, for the noise-lane e2e tests.
//
// The committed noise fixtures are small JPEGs; a genuinely tiled run needs an
// image large enough that tiles are cheaper than a whole-image run, and the
// studio only takes a noise level from EXIF (never pixel statistics). Writing
// the PNG here keeps the fixture self-contained: no large binary in git, and no
// dependency on an external encoder.
import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Minimal little-endian TIFF: IFD0 with one PhotographicSensitivity entry. */
function tiffWithIso(iso: number): Buffer {
  const t = Buffer.alloc(26);
  t.write("II", 0, "ascii");
  t.writeUInt16LE(42, 2);
  t.writeUInt32LE(8, 4);
  t.writeUInt16LE(1, 8); // one IFD entry
  t.writeUInt16LE(0x8827, 10); // PhotographicSensitivity
  t.writeUInt16LE(3, 12); // SHORT
  t.writeUInt32LE(1, 14); // count
  t.writeUInt16LE(iso, 18); // value inline
  t.writeUInt32LE(0, 22); // next IFD
  return t;
}

export interface GrayPngOptions {
  width: number;
  height: number;
  /** Greyscale value for pixel (x, y), row-major, origin top-left. */
  value: (x: number, y: number) => number;
  /** EXIF ISO to embed; omit for no eXIf chunk. */
  iso?: number;
}

/** Non-interlaced 8-bit greyscale PNG (color type 0), filter 0 on every row. */
export function makeGrayPng({ width, height, value, iso }: GrayPngOptions): Buffer {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) raw[row + 1 + x] = value(x, y) & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (iso !== undefined) parts.push(chunk("eXIf", tiffWithIso(iso)));
  parts.push(chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
