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
  return kind === "image" ? readLocalImage(directory, asset.id, asset.mime) :
    readLocalImage(directory, asset.coverDigest, "image/png")
}

export async function readLocalImage(directory: string, digest: string, mime: LocalAsset["mime"]): Promise<string | null> {
  if (!/^[a-f0-9]{64}$/.test(digest)) return null
  try {
    const bytes = await readFile(join(directory, digest))
    return bytes.byteLength <= byteLimit && hashAsset(bytes) === digest
      ? await checkedImage(bytes, mime)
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

// Personal brand icons are fixed-size raster thumbnails. Store the normalized PNG by content
// so an edited brand stays available if the original file or plugin is removed.
export async function storeBrandIcon(directory: string, dataUrl: string): Promise<string> {
  const prefix = "data:image/png;base64,"
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix) || dataUrl.length > 128 * 1024)
    throw new Error("图标必须是大小不超过 128 × 128 的 PNG 缩略图。")
  const bytes = Buffer.from(dataUrl.slice(prefix.length), "base64")
  const image = sharp(bytes, { limitInputPixels: 128 * 128 })
  const meta = await image.metadata()
  if (meta.format !== "png" || !meta.width || !meta.height || meta.width > 128 || meta.height > 128)
    throw new Error("图标格式或大小不受支持。")
  const png = await image.png().toBuffer()
  const digest = hashAsset(png)
  await mkdir(directory, { recursive: true })
  atomicSave(join(directory, digest), png)
  return digest
}
