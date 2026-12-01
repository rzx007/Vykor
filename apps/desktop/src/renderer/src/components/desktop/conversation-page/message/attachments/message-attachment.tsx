import { FileText } from "lucide-react"
import { getFileIcon } from "@renderer/components/desktop/tools/files/file-icons"
import { createElement, useContext, useState } from "react"
import { documentFormat } from "@shared/document-preview"
import { MainLayoutContext } from "@renderer/components/desktop/layout/main-layout/main-layout-context"

import {
  Attachment,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@renderer/components/ui/attachment"
import { cn } from "@renderer/lib/utils"
import type {
  DesktopAttachmentSessionPart,
  DesktopTransformationSessionPart,
} from "@shared/session-types"
import { AttachmentImagePreview } from "../../composer/attachment-image-preview"
import { AttachmentFileActions } from "./attachment-file-actions"
import { attachmentRoutingMessage } from "./attachment-routing-message"
import { makeChatAttachmentImageSource } from "@renderer/components/desktop/image-viewer/image-source"
import {
  useConversationImageAccess,
  useImageViewer,
} from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import { useImagePreview } from "@renderer/components/desktop/image-viewer/use-chat-image-preview"

const safePreviewMediaTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
])

export function MessageAttachment({
  part,
  readOnly = false,
  alignMixedAttachmentHeights = false,
  fill = false,
}: {
  part: DesktopAttachmentSessionPart
  readOnly?: boolean
  alignMixedAttachmentHeights?: boolean
  fill?: boolean
}): React.JSX.Element {
  const viewer = useImageViewer()
  const access = useConversationImageAccess("attachment")
  const layout = useContext(MainLayoutContext)
  const source = makeChatAttachmentImageSource(
    part.sessionId,
    part.assetId,
    part.displayName,
    readOnly,
    access
  )
  const isCurrent = () => !access || access.isCurrent(source)
  const openFile = layout?.openFile
  const openDocument =
    openFile && documentFormat(part.displayName)
      ? () =>
          openFile(
            `attachment://${encodeURIComponent(part.assetId)}/${encodeURIComponent(part.displayName)}`
          )
      : undefined
  const { url: previewUrl } = useImagePreview(
    safePreviewMediaTypes.has(part.mediaType) ? source : undefined,
    { thumbnail: true }
  )
  const [failedPreviewUrl, setFailedPreviewUrl] = useState<string | null>(null)
  const visiblePreviewUrl = previewUrl && previewUrl !== failedPreviewUrl ? previewUrl : null

  if (visiblePreviewUrl) {
    return (
      <AttachmentImagePreview
        src={visiblePreviewUrl}
        displayName={part.displayName}
        alignMixedAttachmentHeights={alignMixedAttachmentHeights}
        fill={fill}
        onOpen={
          viewer
            ? () => {
                if (isCurrent()) viewer.openImage(source)
              }
            : undefined
        }
        actionsOnHover
        onError={() => setFailedPreviewUrl(visiblePreviewUrl)}
        actions={!readOnly ? <AttachmentFileActions source={source} preview /> : undefined}
      />
    )
  }

  return (
    <Attachment
      data-display="file-card"
      state="done"
      size="sm"
      className={cn(
        "flex-nowrap",
        fill ? "size-full min-w-0" : "max-w-72",
        alignMixedAttachmentHeights && "h-20"
      )}
    >
      <AttachmentMedia variant={visiblePreviewUrl ? "image" : "icon"}>
        {visiblePreviewUrl ? (
          <img
            src={visiblePreviewUrl}
            alt=""
            onError={() => setFailedPreviewUrl(visiblePreviewUrl)}
          />
        ) : (
          createElement(getFileIcon(part.displayName, part.mediaType))
        )}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={part.displayName}>
          {openDocument ? (
            <button
              className="text-left hover:underline"
              onClick={() => {
                if (isCurrent()) openDocument()
              }}
            >
              {part.displayName}
            </button>
          ) : (
            part.displayName
          )}
        </AttachmentTitle>
        <AttachmentDescription>
          {fileKind(part.mediaType)} · {formatBytes(part.sizeBytes)}
        </AttachmentDescription>
      </AttachmentContent>
      {!readOnly ? (
        <AttachmentActions>
          <AttachmentFileActions source={source} onOpen={openDocument} />
        </AttachmentActions>
      ) : null}
    </Attachment>
  )
}

export function MessageTransformation({
  part,
}: {
  part: DesktopTransformationSessionPart
}): React.JSX.Element {
  const failed = part.status === "failed" || Boolean(part.transformationError)
  const processing = part.status === "pending" || part.status === "running"
  return (
    <Attachment state={failed ? "error" : processing ? "processing" : "done"} size="xs">
      <AttachmentMedia variant="icon">
        <FileText />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>
          {processing ? "正在处理附件" : failed ? "图片未发送" : "附件已处理"}
        </AttachmentTitle>
        <AttachmentDescription aria-live={failed ? "polite" : undefined}>
          {part.transformationError
            ? attachmentRoutingMessage(part.transformationError)
            : transformationLabel(part.kind)}
        </AttachmentDescription>
      </AttachmentContent>
    </Attachment>
  )
}

function fileKind(mediaType: string): string {
  if (mediaType.startsWith("image/")) return "图片"
  if (mediaType.includes("pdf")) return "PDF"
  if (mediaType.startsWith("text/")) return "文本"
  return "文件"
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function transformationLabel(kind: DesktopTransformationSessionPart["kind"]): string {
  if (kind === "document_extract") return "文档内容"
  if (kind === "tool_mount") return "工具资源"
  return "已作为原生图片输入"
}
