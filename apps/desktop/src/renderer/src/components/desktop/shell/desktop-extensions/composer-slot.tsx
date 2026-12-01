import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { MoreHorizontal } from "lucide-react"
import type { DesktopComposerPlacement } from "@vykor/protocol"
import { Button } from "@renderer/components/ui/button"
import { cn } from "@renderer/lib/utils"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"

export function ComposerSlot({
  placement,
  entries,
  renderEntry,
}: {
  placement: DesktopComposerPlacement
  entries: DesktopExtensionEntry[]
  renderEntry(entry: DesktopExtensionEntry): ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  const [folded, setFolded] = useState(false)
  const popupId = useId()
  const isLeft = placement === "composer.toolbar.left"
  const entryKeys = JSON.stringify(entries.map(desktopExtensionKey))
  useLayoutEffect(() => {
    const node = list.current
    const form = node?.closest("form")
    if (!node || !form || placement === "composer.above") return
    const controls = Array.from(node.querySelectorAll<HTMLElement>("[data-slot-control]"))
    // Closed popovers have no layout box. Retain the last visible width of each control.
    const widths = controls.map(() => 32)
    const measure = () => {
      const width = form.clientWidth
      if (!width) return
      controls.forEach((control, i) => {
        const measured = control.getBoundingClientRect().width
        if (measured) widths[i] = measured
      })
      const needed = widths.reduce((sum, size) => sum + size, 0) + (widths.length - 1) * 4
      setFolded(width <= 576 || needed > width / 4)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(form)
    controls.forEach((control) => observer.observe(control))
    return () => observer.disconnect()
  }, [entryKeys, placement])

  return (
    <div data-composer-extension={placement} className="min-w-0 shrink-0">
      {folded && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          shape="circle"
          popoverTarget={popupId}
          title={isLeft ? "更多左侧扩展" : "更多右侧扩展"}
          aria-label={isLeft ? "更多左侧扩展" : "更多右侧扩展"}
        >
          <MoreHorizontal />
        </Button>
      )}
      <div
        ref={list}
        id={popupId}
        popover={folded ? "auto" : undefined}
        className={cn(
          folded
            ? "fixed inset-auto m-0 max-h-64 max-w-80 overflow-auto rounded-xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-border [&:popover-open]:grid [&:popover-open]:gap-1"
            : "flex min-w-0 items-center gap-1",
          folded && (isLeft ? "[position-area:top_span-right]" : "[position-area:top_span-left]"),
          placement === "composer.above" && "flex-wrap"
        )}
      >
        {entries.map((entry) => (
          <div
            key={desktopExtensionKey(entry)}
            className={cn(
              "flex min-w-0 items-center",
              folded && "justify-between gap-3 px-1.5",
              placement === "composer.above" && entry.component && "basis-full"
            )}
          >
            {folded && (
              <span className="min-w-0 text-xs">
                {entry.title}
                <small className="block truncate text-muted-foreground">
                  {entry.pluginDisplayName ?? entry.pluginId}
                </small>
              </span>
            )}
            <div
              data-slot-control=""
              className={placement === "composer.above" ? "min-w-0 grow" : "w-max max-w-full"}
            >
              {renderEntry(entry)}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
