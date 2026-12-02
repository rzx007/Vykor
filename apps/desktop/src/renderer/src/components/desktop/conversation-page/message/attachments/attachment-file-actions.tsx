import { Download, ExternalLink } from "lucide-react"

import { attachmentHostInput, type ImageSource } from "@renderer/components/desktop/image-viewer/image-source"
import { AttachmentAction } from "@renderer/components/ui/attachment"
import { readAttachmentBytes } from "@renderer/components/desktop/image-viewer/attachment-read"
import { toast } from "@renderer/lib/toast"

import { attachmentImageActionClassName } from "../../composer/attachment-image-preview"

export function AttachmentFileActions({
  source,
  preview = false,
  onOpen,
}: {
  source: Extract<ImageSource, { kind: "attachment" }>
  preview?: boolean
  onOpen?: () => void
}): React.JSX.Element | null {
  if (typeof window === "undefined") return null
  const openOriginal = window.desktop?.workspace?.openAttachment
  const canOpenOriginal = typeof openOriginal === "function"
  const { access, name } = source
  const className = preview ? attachmentImageActionClassName : undefined
  return (
    <>
      {(canOpenOriginal || onOpen) && <AttachmentAction
        aria-label={`打开 ${name}`}
        title="打开"
        className={className}
        onClick={() => {
          if (access?.isCurrent(source) === false) return
          if (onOpen) onOpen()
          else void openOriginal?.(attachmentHostInput(source)).catch((error: unknown) => {
            if (access?.isCurrent(source) !== false)
              toast.error(error instanceof Error ? error.message : "无法打开附件。")
          })
        }}
      >
        <ExternalLink />
      </AttachmentAction>}
      <AttachmentAction
        aria-label={`另存为 ${name}`}
        title="另存为"
        className={className}
        onClick={() => {
          if (access?.isCurrent(source) === false) return
          void downloadAttachment(source).catch((error: unknown) => {
            if (access?.isCurrent(source) !== false)
              toast.error(error instanceof Error ? error.message : "无法下载附件。")
          })
        }}
      >
        <Download />
      </AttachmentAction>
    </>
  )
}

async function downloadAttachment(source: Extract<ImageSource, { kind: "attachment" }>): Promise<void> {
  // Blob downloads are buffered by the browser; keep the allocation explicitly bounded.
  const { asset, bytes } = await readAttachmentBytes(source, 128 * 1024 * 1024, { allowEmpty: true })
  if (source.access?.isCurrent(source) === false) return
  const url = URL.createObjectURL(new Blob([bytes], { type: asset.mediaType }))
  try {
    const link = document.createElement("a")
    link.href = url
    link.download = asset.displayName
    if (source.access?.isCurrent(source)) link.click()
  } finally {
    // Browsers consume the URL asynchronously after the click.
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}
