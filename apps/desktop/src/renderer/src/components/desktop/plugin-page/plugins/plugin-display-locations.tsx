import { useState } from "react"
import { Link } from "@tanstack/react-router"
import { ArrowUpRight } from "lucide-react"
import { Button, buttonVariants } from "@renderer/components/ui/button"
import { Switch } from "@renderer/components/ui/switch"
import { toast } from "@renderer/lib/toast"
import { cn } from "@renderer/lib/utils"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"
import {
  entryKey,
  useDesktopExtensions,
  type ExtensionHost,
} from "../../shell/desktop-extensions/context"

type Placement = DesktopExtensionEntry["placement"]
type Area = readonly [x: number, y: number, width: number, height: number]

// Coordinates use the same miniature desktop window for every placement.
const locations = {
  "main.page": {
    title: "侧栏工作台",
    areas: [
      [5, 31, 18, 6],
      [30, 8, 66, 45],
    ],
  },
  "start.visual": {
    title: "新对话起始页",
    areas: [[51, 18, 21, 18]],
    appearanceAction: "选择起始页造型",
  },
  "appearance.theme": {
    title: "全局主题",
    areas: [[2, 2, 96, 56]],
    appearanceAction: "选择插件主题",
  },
  "shell.brand": { title: "侧栏品牌", areas: [[5, 6, 18, 8]], appearanceAction: "选择应用内品牌" },
  "shell.floating": { title: "全局浮窗", areas: [[68, 24, 27, 23]] },
  "conversation.view": { title: "会话顶部标签", areas: [[32, 6, 24, 7]] },
  "tools.panel": { title: "会话工具面板", areas: [[74, 6, 22, 48]] },
  "conversation.header.actions": { title: "会话标题栏操作", areas: [[76, 6, 17, 7]] },
  "composer.above": { title: "输入框上方", areas: [[33, 34, 57, 5]] },
  "composer.toolbar.left": { title: "输入框工具栏左侧", areas: [[35, 46, 15, 5]] },
  "composer.toolbar.right": { title: "输入框工具栏右侧", areas: [[67, 46, 15, 5]] },
  "settings.extension": { title: "插件偏好", areas: [[32, 26, 60, 23]] },
} satisfies Record<Placement, { title: string; areas: Area[]; appearanceAction?: string }>

function LocationDiagram({ placement }: { placement: Placement }) {
  return (
    <svg viewBox="0 0 100 60" aria-hidden="true" className="w-24 shrink-0 text-foreground">
      <rect x="1" y="1" width="98" height="58" rx="5" className="fill-background stroke-border" />
      <path d="M6 2H26V58H6Q2 58 2 54V6Q2 2 6 2Z" fill="currentColor" opacity=".045" />
      <g fill="currentColor" opacity=".18">
        <rect x="6" y="7" width="14" height="5" rx="2" />
        <rect x="6" y="19" width="14" height="3" rx="1.5" />
        <rect x="6" y="26" width="11" height="3" rx="1.5" />
        <rect x="6" y="33" width="14" height="3" rx="1.5" />
        <rect x="33" y="8" width="21" height="4" rx="2" />
        <rect x="33" y="20" width="40" height="3" rx="1.5" />
        <rect x="33" y="26" width="27" height="3" rx="1.5" />
      </g>
      <rect x="32" y="41" width="60" height="12" rx="3" className="fill-background stroke-border" />
      {locations[placement].areas.map(([x, y, width, height]) => (
        <rect
          key={x}
          x={x}
          y={y}
          width={width}
          height={height}
          rx="2"
          className="fill-primary/20 stroke-primary"
          strokeWidth="1.5"
        />
      ))}
    </svg>
  )
}

function FloatingControls({ entry, host }: { entry: DesktopExtensionEntry; host: ExtensionHost }) {
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "浮窗操作失败，请重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button
        variant="outline"
        shape="pill"
        size="sm"
        disabled={busy}
        aria-label={"打开浮窗 " + entry.title}
        onClick={() => void run(() => host.open(entryKey(entry)))}
      >
        打开{entry.title}
      </Button>
      <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Switch
          size="sm"
          aria-label={"重启恢复 " + entry.title}
          disabled={busy}
          checked={!!host.snapshot?.prefs.floating[desktopExtensionKey(entry)]?.restore}
          onCheckedChange={(restore) =>
            void run(() => host.save({ kind: "floating", key: entryKey(entry), restore }))
          }
        />
        重启恢复
      </label>
    </div>
  )
}

export function PluginDisplayLocations({ pluginId }: { pluginId: string }) {
  const host = useDesktopExtensions()
  if (!host?.snapshot?.online) return null
  const groups = new Map<Placement, DesktopExtensionEntry[]>()
  for (const entry of host.snapshot.entries) {
    if (entry.pluginId !== pluginId) continue
    const group = groups.get(entry.placement)
    if (group) group.push(entry)
    else groups.set(entry.placement, [entry])
  }
  if (!groups.size) return null
  return (
    <section aria-label="显示位置" className="flex flex-col gap-3">
      <h2 className="text-[15px] font-semibold">显示位置</h2>
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-x-6 gap-y-4">
        {Array.from(groups, ([placement, entries]) => {
          const location = locations[placement]
          return (
            <li key={placement} className="flex min-w-0 items-start gap-3">
              <LocationDiagram placement={placement} />
              <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
                <h3 className="text-sm font-medium">{location.title}</h3>
                {placement === "main.page" ? (
                  entries.map((entry) => (
                    <Link
                      key={entry.id}
                      to="/workbench/$contributionKey"
                      aria-label={"打开 " + entry.title}
                      params={{ contributionKey: desktopExtensionKey(entry) }}
                      className={cn(
                        buttonVariants({ shape: "pill", size: "sm", variant: "outline" }),
                        "max-w-full"
                      )}
                    >
                      <span className="truncate">打开{entry.title}</span>
                      <ArrowUpRight aria-hidden="true" data-icon="inline-end" />
                    </Link>
                  ))
                ) : placement === "shell.floating" ? (
                  entries.map((entry) => (
                    <FloatingControls key={desktopExtensionKey(entry)} entry={entry} host={host} />
                  ))
                ) : (
                  <>
                    <p className="text-xs leading-5 break-words text-muted-foreground">
                      {entries.map((entry) => entry.title).join("、")}
                    </p>
                    {"appearanceAction" in location && (
                      <Link
                        to="/settings/$section"
                        params={{ section: "appearance" }}
                        hash={placement}
                        className="rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-ring"
                      >
                        {location.appearanceAction}
                      </Link>
                    )}
                  </>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
