import { validateSafeImageBytes, type SafeImageLayout, type SafeImageMediaType } from "./image-preview.js"

/** Inspect dimensions and animation count without allocating decoded image pixels. */
export function inspectImagePreviewLayout(bytes: Uint8Array, mediaType: SafeImageMediaType): SafeImageLayout | null {
  if (!validateSafeImageBytes(bytes, mediaType)) return null
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (offset: number, text: string) => [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0))
  try {
    if (mediaType === "image/png") {
      if (data.getUint32(8) !== 13 || !ascii(12, "IHDR")) return null
      let width = data.getUint32(16), height = data.getUint32(20)
      let offset = 8, frames = 1, frameChunks = 0
      while (offset + 12 <= bytes.length) {
        const length = data.getUint32(offset)
        if (offset + length + 12 > bytes.length) return null
        if (ascii(offset + 4, "acTL")) {
          if (length !== 8) return null
          frames = Math.max(frames, data.getUint32(offset + 8))
        }
        if (ascii(offset + 4, "fcTL")) {
          if (length !== 26) return null
          frameChunks++
          width = Math.max(width, data.getUint32(offset + 12) + data.getUint32(offset + 20))
          height = Math.max(height, data.getUint32(offset + 16) + data.getUint32(offset + 24))
        }
        if (ascii(offset + 4, "IEND")) return { width, height, frames: Math.max(frames, frameChunks) }
        offset += length + 12
      }
      return null
    }
    if (mediaType === "image/jpeg") {
      let offset = 2
      while (offset + 4 <= bytes.length) {
        if (bytes[offset++] !== 255) return null
        while (bytes[offset] === 255) offset++
        const marker = bytes[offset++]!
        if (marker === 0xd9 || marker === 0xda) return null
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
        const length = data.getUint16(offset)
        if (length < 2 || offset + length > bytes.length) return null
        if (length >= 8 && [0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker))
          return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3), frames: 1 }
        offset += length
      }
      return null
    }
    if (mediaType === "image/bmp") {
      const core = data.getUint32(14, true) === 12
      return { width: core ? data.getUint16(18, true) : data.getInt32(18, true),
        height: core ? data.getUint16(20, true) : Math.abs(data.getInt32(22, true)), frames: 1 }
    }
    if (mediaType === "image/gif") {
      let width = data.getUint16(6, true), height = data.getUint16(8, true)
      let offset = 13 + ((bytes[10]! & 128) ? 3 * 2 ** ((bytes[10]! & 7) + 1) : 0), frames = 0
      const skip = () => {
        while (offset < bytes.length) {
          const length = bytes[offset++]!
          if (!length) return true
          offset += length
        }
        return false
      }
      while (offset < bytes.length) {
        const block = bytes[offset++]
        if (block === 0x3b) return frames ? { width, height, frames } : null
        if (block === 0x21) { offset++; if (!skip()) return null; continue }
        if (block !== 0x2c || offset + 9 > bytes.length) return null
        width = Math.max(width, data.getUint16(offset, true) + data.getUint16(offset + 4, true))
        height = Math.max(height, data.getUint16(offset + 2, true) + data.getUint16(offset + 6, true))
        const local = bytes[offset + 8]!
        offset += 9 + ((local & 128) ? 3 * 2 ** ((local & 7) + 1) : 0) + 1
        frames++
        if (!skip()) return null
      }
      return null
    }
    if (mediaType === "image/webp") {
      let offset = 12, width = 0, height = 0, animated = false, frames = 0
      while (offset + 8 <= bytes.length) {
        const size = data.getUint32(offset + 4, true), start = offset + 8
        if (start + size > bytes.length) return null
        if (ascii(offset, "VP8X")) {
          if (size < 10) return null
          animated = (bytes[start]! & 2) !== 0
          const u24 = (n: number) => data.getUint16(n, true) + bytes[n + 2]! * 65536
          width = Math.max(width, u24(start + 4) + 1); height = Math.max(height, u24(start + 7) + 1)
        } else if (ascii(offset, "ANMF")) {
          if (size < 16) return null
          frames++
          const u24 = (n: number) => data.getUint16(n, true) + bytes[n + 2]! * 65536
          width = Math.max(width, u24(start) * 2 + u24(start + 6) + 1)
          height = Math.max(height, u24(start + 3) * 2 + u24(start + 9) + 1)
        }
        else if (!width && ascii(offset, "VP8 ")) {
          if (size < 10 || !ascii(start + 3, "\x9d\x01\x2a")) return null
          width = data.getUint16(start + 6, true) & 0x3fff; height = data.getUint16(start + 8, true) & 0x3fff
        } else if (!width && ascii(offset, "VP8L")) {
          if (size < 5 || bytes[start] !== 0x2f) return null
          const bits = data.getUint32(start + 1, true)
          width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1
        }
        offset = start + size + (size % 2)
      }
      return { width, height, frames: animated || frames ? frames : 1 }
    }
    // A sequence AVIF requires decoder metadata. Fail closed rather than count it as one frame.
    if (mediaType === "image/avif") {
      let width = 0, height = 0, sequence = false
      const boxes = (start: number, end: number): boolean => {
        for (let offset = start; offset + 8 <= end;) {
          const size = data.getUint32(offset)
          if (size < 8 || offset + size > end) return false
          if (ascii(offset + 4, "ftyp")) {
            for (let brand = offset + 8; brand + 4 <= offset + size; brand += 4)
              if (ascii(brand, "avis")) sequence = true
          }
          if (ascii(offset + 4, "moov")) sequence = true
          if (ascii(offset + 4, "ispe")) {
            if (size < 20) return false
            width = Math.max(width, data.getUint32(offset + 12)); height = Math.max(height, data.getUint32(offset + 16))
          }
          for (const container of ["meta", "iprp", "ipco"])
            if (ascii(offset + 4, container) && !boxes(offset + (container === "meta" ? 12 : 8), offset + size)) return false
          offset += size
        }
        return true
      }
      return boxes(0, bytes.length) && !sequence && width && height ? { width, height, frames: 1 } : null
    }
  } catch { return null }
  return null
}
