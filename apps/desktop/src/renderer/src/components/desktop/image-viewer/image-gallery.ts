import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import type { DesktopSessionMessage, DesktopSessionPart } from "@shared/session-types"
import {
  imageSourceKey,
  makeChatAttachmentImageSource,
  makeGeneratedImageSource,
  type ConversationImageScopes,
  type ImageGallery,
  type ImageSource,
} from "./image-source"
import { isSupersededModelPart } from "@rzx/client"
import { getDraftAttachmentRead } from "@renderer/stores/desktop-session/attachment-upload"
import { makeDraftAttachmentImageSource } from "./image-source"

/** Called on open: the loaded transcript data includes images outside the virtual DOM. */
export function collectConversationImageGallery(
  messages: readonly DesktopSessionMessage[],
  parts: readonly DesktopSessionPart[],
  composerScope?: string,
  canFeedback?: () => boolean,
  access?: ConversationImageScopes
): ImageGallery | undefined {
  const sessionId = access?.attachment.sessionId ?? messages[0]?.sessionId
  if (!sessionId) return undefined
  const messageOrder = new Map(
    messages
      .filter((message) => message.sessionId === sessionId)
      .map((message) => [message.id, message.seq])
  )
  const seen = new Set<string>()
  const sources: ImageSource[] = []
  const orderedParts = parts
    .filter(
      (part) =>
        part.status === "completed" &&
        part.sessionId === sessionId &&
        messageOrder.has(part.messageId) &&
        !isSupersededModelPart(part)
    )
    .sort(
      (left, right) =>
        messageOrder.get(left.messageId)! - messageOrder.get(right.messageId)! ||
        left.seq - right.seq
    )
  for (const part of orderedParts) {
    const source =
      part.type === "attachment" && part.assetId && part.mediaType.startsWith("image/")
        ? makeChatAttachmentImageSource(
            sessionId,
            part.assetId,
            part.displayName,
            !composerScope,
            access?.attachment
          )
        : makeGeneratedImageSource(part, access?.generated)
    if (!source || source.access?.isCurrent(source) === false) continue
    const key = imageSourceKey(source)
    if (seen.has(key)) continue
    seen.add(key)
    sources.push(source)
  }
  return { id: `conversation:${sessionId}`, sources, composerScope, canFeedback }
}

export function collectDraftImageGallery(
  attachments: readonly DesktopAttachmentDraft[],
  composerScope?: string,
  readOnly = false,
  canFeedback?: () => boolean
): ImageGallery | undefined {
  if (!composerScope) return undefined
  const seen = new Set<string>()
  const sources: ImageSource[] = []
  for (const attachment of attachments) {
    if (
      attachment.status !== "ready" ||
      !attachment.assetId ||
      seen.has(attachment.assetId) ||
      !(attachment.mediaType ?? attachment.declaredMediaType).startsWith("image/")
    )
      continue
    seen.add(attachment.assetId)
    const read = getDraftAttachmentRead(attachment.draftId)
    if (read) sources.push(makeDraftAttachmentImageSource(attachment.assetId, attachment.displayName,
      attachment.draftId, read, () => getDraftAttachmentRead(attachment.draftId) === read, readOnly))
  }
  return { id: `draft:${composerScope}`, sources, composerScope, canFeedback }
}
