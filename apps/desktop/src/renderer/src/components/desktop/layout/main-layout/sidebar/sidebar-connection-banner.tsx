import { CircleAlert } from "lucide-react"
import { useRef, useState } from "react"

import { Alert, AlertDescription, AlertTitle } from "@renderer/components/ui/alert"
import { Button } from "@renderer/components/ui/button"
import { Spinner } from "@renderer/components/ui/spinner"

export function SidebarConnectionBanner({
  reason,
  onRetry,
}: {
  reason: string
  onRetry: () => Promise<void>
}) {
  const pending = useRef(false)
  const [retrying, setRetrying] = useState(false)
  const retry = async () => {
    if (pending.current) return
    pending.current = true
    setRetrying(true)
    try {
      await onRetry()
    } catch {
      // The existing connection flow publishes the current failure reason.
    } finally {
      pending.current = false
      setRetrying(false)
    }
  }

  return (
    <div className="shrink-0 px-3 pt-1 pb-2">
      <Alert
        role="status"
        aria-label="后台连接状态"
        aria-busy={retrying}
        className="gap-1 border-sidebar-border bg-sidebar-accent/50 text-sidebar-foreground"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CircleAlert
            aria-hidden
            className="size-4 shrink-0 text-status-warning"
            strokeWidth={1.75}
          />
          <AlertTitle className="min-w-0 flex-1 text-xs">
            {retrying ? "正在恢复连接" : "暂时无法连接后台"}
          </AlertTitle>
          <Button
            type="button"
            variant="ghost"
            shape="pill"
            size="sm"
            className="-mr-1 shrink-0 px-2 text-xs hover:bg-sidebar-accent"
            disabled={retrying}
            onClick={() => void retry()}
          >
            {retrying ? (
              <Spinner
                aria-hidden
                data-icon="inline-start"
                className="motion-reduce:animate-none"
              />
            ) : null}
            {retrying ? "连接中" : "重试"}
          </Button>
        </div>
        <AlertDescription className="text-xs leading-relaxed text-sidebar-muted">
          项目和会话将在连接恢复后显示。
          {reason ? (
            <details className="mt-1">
              <summary className="w-fit cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                查看详情
              </summary>
              <p className="mt-1 max-h-24 overflow-auto wrap-anywhere whitespace-pre-wrap select-text">
                {reason}
              </p>
            </details>
          ) : null}
        </AlertDescription>
      </Alert>
    </div>
  )
}
