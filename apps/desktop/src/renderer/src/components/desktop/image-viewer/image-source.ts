import type { DesktopAttachmentPreview } from "@shared/attachment-types"
import type { SessionMessagePartRecord } from "@rzx/client"
import { readModelGenerationMetadata } from "@vykor/protocol"
import { isSafeImagePreviewLayout, validateSafeImageBytes } from "@shared/safe-image-preview"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"

/** 来源决定打开和去重方式。截图等内存图片不需要伪造文件路径或先上传。 */
type SourceDetails = { name: string; readOnly?: boolean; draftId?: string }
export type ConversationImageAccess = {
  id: string
  sessionId: string
  isCurrent: (source: ImageSource) => boolean
  subscribe: (listener: () => void) => () => void
  generatedRead?: SessionReadAccess | null
  agent?: SessionReadAccess["agent"]
  sideChatParentId?: string
}
export type ConversationImageScopes = {
  attachment: ConversationImageAccess
  generated: ConversationImageAccess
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
    | { kind: "file"; path: string; bytes: ArrayBuffer; mediaType: string }
    | { kind: "memory"; id: string; bytes: ArrayBuffer; mediaType: string }
  )

export type AttachmentSource = Extract<ImageSource, { kind: "attachment" }>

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
  constructor(readonly reason: "format" | "size" | "revoked") {
    super(
      {
        format: "暂不支持预览这种图片格式",
        size: "图片太大，无法直接预览。",
        revoked: "图片来源已失效。",
      }[reason]
    )
    this.name = "ImagePreviewUnavailableError"
  }
}

const maxGeneratedImageBytes = 10 * 1024 * 1024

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
    part.sizeBytes > maxGeneratedImageBytes ||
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
  if (source.kind === "generated") {
    return `image:generated:${JSON.stringify([source.sessionId, source.messageId, source.partId])}`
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
  const size = source.kind === "generated" ? source.sizeBytes : undefined
  return JSON.stringify([scope, imageSourceKey(source), size])
}

export async function readImageSource(source: ImageSource, signal?: AbortSignal): Promise<DesktopAttachmentPreview> {
  try {
    const preview =
      source.kind === "attachment"
        ? await window.desktop.attachments.readPreview(attachmentHostInput(source))
        : source.kind === "generated"
          ? await readGeneratedImage(source, signal)
          : { bytes: source.bytes, mediaType: source.mediaType }
    if (
      !["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/avif"].includes(
        preview.mediaType
      )
    ) {
      throw new ImagePreviewUnavailableError("format")
    }
    return preview
  } catch (error) {
    if (source.kind === "attachment" && error instanceof Error) {
      // Electron keeps only the message; match the two existing host restrictions exactly.
      const message = error.message.replace(
        /^Error invoking remote method 'attachment:read-preview': (?:DesktopAttachmentServiceError|Error): /,
        ""
      )
      if (message === "这种文件不能直接预览。") throw new ImagePreviewUnavailableError("format")
      if (message === "图片太大，无法直接预览。") throw new ImagePreviewUnavailableError("size")
    }
    throw error
  }
}

async function readGeneratedImage(
  source: Extract<ImageSource, { kind: "generated" }>,
  signal?: AbortSignal
): Promise<DesktopAttachmentPreview> {
  const { sessionId, messageId, partId, sizeBytes } = source
  const access = source.access
  const read = access?.generatedRead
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
