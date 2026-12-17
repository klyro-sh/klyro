/**
 * PNG decode and encode for the webcheck screenshots: 8-bit RGB or RGBA, not
 * interlaced, which is what Chrome writes. Node's zlib only, no package.
 */

import { crc32, deflateSync, inflateSync } from "node:zlib";

export class PngError extends Error {
  override readonly name = "PngError";
}

/** An image as RGBA, 4 bytes a pixel, rows top to bottom. */
export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** The most pixels a PNG may hold: a 1280px-wide page 20000px tall. */
export const MAX_PNG_PIXELS = 1280 * 20000;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes an 8-bit RGB or RGBA PNG, not interlaced, to RGBA; throws PngError on anything else. */
export function decodePng(bytes: Uint8Array): Rgba {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 16 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.toString("latin1", 12, 16) !== "IHDR") {
    throw new PngError("not a PNG");
  }
  let width = 0;
  let height = 0;
  let channels = 0;
  let seenHeader = false;
  const idat: Buffer[] = [];
  let at = 8;
  while (at < buf.length) {
    if (at + 8 > buf.length) throw new PngError("truncated PNG");
    const length = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    const end = at + 8 + length + 4;
    if (end > buf.length) throw new PngError("truncated PNG");
    const data = buf.subarray(at + 8, at + 8 + length);
    at = end;
    if (!seenHeader) {
      if (length !== 13) throw new PngError("not a PNG");
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const colour = data[9];
      const interlace = data[12];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) throw new PngError("unsupported PNG");
      if (width === 0 || height === 0 || width * height > MAX_PNG_PIXELS) throw new PngError("PNG too large");
      channels = colour === 6 ? 4 : 3;
      seenHeader = true;
      continue;
    }
    if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (idat.length === 0) throw new PngError("truncated PNG");

  const stride = width * channels;
  const expected = height * (1 + stride);
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new PngError("PNG too large");
    throw new PngError(`truncated PNG (${error instanceof Error ? error.message : String(error)})`);
  }
  if (raw.length < expected) throw new PngError("truncated PNG");

  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)];
    const src = y * (1 + stride) + 1;
    const out = y * stride;
    const prev = out - stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x] ?? 0;
      const left = x >= channels ? (rows[out + x - channels] ?? 0) : 0;
      const up = y > 0 ? (rows[prev + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= channels ? (rows[prev + x - channels] ?? 0) : 0;
      let predicted: number;
      switch (filter) {
        case 0:
          predicted = 0;
          break;
        case 1:
          predicted = left;
          break;
        case 2:
          predicted = up;
          break;
        case 3:
          predicted = (left + up) >> 1;
          break;
        case 4:
          predicted = paeth(left, up, upLeft);
          break;
        default:
          throw new PngError("bad PNG filter");
      }
      rows[out + x] = (value + predicted) & 0xff;
    }
  }

  if (channels === 4) return { width, height, data: new Uint8Array(rows.buffer, rows.byteOffset, rows.byteLength) };
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < rows.length; i += 3, j += 4) {
    data[j] = rows[i] ?? 0;
    data[j + 1] = rows[i + 1] ?? 0;
    data[j + 2] = rows[i + 2] ?? 0;
    data[j + 3] = 255;
  }
  return { width, height, data };
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Encodes RGBA as an 8-bit RGBA PNG: one IDAT, every row with filter 0. */
export function encodePng(image: Rgba): Buffer {
  const { width, height, data } = image;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (1 + stride) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
