import sharp from "sharp"

import {
  evaluateSafeImagePreview,
  inspectImagePreviewLayout,
  isSafeImagePreviewLayout,
  type SafeImageLayout,
  type SafeImageMediaType,
  type SafeImagePreviewDecision,
} from "@vykor/protocol"

const sharpFormat = {
  "image/avif": "heif",
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
} as const

export async function inspectSafeImageLayout(
  bytes: Uint8Array,
  mediaType: SafeImageMediaType
): Promise<SafeImageLayout | null> {
  const layout = inspectImagePreviewLayout(bytes, mediaType)
  if (!layout || layout.width < 1 || layout.height < 1 || layout.frames < 1) return null
  if (mediaType === "image/bmp" || mediaType === "image/gif" || !isSafeImagePreviewLayout(layout))
    return layout
  try {
    const metadata = await sharp(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      animated: true,
      limitInputPixels: false,
    }).metadata()
    const height = metadata.pageHeight ?? metadata.height
    if (metadata.format !== sharpFormat[mediaType] || !metadata.width || !height) return null
    return {
      width: Math.max(layout.width, metadata.width),
      height: Math.max(layout.height, height),
      frames: Math.max(layout.frames, metadata.pages ?? 1),
    }
  } catch {
    return null
  }
}

export async function evaluateInspectedImagePreview(
  bytes: Uint8Array,
  mediaType: SafeImageMediaType
): Promise<SafeImagePreviewDecision> {
  return evaluateSafeImagePreview(mediaType, await inspectSafeImageLayout(bytes, mediaType))
}
