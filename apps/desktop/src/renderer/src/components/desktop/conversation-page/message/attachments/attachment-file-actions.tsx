import { Download, ExternalLink } from "lucide-react"

import { attachmentHostInput, type ImageSource } from "@renderer/components/desktop/image-viewer/image-source"
import { AttachmentAction } from "@renderer/components/ui/attachment"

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
  if (typeof window === "undefined" || !window.desktop?.attachments) return null
  const { access, name } = source
  const className = preview ? attachmentImageActionClassName : undefined
  return (
    <>
      <AttachmentAction
        aria-label={`打开 ${name}`}
        title="打开"
        className={className}
        onClick={() => {
          if (access?.isCurrent(source) === false) return
          if (onOpen) onOpen()
          else void window.desktop.attachments.open(attachmentHostInput(source))
        }}
      >
        <ExternalLink />
      </AttachmentAction>
      <AttachmentAction
        aria-label={`另存为 ${name}`}
        title="另存为"
        className={className}
        onClick={() => {
          if (access?.isCurrent(source) !== false)
            void window.desktop.attachments.saveAs(attachmentHostInput(source))
        }}
      >
        <Download />
      </AttachmentAction>
    </>
  )
}
