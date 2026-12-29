export type AppearanceImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
type Layout = { width: number; height: number; frames: number; animated?: true };
const maxDimension = 8192;
const maxPixels = 16_777_216;
const maxFrames = 64;

function fits(width: number, height: number, frames: number): boolean {
  return width > 0 && height > 0 && frames > 0 && width <= maxDimension && height <= maxDimension &&
    frames <= maxFrames && width * height * frames <= maxPixels;
}

function tag(data: DataView, offset: number): string {
  return String.fromCharCode(data.getUint8(offset), data.getUint8(offset + 1),
    data.getUint8(offset + 2), data.getUint8(offset + 3));
}

function png(data: DataView): Layout | null {
  if (data.getUint32(8) !== 13 || tag(data, 12) !== "IHDR") return null;
  const width = data.getUint32(16), height = data.getUint32(20);
  if (!fits(width, height, 1)) return null;
  let declared = 0, frames = 0, hasImage = false;
  for (let offset = 33; offset + 12 <= data.byteLength;) {
    const length = data.getUint32(offset), type = tag(data, offset + 4), payload = offset + 8;
    offset += 12 + length;
    if (offset > data.byteLength) return null;
    if (type === "IDAT") hasImage = true;
    else if (type === "acTL") {
      if (length !== 8 || declared || hasImage) return null;
      declared = data.getUint32(payload);
      if (!fits(width, height, declared)) return null;
    } else if (type === "fcTL") {
      if (length !== 26 || ++frames > declared) return null;
      const w = data.getUint32(payload + 4), h = data.getUint32(payload + 8);
      if (!w || !h || w + data.getUint32(payload + 12) > width || h + data.getUint32(payload + 16) > height)
        return null;
    } else if (type === "IEND") {
      return length === 0 && hasImage && frames === declared && offset === data.byteLength
        ? { width, height, frames: frames || 1, ...(frames > 0 && { animated: true }) } : null;
    }
  }
  return null;
}

function gif(data: DataView): Layout | null {
  const width = data.getUint16(6, true), height = data.getUint16(8, true);
  if (!fits(width, height, 1)) return null;
  const paletteBytes = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  let offset = 13 + paletteBytes(data.getUint8(10)), frames = 0;
  while (offset < data.byteLength) {
    const block = data.getUint8(offset++);
    if (block === 0x3b) return frames ? { width, height, frames } : null;
    if (block === 0x2c) {
      const w = data.getUint16(offset + 4, true), h = data.getUint16(offset + 6, true);
      if (!w || !h || w + data.getUint16(offset, true) > width || h + data.getUint16(offset + 2, true) > height ||
          !fits(width, height, ++frames)) return null;
      offset += 10 + paletteBytes(data.getUint8(offset + 8));
    } else if (block === 0x21) offset++;
    else return null;
    for (let length = data.getUint8(offset++); length; length = data.getUint8(offset++)) offset += length;
  }
  return null;
}

function jpeg(data: DataView): Layout | null {
  for (let offset = 2; offset < data.byteLength;) {
    if (data.getUint8(offset++) !== 0xff) return null;
    let marker = data.getUint8(offset++);
    while (marker === 0xff) marker = data.getUint8(offset++);
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9 || marker === 0xda) return null;
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > data.byteLength) return null;
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return null;
      const width = data.getUint16(offset + 5), height = data.getUint16(offset + 3);
      return fits(width, height, 1) ? { width, height, frames: 1 } : null;
    }
    offset += length;
  }
  return null;
}

function u24(data: DataView, offset: number): number {
  return data.getUint16(offset, true) + 65536 * data.getUint8(offset + 2);
}

function* webpChunks(data: DataView, from: number, end: number) {
  for (let offset = from; offset < end;) {
    if (offset + 8 > end) throw new RangeError("Incomplete WebP chunk");
    const start = offset + 8, type = tag(data, offset), size = data.getUint32(offset + 4, true);
    offset = start + size + (size % 2);
    if (offset > end) throw new RangeError("WebP chunk exceeds its container");
    yield { type, start, size };
  }
}

function webpBitstream(data: DataView, type: string, start: number, size: number): Layout | null {
  if (type === "VP8 " && size >= 10 && !(data.getUint8(start) & 1) && u24(data, start + 3) === 0x2a019d)
    return { width: data.getUint16(start + 6, true) & 0x3fff, height: data.getUint16(start + 8, true) & 0x3fff, frames: 1 };
  if (type === "VP8L" && size >= 5 && data.getUint8(start) === 0x2f) {
    const bits = data.getUint32(start + 1, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
  }
  return null;
}

function webp(data: DataView): Layout | null {
  if (data.getUint32(4, true) + 8 !== data.byteLength) return null;
  let canvas: Layout | undefined, image: Layout | null = null, animated = false, frames = 0;
  for (const { type, start, size } of webpChunks(data, 12, data.byteLength)) {
    if (type === "VP8X") {
      if (size !== 10 || canvas || start !== 20) return null;
      canvas = { width: u24(data, start + 4) + 1, height: u24(data, start + 7) + 1, frames: 1 };
      animated = Boolean(data.getUint8(start) & 2);
      if (!fits(canvas.width, canvas.height, 1)) return null;
    } else if (type === "ANMF") {
      if (!animated || !canvas || size < 16 || !fits(canvas.width, canvas.height, ++frames)) return null;
      const width = u24(data, start + 6) + 1, height = u24(data, start + 9) + 1;
      if (2 * u24(data, start) + width > canvas.width || 2 * u24(data, start + 3) + height > canvas.height)
        return null;
      let found = false;
      for (const frame of webpChunks(data, start + 16, start + size)) {
        if (frame.type !== "VP8 " && frame.type !== "VP8L") continue;
        const layout = webpBitstream(data, frame.type, frame.start, frame.size);
        if (found || layout?.width !== width || layout.height !== height) return null;
        found = true;
      }
      if (!found) return null;
    } else if (type === "VP8 " || type === "VP8L") {
      if (animated || image) return null;
      image = webpBitstream(data, type, start, size);
      if (!image || !fits(image.width, image.height, 1) ||
        (canvas && (image.width !== canvas.width || image.height !== canvas.height))) return null;
    }
  }
  return animated && canvas && frames ? { ...canvas, frames, animated: true } : image;
}

/** Match the desktop preview budget before any browser pixel decoding. */
export function inspectAppearanceImage(bytes: Uint8Array): (Layout & { mime: AppearanceImageMime }) | null {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const signature = data.getUint32(0);
    if (signature === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a) {
      const layout = png(data);
      return layout && { ...layout, mime: "image/png" };
    }
    if (signature === 0x47494638 && (data.getUint16(4) === 0x3761 || data.getUint16(4) === 0x3961)) {
      const layout = gif(data);
      return layout && { ...layout, mime: "image/gif" };
    }
    if (tag(data, 0) === "RIFF" && tag(data, 8) === "WEBP") {
      const layout = webp(data);
      return layout && { ...layout, mime: "image/webp" };
    }
    if (signature >>> 8 === 0xffd8ff) {
      const layout = jpeg(data);
      return layout && { ...layout, mime: "image/jpeg" };
    }
    return null;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
