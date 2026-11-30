import { createHash } from "node:crypto"
import { open, readFile, mkdir } from "node:fs/promises"
import { basename, join } from "node:path"
import sharp from "sharp"
import { evaluateInspectedImagePreview } from "../image-preview/inspect-safe-image-layout"
import {
  maxImagePreviewPixels,
  safeImageMediaTypeFromName,
} from "../../../shared/safe-image-preview"
import { atomicSave, type LocalAsset } from "./preferences"

const byteLimit = 16 * 1024 * 1024
export const hashAsset = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")
function imageMime(mime: string | null): mime is LocalAsset["mime"] {
  return mime === "image/png" || mime === "image/gif" || mime === "image/webp"
}
export async function firstFrame(bytes: Uint8Array): Promise<Buffer> {
  return sharp(bytes, { page: 0, pages: 1, limitInputPixels: maxImagePreviewPixels })
    .resize({
      width: 1024,
      height: 1024,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer()
}
export async function checkedImage(bytes: Uint8Array, mime: string): Promise<string> {
  if (
    !imageMime(mime) ||
    bytes.length > byteLimit ||
    !(await evaluateInspectedImagePreview(bytes, mime)).ok
  )
    throw new Error("desktop_extension_invalid_image")
  return "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64")
}

export async function localVisualImage(
  directory: string,
  asset: LocalAsset,
  kind: "image" | "cover"
): Promise<string | null> {
  const digest = kind === "image" ? asset.id : asset.coverDigest
  if (!/^[a-f0-9]{64}$/.test(digest)) return null
  try {
    const bytes = await readFile(join(directory, digest))
    return bytes.byteLength <= byteLimit && hashAsset(bytes) === digest
      ? await checkedImage(bytes, kind === "image" ? asset.mime : "image/png")
      : null
  } catch {
    return null
  }
}

export async function importVisualAsset(directory: string, path: string): Promise<LocalAsset> {
  const mime = safeImageMediaTypeFromName(path)
  if (!imageMime(mime)) throw new Error("请选择 PNG、WebP 或 GIF 图片。")
  const handle = await open(path, "r")
  let bytes: Buffer
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > byteLimit) throw new Error("图片体积超出限制。")
    bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(bytes, offset, stat.size - offset, null)
      if (!bytesRead) throw new Error("读取图片时文件已变更。")
      offset += bytesRead
    }
    if ((await handle.stat()).size !== stat.size) throw new Error("读取图片时文件已变更。")
  } finally {
    await handle.close()
  }
  if (!(await evaluateInspectedImagePreview(bytes, mime)).ok)
    throw new Error("图片格式、尺寸或动画帧数不受支持。")
  // Decode all bounded frames before accepting an animation, including the final frame.
  await sharp(bytes, { animated: true, limitInputPixels: maxImagePreviewPixels, failOn: "error" })
    .raw()
    .toBuffer()
  const cover = await firstFrame(bytes)
  const id = hashAsset(bytes),
    coverDigest = hashAsset(cover)
  await mkdir(directory, { recursive: true })
  atomicSave(join(directory, id), bytes)
  atomicSave(join(directory, coverDigest), cover)
  return { id, coverDigest, mime, title: basename(path).slice(0, 200) }
}
