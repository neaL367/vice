// Minimal, dependency-free PNG I/O for the 16-bit precision path.
//
// Only what the studio needs: non-interlaced 8/16-bit grayscale, RGB and RGBA
// input (gray+alpha is refused by name), and 16-bit gray/RGB/RGBA output.
// Compression uses the platform's DecompressionStream/CompressionStream
// ("deflate" is the zlib wrapper PNG requires), so no inflate/deflate
// implementation ships in the bundle.
//
// Samples are treated as sRGB: embedded iCCP/gAMA/sRGB/tRNS metadata is ignored,
// so a 16-bit source in another colour space is not colour-converted.
//
// Why this exists: canvas getImageData is 8-bit RGBA only, so a 16-bit source
// loses its low byte before it ever reaches the engine. This module carries the
// samples through at full depth and writes them back out.

export type PngChannels = 1 | 3 | 4;

export interface PngImage {
  w: number;
  h: number;
  ch: PngChannels;
  bitDepth: 8 | 16;
  /** ch==1 → gray; 3 → RGB; 4 → RGBA. Interleaved, row-major. */
  data: Uint8Array | Uint16Array;
}

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) return false;
  return true;
}

/**
 * Detect colour metadata this decoder does not apply. The engine reconstructs
 * sRGB levels; an ICC profile, non-sRGB gamma, or transparency chunk would be
 * silently ignored, so callers can refuse the full-depth path with a clear reason.
 */
export function pngColorProfileIssue(bytes: Uint8Array): string | null {
  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = u32(bytes, off);
    if (len > 0x7fffffff || off + 12 + len > bytes.length) break;
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (type === "gAMA" && len >= 4) {
      const gamma = u32(bytes, off + 8);
      // A gAMA chunk may accompany an sRGB profile; 45455 is the sRGB value.
      if (gamma !== 45455) return "non-sRGB gamma";
    } else if (type === "iCCP") return "embedded ICC profile";
    else if (type === "tRNS") return "transparency metadata";
    else if (type === "IDAT") break;
    off += 12 + len;
  }
  // An explicit sRGB chunk or no colour metadata at all means sRGB levels.
  return null;
}

/** TIFF payload of a PNG eXIf chunk, if present before IDAT. */
export function pngExifPayload(bytes: Uint8Array): Uint8Array | null {
  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = u32(bytes, off);
    if (len > 0x7fffffff || off + 12 + len > bytes.length) return null;
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (type === "eXIf") return bytes.subarray(off + 8, off + 8 + len);
    if (type === "IDAT") return null;
    off += 12 + len;
  }
  return null;
}

/** Cheap header read: lets callers route a file without decoding pixels. */
export function peekPngHeader(
  bytes: Uint8Array,
): { w: number; h: number; bitDepth: number; colorType: number; interlace: number } | null {
  if (!hasPngSignature(bytes) || bytes.length < 29) return null;
  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = u32(bytes, off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (type === "IHDR") {
      if (len < 13 || off + 8 + 13 > bytes.length) return null;
      return {
        w: u32(bytes, off + 8),
        h: u32(bytes, off + 12),
        bitDepth: bytes[off + 16],
        colorType: bytes[off + 17],
        interlace: bytes[off + 20],
      };
    }
    off += 12 + len;
  }
  return null;
}

async function inflate(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  // Capped: the declared geometry bounds how much a valid stream can expand
  // to, so anything past it is a malformed or malicious stream and is dropped
  // before it can materialize a multi-gigabyte buffer.
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("PNG data expands past its declared size");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export async function decodePng(input: ArrayBuffer | Uint8Array): Promise<PngImage> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const hdr = peekPngHeader(bytes);
  if (!hdr) throw new Error("Not a PNG file");
  const { w, h, bitDepth, colorType } = hdr;
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error("Unsupported PNG bit depth: " + bitDepth);
  if (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6) {
    throw new Error(
      "Unsupported PNG color type " + colorType + (colorType === 3 ? " (palette)" : ""),
    );
  }
  // Gray+alpha (colorType 4) carries TWO channels per pixel. Folding it into the
  // 4-channel branch used to mis-size the scanline stride, so a valid file failed
  // as "Truncated PNG data". The studio has no 2-channel surface (engine and
  // exporter both take 1/3/4), so refuse it by name instead of decoding it into
  // the wrong shape; callers fall back to the canvas path.
  if (colorType === 4) {
    throw new Error("Gray+alpha (2-channel) PNG is not supported; re-save as RGBA or grayscale");
  }
  const ch: PngChannels = colorType === 0 ? 1 : colorType === 2 ? 3 : 4;
  if (w <= 0 || h <= 0) throw new Error("Empty PNG");
  if (!Number.isSafeInteger(w * h * ch)) throw new Error("PNG dimensions overflow");

  const idat: Uint8Array[] = [];
  let off = 8;
  let interlace = 0;
  let sawIHDR = false;
  let sawIEND = false;
  while (off + 12 <= bytes.length) {
    const len = u32(bytes, off);
    // PNG caps chunk length at 2^31−1. Reject before doing offset arithmetic
    // with a value that could otherwise point past the buffer.
    if (len > 0x7fffffff) throw new Error("Malformed PNG chunk length");
    if (off + 12 + len > bytes.length) throw new Error("Truncated PNG chunk");
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (!sawIHDR && type !== "IHDR") throw new Error("PNG does not start with IHDR");
    // CRC covers the type and payload. Silently accepting a corrupt chunk is
    // how a decoder produces plausible-but-wrong pixels.
    const storedCrc = u32(bytes, off + 8 + len);
    const actualCrc = crc32(bytes.subarray(off + 4, off + 8 + len));
    if (storedCrc !== actualCrc) throw new Error("PNG CRC mismatch in " + type);
    if (type === "IHDR") {
      if (sawIHDR) throw new Error("PNG has more than one IHDR");
      if (len !== 13) throw new Error("Malformed PNG header");
      sawIHDR = true;
      if (bytes[off + 18] !== 0) throw new Error("Unsupported PNG compression method");
      if (bytes[off + 19] !== 0) throw new Error("Unsupported PNG filter method");
      interlace = bytes[off + 20];
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(off + 8, off + 8 + len));
    } else if (type === "IEND") {
      sawIEND = true;
      break;
    }
    off += 12 + len;
  }
  if (!sawIHDR) throw new Error("Malformed PNG header");
  if (idat.length === 0) throw new Error("PNG has no image data");
  if (!sawIEND) throw new Error("Truncated PNG: no IEND");
  if (interlace !== 0) throw new Error("Interlaced PNG is not supported");

  const merged = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of idat) { merged.set(c, p); p += c.length; }

  const bytesPerSample = bitDepth / 8;
  const bpp = ch * bytesPerSample;          // filter unit
  const stride = w * bpp;
  if (!Number.isSafeInteger((stride + 1) * h)) throw new Error("PNG dimensions overflow");
  // Hard bound on the decoded plane: the full-depth path keeps samples AND a
  // preview on the main thread, and the worker memory model does not cover it.
  const MAX_DECODED_BYTES = 256 * 1024 * 1024;
  if ((stride + 1) * h > MAX_DECODED_BYTES) throw new Error("PNG is too large to decode in the studio");
  const raw = await inflate(merged, (stride + 1) * h);
  if (raw.length < (stride + 1) * h) throw new Error("Truncated PNG data");

  const outBytes = new Uint8Array(stride * h);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let src = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[src++];
    cur.set(raw.subarray(src, src + stride));
    src += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      switch (filter) {
        case 0: break;
        case 1: cur[i] = (cur[i] + a) & 255; break;
        case 2: cur[i] = (cur[i] + b) & 255; break;
        case 3: cur[i] = (cur[i] + ((a + b) >> 1)) & 255; break;
        case 4: cur[i] = (cur[i] + paeth(a, b, c)) & 255; break;
        default: throw new Error("Bad PNG filter type " + filter);
      }
    }
    outBytes.set(cur, y * stride);
    prev.set(cur);
  }

  if (bitDepth === 8) {
    return { w, h, ch, bitDepth: 8, data: outBytes };
  }
  const samples = new Uint16Array(w * h * ch);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = (outBytes[i * 2] << 8) | outBytes[i * 2 + 1];
  }
  return { w, h, ch, bitDepth: 16, data: samples };
}

// --- encoding ---------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

/** 16-bit gray (ch=1), RGB (ch=3) or RGBA (ch=4) PNG. Rows use the Paeth filter. */
export async function encodePng16(w: number, h: number, ch: PngChannels, data: Uint16Array): Promise<Uint8Array> {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0)
    throw new Error("encodePng16: bad dimensions");
  if (ch !== 1 && ch !== 3 && ch !== 4) throw new Error("encodePng16: bad channel count");
  if (!Number.isSafeInteger(w * h * ch) || data.length !== w * h * ch)
    throw new Error("encodePng16: sample count mismatch");
  const bpp = ch * 2;
  const stride = w * bpp;
  if (!Number.isSafeInteger((stride + 1) * h)) throw new Error("encodePng16: dimensions overflow");
  const raw = new Uint8Array((stride + 1) * h);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let dst = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < ch; c++) {
        const v = data[(y * w + x) * ch + c];
        cur[x * bpp + c * 2] = (v >> 8) & 255;
        cur[x * bpp + c * 2 + 1] = v & 255;
      }
    }
    // Paeth for every row (the i=0 case still needs prev[0] for rows > 0).
    const filtered = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      filtered[i] = (cur[i] - paeth(a, b, c)) & 255;
    }
    raw[dst++] = 4;
    raw.set(filtered, dst);
    dst += stride;
    prev.set(cur);
  }
  const idat = await deflate(raw);

  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, w);
  hv.setUint32(4, h);
  ihdr[8] = 16;                       // bit depth
  ihdr[9] = ch === 1 ? 0 : ch === 4 ? 6 : 2;  // gray / RGBA / RGB
  ihdr[10] = 0;                       // deflate
  ihdr[11] = 0;                       // adaptive filtering
  ihdr[12] = 0;                       // no interlace

  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const part of parts) { out.set(part, o); o += part.length; }
  return out;
}