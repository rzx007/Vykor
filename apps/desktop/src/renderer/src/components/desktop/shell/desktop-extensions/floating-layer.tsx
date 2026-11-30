import { Maximize2, Minus, Move, RefreshCw, Scaling, X } from "lucide-react"
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import { Button } from "@renderer/components/ui/button"
import { toast } from "@renderer/lib/toast"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionRect,
} from "@shared/desktop-extension-types"
import { entryKey, findEntry, useDesktopExtensions } from "./context"
import { ExtensionFrame } from "./frame"
import { ExtensionReloadDialog } from "./reload-dialog"
import { useSessionViews } from "./session-views"

export type FloatingView = { entry: DesktopExtensionEntry; focus: number; load: number }
type Rect = DesktopExtensionRect
type Action = "move" | "resize"
type Viewport = { width: number; height: number }

export function clampRect(rect: Rect, viewport: Viewport): Rect {
  const width = Math.min(viewport.width, Math.max(240, rect.width))
  const height = Math.min(viewport.height, Math.max(100, rect.height))
  return {
    width,
    height,
    x: Math.max(0, Math.min(rect.x, viewport.width - width)),
    y: Math.max(0, Math.min(rect.y, viewport.height - height)),
  }
}

function changeRect(rect: Rect, action: Action, dx: number, dy: number): Rect {
  return action === "move"
    ? { ...rect, x: rect.x + dx, y: rect.y + dy }
    : { ...rect, width: rect.width + dx, height: rect.height + dy }
}

function viewport(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight }
}
function failure(error: unknown) {
  toast.error("浮窗操作未完成", error instanceof Error ? error.message : String(error))
}

function FloatingWindow({
  view,
  reload,
  size,
  index,
}: {
  view: FloatingView
  reload: (entry: DesktopExtensionEntry) => void
  size: Viewport
  index: number
}) {
  const host = useDesktopExtensions()!
  const session = useSessionViews()
  const id = desktopExtensionKey(view.entry)
  const saved = host.snapshot!.prefs.floating[id]?.rect
  const initialSize = view.entry.defaultSize ?? { width: 310, height: 240 }
  const initial = saved ?? {
    ...initialSize,
    x: size.width - initialSize.width - 24 - index * 16,
    y: 64 + index * 32,
  }
  const [draft, setDraft] = useState<Rect | null>(null)
  const rect = clampRect(draft ?? initial, size)
  const [collapsed, setCollapsed] = useState(false)
  const container = useRef<HTMLElement>(null)
  const drag = useRef<{
    id: number
    startX: number
    startY: number
    rect: Rect
    action: Action
  } | null>(null)
  const revision = useRef(0)
  const heading = view.entry.title
  const available = findEntry(host.snapshot, view.entry, "shell.floating")
  const updated = available && available.packageDigest !== view.entry.packageDigest

  useEffect(() => {
    if (view.focus) {
      setCollapsed(false)
      container.current?.focus()
    }
  }, [view.focus])

  function commit(next: Rect) {
    const token = ++revision.current
    setDraft(next)
    void host
      .save({ kind: "floating", key: entryKey(view.entry), rect: next })
      .catch(failure)
      .finally(() => {
        if (token === revision.current) setDraft(null)
      })
  }
  function controls(action: Action) {
    return {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = {
          id: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          rect,
          action,
        }
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const start = drag.current
        if (!start || start.id !== event.pointerId) return
        setDraft(
          clampRect(
            changeRect(
              start.rect,
              action,
              event.clientX - start.startX,
              event.clientY - start.startY
            ),
            size
          )
        )
      },
      onPointerUp(event: PointerEvent<HTMLButtonElement>) {
        const start = drag.current
        if (!start || start.id !== event.pointerId) return
        drag.current = null
        if (start.startX !== event.clientX || start.startY !== event.clientY)
          commit(
            clampRect(
              changeRect(
                start.rect,
                action,
                event.clientX - start.startX,
                event.clientY - start.startY
              ),
              size
            )
          )
        else setDraft(null)
      },
      onPointerCancel() {
        drag.current = null
        setDraft(null)
      },
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        const steps: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1],
        }
        const delta = steps[event.key]
        if (!delta) return
        event.preventDefault()
        const step = event.shiftKey ? 32 : 8
        commit(clampRect(changeRect(rect, action, delta[0] * step, delta[1] * step), size))
      },
    }
  }
  return (
    <section
      tabIndex={-1}
      aria-label={heading}
      ref={container}
      className="pointer-events-auto absolute flex flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-md outline-none focus-within:ring-1 focus-within:ring-ring"
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: collapsed ? undefined : rect.height,
        zIndex: view.focus,
      }}
    >
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b px-1">
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 cursor-move touch-none justify-start"
          aria-label={"移动 " + heading}
          title="拖动或使用方向键移动"
          {...controls("move")}
        >
          <Move />
          <span className="truncate">{heading}</span>
        </Button>
        {available && (
          <ExtensionReloadDialog
            key={JSON.stringify([available.version, available.packageDigest])}
            title="重新加载浮窗"
            pageTitle={heading}
            reload={() => reload(available)}
            trigger={
              <Button
                variant="ghost"
                shape="circle"
                size="icon-sm"
                aria-label={"重新加载 " + heading}
                title={updated ? "加载新版本" : "重新加载"}
              >
                <RefreshCw />
              </Button>
            }
          />
        )}
        <Button
          disabled={collapsed}
          variant="ghost"
          shape="circle"
          size="icon-sm"
          aria-label={"缩放 " + heading}
          title="拖动或使用方向键调整大小"
          className="cursor-nwse-resize touch-none"
          {...controls("resize")}
        >
          <Scaling />
        </Button>
        <Button
          variant="ghost"
          shape="circle"
          size="icon-sm"
          aria-label={(collapsed ? "展开 " : "收起 ") + heading}
          title={collapsed ? "展开" : "收起"}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <Maximize2 /> : <Minus />}
        </Button>
        <Button
          variant="ghost"
          shape="circle"
          size="icon-sm"
          aria-label={"关闭 " + heading}
          title="关闭"
          onClick={() => void host.close(view.entry).catch(failure)}
        >
          <X />
        </Button>
      </div>
      <div hidden={collapsed} className="min-h-0 flex-1">
        <ExtensionFrame
          key={view.load + ":" + (view.entry.followSession ? (session?.sessionId ?? "") : "")}
          entry={view.entry}
          collapsed={collapsed}
        />
      </div>
    </section>
  )
}

export function FloatingLayer({
  views,
  reload,
}: {
  views: FloatingView[]
  reload: (entry: DesktopExtensionEntry) => void
}) {
  const [size, setSize] = useState(viewport)
  useEffect(() => {
    const resize = () => setSize(viewport())
    window.addEventListener("resize", resize)
    return () => window.removeEventListener("resize", resize)
  }, [])
  return (
    <div className="pointer-events-none fixed inset-0 z-20">
      {views.map((view, index) => (
        <FloatingWindow
          key={desktopExtensionKey(view.entry)}
          view={view}
          reload={reload}
          size={size}
          index={index}
        />
      ))}
    </div>
  )
}
