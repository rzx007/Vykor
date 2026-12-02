import { useEffect, useState } from "react"
import { FileText } from "lucide-react"
import { DesktopEmptyState } from "@renderer/components/desktop/shared/desktop-empty-state"
import { LocalDocumentPreview } from "@renderer/components/desktop/tools/files/local-document-preview"
import { Spinner } from "@renderer/components/ui/spinner"
import { documentFormat, MAX_DOCUMENT_PREVIEW_BYTES, type AttachmentDocumentPreview } from "@shared/document-preview"

import type { AttachmentSource } from "@renderer/components/desktop/image-viewer/image-source"
import { readAttachmentBytes } from "@renderer/components/desktop/image-viewer/attachment-read"

export function AttachmentDocumentPanel({ source }: { source: AttachmentSource }): React.JSX.Element {
  const [loaded, setLoaded] = useState<{ source: AttachmentSource; result: AttachmentDocumentPreview | Error | null }>()
  const result = loaded?.source === source ? loaded.result : null
  useEffect(() => {
    const setResult = (result: AttachmentDocumentPreview | Error | null) => setLoaded({ source, result })
    const controller = new AbortController()
    let cancelled = false
    const invalidate = () => {
      if (cancelled || source.access?.isCurrent(source) !== false) return
      cancelled = true
      controller.abort()
      setResult(new Error("附件所属会话已失效。"))
    }
    const unsubscribe = source.access?.subscribe(invalidate)
    invalidate()
    if (!cancelled) void readAttachmentBytes(source, MAX_DOCUMENT_PREVIEW_BYTES, { signal: controller.signal }).then(
      ({ asset, bytes }) => {
        invalidate()
        const format = documentFormat(asset.displayName)
        if (!cancelled) setResult(format ? { name: asset.displayName, format, bytes } : new Error("暂不支持预览这种文档格式。"))
      },
      (error: unknown) => {
        if (!cancelled) setResult(error instanceof Error ? error : new Error(String(error)))
      }
    )
    return () => {
      cancelled = true
      controller.abort()
      unsubscribe?.()
    }
  }, [source])

  if (result instanceof Error) {
    return <DesktopEmptyState icon={FileText} size="sm" title="无法预览附件" description={result.message} />
  }
  if (!result) {
    return <div role="status" className="flex h-full items-center justify-center gap-2 text-ui-muted">
      <Spinner /> 正在读取附件…
    </div>
  }
  return <LocalDocumentPreview name={result.name} bytes={result.bytes} />
}
