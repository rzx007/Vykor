import { useContext, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { AttachmentImagePreview } from "../../composer/attachment-image-preview"
import { useConversationImageAccess, useImageViewer } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import { ImagePreviewUnavailableError, readImagePartRevision, type ImageSource, type ReadImageDisplay } from "@renderer/components/desktop/image-viewer/image-source"
import { useImagePreview } from "@renderer/components/desktop/image-viewer/use-chat-image-preview"
import type { DesktopSessionPart } from "@shared/session-types"
import { TranscriptAccess } from "../../transcript/transcript-access"

export function ReadImagePreview({
  part, calling, name, displayPath, legacyAttachment,
}: ReadImageDisplay & { part: DesktopSessionPart; calling: boolean }) {
  const viewer = useImageViewer()
  const read = useContext(TranscriptAccess)
  const access = useConversationImageAccess("toolRead")
  const revision = calling ? undefined : readImagePartRevision(part)
  const source: ImageSource | undefined =
    revision && read && access?.sessionRead === read && read.sessionID === part.sessionId ? {
      kind: "tool-read",
      name,
      displayPath,
      legacyAttachment,
      sessionId: part.sessionId,
      messageId: part.messageId,
      partId: part.id,
      partRevision: revision,
      access,
      readOnly: Boolean(read.agent || read.sideChatParentId),
    } : undefined
  const { url, displayName, error, retry, retryDecode, isCurrent } = useImagePreview(source, { thumbnail: true })
  const shownName = displayName ?? name
  const [failedUrl, setFailedUrl] = useState<string>()
  const unavailable = error instanceof ImagePreviewUnavailableError
  const message = error?.message ?? (!calling && !source ? "图片来源已失效。"
    : url && failedUrl === url ? "图片无法显示，请重试" : undefined)
  return (
    <div className="px-3 py-3">
      {message ? (
        <div role="status" className="flex items-center gap-2 text-xs text-ui-muted">
          <span>{message}</span>
          {source && !unavailable && <Button variant="ghost" size="sm" onClick={() => {
            setFailedUrl(undefined)
            if (url && failedUrl === url) retryDecode(url)
            else retry()
          }}>重试</Button>}
        </div>
      ) : url && source ? (
        <AttachmentImagePreview
          src={url} displayName={shownName}
          onError={() => setFailedUrl(url)}
          onOpen={viewer ? () => { if (isCurrent?.()) viewer.openImage(source) } : undefined}
        />
      ) : <p role="status" className="text-xs text-ui-muted">{calling ? "等待图片读取完成…" : "正在加载图片…"}</p>}
    </div>
  )
}
