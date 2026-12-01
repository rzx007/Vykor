import { Maximize2, Minus, MoreHorizontal, RefreshCw, X } from "lucide-react"
import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { Rnd } from "react-rnd"
import { Button } from "@renderer/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@renderer/components/ui/dropdown-menu"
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

export function clampRect(rect: Rect, viewport: Viewport, collapsed = false): Rect {
  const width = Math.min(viewport.width, Math.max(240, rect.width))
  const height = Math.min(viewport.height, Math.max(100, rect.height))
  return {
    width,
    height,
    x: Math.max(0, Math.min(rect.x, viewport.width - (collapsed ? Math.min(240, width) : width))),
    y: Math.max(0, Math.min(rect.y, viewport.height - (collapsed ? 36 : height))),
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
  const [collapsed, setCollapsed] = useState(false)
  const rect = clampRect(draft ?? initial, size, collapsed)
  const container = useRef<HTMLElement>(null)
  const [adjusting, setAdjusting] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [reloadOpen, setReloadOpen] = useState(false)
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
  function moveWithKeyboard(event: KeyboardEvent<HTMLButtonElement>) {
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      event.key
    ]
    if (!delta || (collapsed && event.altKey)) return
    event.preventDefault()
    const step = event.shiftKey ? 32 : 8
    commit(
      clampRect(
        changeRect(rect, event.altKey ? "resize" : "move", delta[0] * step, delta[1] * step),
        size,
        collapsed
      )
    )
  }
  const showControls = collapsed || adjusting || menuOpen
  const controlsClass = showControls
    ? ""
    : "pointer-events-none opacity-0 group-hover/window:pointer-events-auto group-hover/window:opacity-100 group-has-[:focus-visible]/window:pointer-events-auto group-has-[:focus-visible]/window:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
  return (
    <Rnd
      className="group/window"
      bounds="parent"
      position={{ x: rect.x, y: rect.y }}
      size={{
        width: collapsed ? Math.min(240, rect.width) : rect.width,
        height: collapsed ? 36 : rect.height,
      }}
      minWidth={Math.min(240, size.width)}
      minHeight={collapsed ? 36 : Math.min(100, size.height)}
      maxWidth={size.width}
      maxHeight={size.height}
      dragHandleClassName="floating-drag-handle"
      enableResizing={!collapsed}
      resizeHandleStyles={{
        bottomRight: { bottom: 0, right: 0, width: 22, height: 22, zIndex: 2 },
      }}
      resizeHandleComponent={{
        bottomRight: (
          <span
            title="拖动调整大小"
            aria-hidden="true"
            className={
              "pointer-events-none absolute right-1.5 bottom-1.5 size-2.5 rounded-br-sm border-r-2 border-b-2 border-foreground/55 " +
              controlsClass
            }
          />
        ),
      }}
      style={{ pointerEvents: "auto", zIndex: view.focus }}
      onDragStart={() => setAdjusting(true)}
      onResizeStart={() => setAdjusting(true)}
      onDragStop={(_, position) => {
        setAdjusting(false)
        if (position.x !== rect.x || position.y !== rect.y)
          commit(clampRect({ ...rect, x: position.x, y: position.y }, size, collapsed))
      }}
      onResizeStop={(_, _direction, element, _delta, position) => {
        setAdjusting(false)
        commit(
          clampRect({ ...position, width: element.offsetWidth, height: element.offsetHeight }, size)
        )
      }}
    >
      <section
        tabIndex={-1}
        aria-label={heading}
        ref={container}
        data-adjusting={adjusting || undefined}
        className={
          "relative size-full rounded-xl outline-none group-hover/window:shadow-md group-hover/window:ring-1 group-hover/window:ring-border focus-within:shadow-md focus-within:ring-1 focus-within:ring-border " +
          (adjusting || menuOpen ? "shadow-md ring-1 ring-border" : "")
        }
      >
        {collapsed && (
          <div className="flex h-full items-center rounded-full border bg-popover pr-12 pl-3 text-xs text-popover-foreground shadow-sm">
            <span className="truncate">{heading}</span>
          </div>
        )}
        <button
          type="button"
          className={
            "floating-drag-handle absolute top-0.5 left-1/2 z-10 grid h-6 w-11 -translate-x-1/2 cursor-grab touch-none place-items-center rounded-full outline-ring focus-visible:outline-2 active:cursor-grabbing " +
            controlsClass
          }
          aria-label={"移动 " + heading}
          title="拖动或使用方向键移动，Alt + 方向键调整大小"
          onKeyDown={moveWithKeyboard}
        >
          <span className="h-1.5 w-8 rounded-full bg-foreground/55 ring-1 ring-background/75" />
        </button>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                shape="circle"
                size="icon-sm"
                aria-label={heading + "操作"}
                title="浮窗操作"
                className={
                  "absolute top-1 right-1 z-10 bg-popover text-popover-foreground shadow-sm " +
                  controlsClass
                }
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-36">
            {available && (
              <DropdownMenuItem onClick={() => setReloadOpen(true)}>
                <RefreshCw />
                {updated ? "加载新版本" : "重新加载"}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => setCollapsed(!collapsed)}>
              {collapsed ? <Maximize2 /> : <Minus />}
              {collapsed ? "展开" : "收起"}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void host.close(view.entry).catch(failure)}>
              <X />
              关闭
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {available && (
          <ExtensionReloadDialog
            key={JSON.stringify([available.version, available.packageDigest])}
            title="重新加载浮窗"
            pageTitle={heading}
            open={reloadOpen}
            onOpenChange={setReloadOpen}
            reload={() => reload(available)}
          />
        )}
        <div hidden={collapsed} className="size-full">
          <ExtensionFrame
            key={view.load + ":" + (view.entry.followSession ? (session?.sessionId ?? "") : "")}
            entry={view.entry}
            collapsed={collapsed}
          />
        </div>
      </section>
    </Rnd>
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
    <div className="pointer-events-none fixed inset-0 z-20 has-[[data-adjusting]]:pointer-events-auto has-[[data-adjusting]]:[&_iframe]:pointer-events-none">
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
