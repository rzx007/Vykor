import type { DesktopAttachmentPreview } from "@shared/attachment-types"
import { VykorApiError, type SessionMessagePartRecord } from "@rzx/client"
import {
  inspectImagePreviewLayout,
  isSafeImagePreviewLayout,
  readModelGenerationMetadata,
  safeImageMediaTypeFromName,
  validateSafeImageBytes,
  type SafeImageMediaType,
} from "@vykor/protocol"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { readAttachmentBytes, type AttachmentRead } from "./attachment-read"

/** 来源决定打开和去重方式。截图等内存图片不需要伪造文件路径或先上传。 */
type SourceDetails = { name: string; readOnly?: boolean; draftId?: string }
export type ConversationImageAccess = {
  id: string
  sessionId?: string
  isCurrent: (source: ImageSource) => boolean
  subscribe: (listener: () => void) => () => void
  sessionRead?: SessionReadAccess | null
  attachmentRead?: AttachmentRead
  agent?: SessionReadAccess["agent"]
  sideChatParentId?: string
}
export type ConversationImageScopes = {
  attachment: ConversationImageAccess
  generated: ConversationImageAccess
  toolRead: ConversationImageAccess
}
export type ImageSource = SourceDetails &
  (
    | { kind: "attachment"; assetId: string; sessionId?: string; access?: ConversationImageAccess }
    | {
        kind: "generated"
        sessionId: string
        messageId: string
        partId: string
        sizeBytes: number
        access?: ConversationImageAccess
      }
    | {
        kind: "tool-read"
        sessionId: string
        messageId: string
        partId: string
        partRevision: string
        displayPath?: string
        legacyAttachment?: { assetId: string; sha256: string }
        access: ConversationImageAccess
      }
    | { kind: "file"; path: string; bytes: ArrayBuffer; mediaType: string }
    | { kind: "memory"; id: string; bytes: ArrayBuffer; mediaType: string }
  )

export type AttachmentSource = Extract<ImageSource, { kind: "attachment" }>
type ToolReadImageSource = Extract<ImageSource, { kind: "tool-read" }>
export type ReadImageDisplay = Pick<ToolReadImageSource, "name" | "displayPath" | "legacyAttachment">
export type ImagePreview = DesktopAttachmentPreview & { displayName?: string }

/** Caller-owned browsing snapshot, isolated from other chats and unsent drafts. */
export type ImageGallery = {
  id: string
  sources: readonly ImageSource[]
  composerScope?: string
  canFeedback?: () => boolean
}

export type ImageOpenRequest = {
  id: number
  source: ImageSource
  gallery?: ImageGallery
  releasePreview?: () => void
}

export class ImagePreviewUnavailableError extends Error {
  constructor(readonly reason: "format" | "size" | "revoked" | "upgrade") {
    super(
      {
        format: "暂不支持预览这种图片格式",
        size: "图片太大，无法直接预览。",
        revoked: "图片来源已失效。",
        upgrade: "当前 daemon 版本不支持 Read 图片预览，请更新 daemon。",
      }[reason]
    )
    this.name = "ImagePreviewUnavailableError"
  }
}

const maxImagePreviewBytes = 10 * 1024 * 1024
const imageExtensions: Record<SafeImageMediaType, string> = {
  "image/avif": ".avif", "image/bmp": ".bmp", "image/gif": ".gif",
  "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
}

function isSafeImageType(mediaType: string | null): mediaType is SafeImageMediaType {
  return mediaType !== null && Object.hasOwn(imageExtensions, mediaType)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function completedReadOutput(part: SessionMessagePartRecord) {
  if ((part.type !== "tool" && part.type !== "tool_result") || part.toolName !== "Read" ||
      part.status !== "completed" || part.isError) return
  const output = record(part.output)
  if (output?.isError || !Array.isArray(output?.content) ||
      (output.executionState !== undefined && output.executionState !== "completed")) return
  return output
}

function readOutputImage(output: Record<string, unknown> | undefined) {
  if (!Array.isArray(output?.content)) return
  const image = output.content.map(record).find(block => block?.type === "image")
  const source = record(image?.source)
  const attachment = record(record(output.metadata)?.attachmentReadImage)
  if (source?.type === "file" && typeof source.path === "string" && source.path &&
      typeof source.mediaType === "string" && source.mediaType.startsWith("image/"))
    return {
      path: source.path, mediaType: source.mediaType, sizeBytes: source.sizeBytes,
      attachment: typeof attachment?.assetId === "string"
        ? { assetId: attachment.assetId, displayName: attachmentDisplayName(attachment.displayName) }
        : undefined,
    }
  return undefined
}

function attachmentDisplayName(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() && value !== "." && value !== ".." && !/[\\/\x00-\x1f\x7f]/.test(value))
    return value
  return undefined
}

/** The saved source describes the image. Only the daemon resolves and reads its file. */
export function storedReadImageDisplay(part: SessionMessagePartRecord, inputPath: unknown): ReadImageDisplay | undefined {
  const image = readOutputImage(completedReadOutput(part))
  if (!image) return
  const isAttachment = typeof inputPath === "string" && /^attachment:/i.test(inputPath)
  const cachePath = image.path.match(/[\\/](attachments[\\/])?blobs[\\/]([a-f0-9]{2})[\\/]([a-f0-9]{64})$/)
  const unlabelledAttachment = (typeof inputPath !== "string" || !inputPath) && cachePath?.[1]
  if (!image.attachment && !isAttachment && !unlabelledAttachment) {
    return { name: image.path.split(/[\\/]/).pop() || image.path, displayPath: image.path }
  }
  const name = image.attachment?.displayName ??
    `图片${isSafeImageType(image.mediaType) ? imageExtensions[image.mediaType] : ""}`
  if (image.attachment || !isAttachment || !cachePath || cachePath[2] !== cachePath[3]?.slice(0, 2)) return { name }
  // The historical URI can identify a candidate asset. Its filename is supplied by the caller.
  const uriId = inputPath.match(/^attachment:\/\/([^/?#]+)\/[^?#]+$/)?.[1]
  if (!uriId) return { name }
  try {
    const assetId = decodeURIComponent(uriId)
    if (/^[A-Za-z0-9._-]+$/.test(assetId)) return { name, legacyAttachment: { assetId, sha256: cachePath[3]! } }
  } catch {
    // A malformed historical reference still has a neutral display name.
  }
  return { name }
}

/** A bounded transcript summary is evidence for only its own detail read, even at the same timestamp. */
export function readImagePartRevision(part: SessionMessagePartRecord): string | undefined {
  const output = completedReadOutput(part)
  const summarized = part.bodyView?.output === "preview"
  const evidence = summarized ? output : readOutputImage(output)
  return evidence ? JSON.stringify([part.updatedAt, summarized, evidence]) : undefined
}

let nextDraftReadId = 0
const draftReadIds = new WeakMap<AbortSignal, number>()
export function makeDraftAttachmentImageSource(
  assetId: string, name: string, draftId: string, read: AttachmentRead,
  isCurrent: () => boolean = () => true, readOnly = false,
): AttachmentSource {
  let id = draftReadIds.get(read.signal)
  if (!id) { id = ++nextDraftReadId; draftReadIds.set(read.signal, id) }
  return { kind: "attachment", assetId, name, draftId, readOnly, access: {
    id: `draft:${id}:${draftId}`, attachmentRead: read,
    isCurrent: () => !read.signal.aborted && !read.connection.signal.aborted && isCurrent(),
    subscribe(listener) {
      read.signal.addEventListener("abort", listener)
      read.connection.signal.addEventListener("abort", listener)
      return () => {
        read.signal.removeEventListener("abort", listener)
        read.connection.signal.removeEventListener("abort", listener)
      }
    },
  } }
}

export function makeGeneratedImageSource(
  part: Pick<SessionMessagePartRecord, "type" | "status" | "metadata" | "mediaType" |
    "sizeBytes" | "sessionId" | "messageId" | "id">,
  access?: ConversationImageAccess
): Extract<ImageSource, { kind: "generated" }> | undefined {
  const generation = readModelGenerationMetadata(part.metadata)
  if (
    part.type !== "text" ||
    part.status !== "completed" ||
    part.metadata.generatedImage !== true ||
    generation?.committed !== true ||
    generation.superseded === true ||
    part.mediaType !== "image/png" ||
    typeof part.sizeBytes !== "number" ||
    !Number.isSafeInteger(part.sizeBytes) ||
    part.sizeBytes < 45 ||
    part.sizeBytes > maxImagePreviewBytes ||
    (access && access.sessionId !== part.sessionId)
  )
    return undefined
  return {
    kind: "generated",
    name: "生成的图片.png",
    readOnly: true,
    sessionId: part.sessionId,
    messageId: part.messageId,
    partId: part.id,
    sizeBytes: part.sizeBytes,
    access,
  }
}

export function makeChatAttachmentImageSource(
  sessionId: string,
  assetId: string,
  name: string,
  readOnly = false,
  access?: ConversationImageAccess
): Extract<ImageSource, { kind: "attachment" }> {
  return { kind: "attachment", assetId, name, readOnly, ...(access ? { sessionId, access } : {}) }
}

export function imageSourceAccess(source: ImageSource): ConversationImageAccess | undefined {
  return "access" in source ? source.access : undefined
}

export function attachmentHostInput(source: Extract<ImageSource, { kind: "attachment" }>) {
  return { assetId: source.assetId,
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    ...(source.access?.agent ? { agent: source.access.agent } : {}),
    ...(source.access?.sideChatParentId ? { sideChatParentId: source.access.sideChatParentId } : {}),
  }
}

export function imageSourceKey(source: ImageSource): string {
  if (source.kind === "generated" || source.kind === "tool-read") {
    return `image:${source.kind}:${JSON.stringify([source.sessionId, source.messageId, source.partId])}`
  }
  const identity =
    source.kind === "attachment"
      ? source.assetId
      : source.kind === "file"
        ? source.path.replaceAll("\\", "/")
        : source.id
  return `image:${source.kind}:${identity}`
}

export function imagePreviewKey(source: ImageSource): string {
  const scope = imageSourceAccess(source)?.id
  const revision = source.kind === "generated" ? source.sizeBytes
    : source.kind === "tool-read" ? source.partRevision : undefined
  return JSON.stringify([scope, imageSourceKey(source), revision])
}

export async function readImageSource(source: ImageSource, signal?: AbortSignal): Promise<ImagePreview> {
  const preview = source.kind === "attachment"
    ? await readAttachmentImage(source, signal)
    : source.kind === "generated"
      ? await readGeneratedImage(source, signal)
      : source.kind === "tool-read"
        ? await readToolImage(source, signal)
        : { bytes: source.bytes, mediaType: source.mediaType }
  if (!isSafeImageType(preview.mediaType))
    throw new ImagePreviewUnavailableError("format")
  return preview
}

async function readToolImage(
  source: ToolReadImageSource,
  signal?: AbortSignal
): Promise<ImagePreview> {
  const { access, sessionId, messageId, partId } = source
  const read = access.sessionRead
  if (!read || read.sessionID !== sessionId) throw new ImagePreviewUnavailableError("revoked")
  const active = AbortSignal.any([read.signal, read.connection.signal, ...(signal ? [signal] : [])])
  const checkCurrent = () => {
    active.throwIfAborted()
    if (!access.isCurrent(source)) throw new ImagePreviewUnavailableError("revoked")
  }
  checkCurrent()
  let response: Response
  try {
    response = await read.connection.readPartImage({
      sessionID: sessionId, messageID: messageId, partID: partId, agent: read.agent,
    }, active)
  } catch (error) {
    checkCurrent()
    if (error instanceof VykorApiError) {
      if (error.status === 426) throw new ImagePreviewUnavailableError("upgrade")
      if (error.status === 413) throw new ImagePreviewUnavailableError("size")
      if (error.status === 415) throw new ImagePreviewUnavailableError("format")
    }
    throw error
  }

  const reader = response.body?.getReader()
  const cancel = () => { void reader?.cancel().catch(() => undefined) }
  active.addEventListener("abort", cancel, { once: true })
  try {
    checkCurrent()
    const mediaType = response.headers.get("content-type")
    if (!isSafeImageType(mediaType)) throw new ImagePreviewUnavailableError("format")
    const length = response.headers.get("content-length")
    const size = Number(length)
    if (!reader || !length || !/^\d+$/.test(length) || !Number.isSafeInteger(size) || size < 1)
      throw new Error("图片响应缺少有效的内容大小。")
    if (size > maxImagePreviewBytes) throw new ImagePreviewUnavailableError("size")

    const bytes = new Uint8Array(size)
    let offset = 0
    while (true) {
      const { done, value } = await reader.read()
      checkCurrent()
      if (done) break
      const end = offset + value.byteLength
      if (end > maxImagePreviewBytes) throw new ImagePreviewUnavailableError("size")
      if (end > size) throw new Error("图片内容大小与响应记录不符。")
      bytes.set(value, offset)
      offset = end
    }
    if (offset !== size) throw new Error("图片内容不完整。")
    const layout = inspectImagePreviewLayout(bytes, mediaType)
    if (!layout) throw new ImagePreviewUnavailableError("format")
    if (!isSafeImagePreviewLayout(layout)) throw new ImagePreviewUnavailableError("size")
    const displayName = source.legacyAttachment
      ? await legacyReadImageName(source.legacyAttachment, read, bytes.buffer, mediaType, active)
      : undefined
    checkCurrent()
    return { bytes: bytes.buffer, mediaType, ...(displayName ? { displayName } : {}) }
  } finally {
    active.removeEventListener("abort", cancel)
    cancel()
    reader?.releaseLock()
  }
}

async function legacyReadImageName(
  target: NonNullable<ToolReadImageSource["legacyAttachment"]>,
  read: SessionReadAccess,
  bytes: ArrayBuffer,
  mediaType: SafeImageMediaType,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const asset = await read.connection.attachments.getScoped({
      assetID: target.assetId, sessionID: read.sessionID, ...(read.agent ? { agent: read.agent } : {}),
    }, { signal })
    signal.throwIfAborted()
    if (asset.id !== target.assetId || asset.status !== "ready" || asset.sha256 !== target.sha256 ||
        asset.mediaType !== mediaType || asset.sizeBytes !== bytes.byteLength) return
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
    return sha256 === target.sha256 ? attachmentDisplayName(asset.displayName) : undefined
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof VykorApiError && error.status === 401)
      throw new ImagePreviewUnavailableError("revoked")
    return undefined
  }
}

async function readAttachmentImage(source: AttachmentSource, signal?: AbortSignal): Promise<DesktopAttachmentPreview> {
  try {
    const { asset, bytes } = await readAttachmentBytes(source, maxImagePreviewBytes, signal)
    const mediaType = safeImageMediaTypeFromName(asset.displayName)
    if (!mediaType || mediaType !== asset.mediaType) throw new ImagePreviewUnavailableError("format")
    const layout = inspectImagePreviewLayout(new Uint8Array(bytes), mediaType)
    if (!layout) throw new ImagePreviewUnavailableError("format")
    if (!isSafeImagePreviewLayout(layout)) throw new ImagePreviewUnavailableError("size")
    return { bytes, mediaType }
  } catch (error) {
    if (error instanceof RangeError) throw new ImagePreviewUnavailableError("size")
    throw error
  }
}

async function readGeneratedImage(
  source: Extract<ImageSource, { kind: "generated" }>,
  signal?: AbortSignal
): Promise<DesktopAttachmentPreview> {
  const { sessionId, messageId, partId, sizeBytes } = source
  const access = source.access
  const read = access?.sessionRead
  if (!read || read.sessionID !== sessionId || access?.isCurrent(source) === false)
    throw new ImagePreviewUnavailableError("revoked")
  signal?.throwIfAborted()
  const part = await read.connection.readPart(
        { sessionID: sessionId, messageID: messageId, partID: partId, agent: read.agent },
        signal ? AbortSignal.any([read.signal, signal]) : read.signal
      )
  signal?.throwIfAborted()
  read?.signal.throwIfAborted()
  if (access?.isCurrent(source) === false) throw new ImagePreviewUnavailableError("revoked")
  const verified = makeGeneratedImageSource(part, source.access)
  if (
    !verified ||
    verified.sessionId !== sessionId ||
    verified.messageId !== messageId ||
    verified.partId !== partId ||
    verified.sizeBytes !== sizeBytes ||
    typeof part.output !== "string" ||
    part.output.length !== Math.ceil(sizeBytes / 3) * 4 ||
    /[^A-Za-z0-9+/=]/.test(part.output)
  ) {
    throw new Error("图片来源无效。")
  }
  const binary = atob(part.output)
  if (binary.length !== sizeBytes) throw new Error("图片数据无效。")
  const bytes = new Uint8Array(sizeBytes)
  for (let i = 0; i < sizeBytes; i++) bytes[i] = binary.charCodeAt(i)
  if (!validateSafeImageBytes(bytes, "image/png")) throw new Error("图片数据无效。")
  const header = new DataView(bytes.buffer)
  if (
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452 ||
    header.getUint32(sizeBytes - 12) !== 0 ||
    header.getUint32(sizeBytes - 8) !== 0x49454e44
  ) {
    throw new Error("图片数据无效。")
  }
  if (
    !isSafeImagePreviewLayout({
      width: header.getUint32(16),
      height: header.getUint32(20),
      frames: 1,
    })
  ) {
    throw new ImagePreviewUnavailableError("size")
  }
  return { bytes: bytes.buffer, mediaType: "image/png" }
}
