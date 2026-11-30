import { crc32 } from "node:zlib";

export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DIMENSION = 8192;
const MAX_PIXELS = 16_777_216;
const MAX_BASE64_LENGTH = Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const IHDR = 0x49484452;
const IDAT = 0x49444154;
const IEND = 0x49454e44;
const APNG_CHUNKS = new Set([0x6163544c, 0x6663544c, 0x66644154]); // acTL, fcTL, fdAT
const BIT_DEPTHS_BY_COLOR_TYPE = new Map<number, readonly number[]>([
  [0, [1, 2, 4, 8, 16]], // Greyscale
  [2, [8, 16]], // Truecolour
  [3, [1, 2, 4, 8]], // Indexed-colour
  [4, [8, 16]], // Greyscale with alpha
  [6, [8, 16]], // Truecolour with alpha
]);

/** Validate a still PNG container and its checksums without decompressing pixels. */
export function isValidGeneratedPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 45 || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES
    || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== IHDR
    || crc32(bytes.subarray(12, 29)) !== view.getUint32(29)) return false;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION
    || width * height > MAX_PIXELS) return false;
  if (!BIT_DEPTHS_BY_COLOR_TYPE.get(view.getUint8(25))?.includes(view.getUint8(24))
    || view.getUint8(26) !== 0 || view.getUint8(27) !== 0 || view.getUint8(28) > 1) return false;

  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.byteLength;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const crcOffset = offset + 8 + length;
    const nextOffset = crcOffset + 4;
    if (nextOffset > bytes.byteLength || type === IHDR || APNG_CHUNKS.has(type)
      || crc32(bytes.subarray(offset + 4, crcOffset)) !== view.getUint32(crcOffset)) return false;
    if (type === IDAT && length > 0) hasImageData = true;
    if (type === IEND) return length === 0 && hasImageData && nextOffset === bytes.byteLength;
    offset = nextOffset;
  }
  return false;
}

export function decodeGeneratedPng(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || !value || value.length > MAX_BASE64_LENGTH
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (!isValidGeneratedPng(bytes) || bytes.toString("base64") !== value) return undefined;
  return bytes;
}
