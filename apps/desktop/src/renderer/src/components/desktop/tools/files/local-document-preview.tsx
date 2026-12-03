import { useEffect, useMemo, useRef, useState } from "react"
import { RefreshCw } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import { Spinner } from "@renderer/components/ui/spinner"
import { DOCUMENT_PREVIEW_URL } from "@shared/document-preview"

export function LocalDocumentPreview({
  name,
  bytes,
}: {
  name: string
  bytes: ArrayBuffer
}): React.JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const section = useRef<HTMLElement>(null)
  const ready = useRef(false)
  const [revision, setRevision] = useState(0)
  const request = useMemo(() => ({ name, bytes, revision }), [name, bytes, revision])
  const [loaded, setLoaded] = useState<{ request: typeof request; error: string | null }>()
  const current = loaded?.request === request
  const loading = !current
  const error = current ? loaded.error : null
  const previewUrl = typeof window.desktop === "undefined"
    ? new URL("document-preview/index.html", document.baseURI).href
    : DOCUMENT_PREVIEW_URL

  useEffect(() => {
    const { name, bytes } = request
    const settle = (error: string | null) => setLoaded({ request, error })
    const send = () => {
      const style = section.current && getComputedStyle(section.current)
      frame.current?.contentWindow?.postMessage(
        {
          type: "document:open",
          name,
          bytes,
          colors: style
            ? {
                background: style.backgroundColor,
                foreground: style.color,
                border: style.borderTopColor,
              }
            : undefined,
        },
        "*"
      )
    }
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return
      if (event.data?.type === "document:ready") {
        ready.current = true
        send()
      }
      if (["document:loaded", "document:error"].includes(event.data?.type))
        window.clearTimeout(timeout)
      if (event.data?.type === "document:loaded") settle(null)
      if (event.data?.type === "document:error") {
        settle(typeof event.data.detail === "string" ? event.data.detail : "文档预览失败。")
      }
    }
    const timeout = window.setTimeout(() => {
      settle("文档加载超时，请重试或使用本地应用打开。")
    }, 60_000)
    window.addEventListener("message", receive)
    // Both hosts apply theme colors to the root DOM. The Web host has no Desktop appearance provider.
    const appearance = new MutationObserver(() => { if (ready.current) send() })
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] })
    if (ready.current) send()
    return () => {
      appearance.disconnect()
      window.clearTimeout(timeout)
      window.removeEventListener("message", receive)
    }
  }, [request])

  return (
    <section
      ref={section}
      className="relative flex h-full min-h-0 flex-col border-border bg-muted/30 text-foreground"
      aria-label={`${name} 只读预览`}
    >
      <iframe
        ref={frame}
        title={`${name} 文档内容`}
        src={previewUrl}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0"
      />
      {loading ? (
        <div
          role="status"
          className="absolute inset-0 flex items-center justify-center gap-2 bg-background/80 text-sm text-muted-foreground"
        >
          <Spinner />
          正在预览…
        </div>
      ) : null}
      {error ? (
        <div
          role="alert"
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-6 text-sm"
        >
          <p className="max-w-md break-words text-destructive">{error}</p>
          <Button variant="control" shape="pill" onClick={() => setRevision((value) => value + 1)}>
            <RefreshCw data-icon="inline-start" />
            重试
          </Button>
        </div>
      ) : null}
    </section>
  )
}
