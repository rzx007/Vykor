import { useLayoutEffect, useState } from "react"
import type { DesktopComposerPlacement } from "@vykor/protocol"
import {
  BookOpen,
  FileText,
  List,
  MoreHorizontal,
  PanelRight,
  PanelsTopLeft,
  Puzzle,
  Search,
} from "lucide-react"
import { Tabs, TabsList, TabsTrigger } from "@renderer/components/motion/tabs"
import { Button } from "@renderer/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@renderer/components/ui/dropdown-menu"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { useConversationScroller } from "../../conversation-page/transcript/conversation-scroll-context"
import { entryKey, useDesktopExtensions } from "./context"
import { useSessionViews } from "./session-views"
import { ComposerComponent } from "./composer-component"
import { ComposerSlot } from "./composer-slot"

export function TranscriptExtensionTarget({ sessionId }: { sessionId: string }) {
  const scroller = useConversationScroller()
  const register = useSessionViews()?.registerTranscript
  useLayoutEffect(() => {
    return scroller ? register?.(sessionId, scroller) : undefined
  }, [register, scroller, sessionId])
  return null
}

export function ConversationExtensionTabs() {
  const host = useDesktopExtensions(),
    session = useSessionViews()
  if (!session?.sessionId || !host?.snapshot?.online) return null
  const entries = host.snapshot.entries.filter((e) => e.placement === "conversation.view")
  if (!entries.length) return null
  const selected = session.views.find(
    (view) => view.id === session.selected && view.sessionId === session.sessionId
  )
  const indicatorStyle = "inset-x-2.5 bottom-0 h-0.5 rounded-full bg-primary"
  const tabStyle = "mb-0 h-8 min-h-8 gap-1.5 px-2.5 py-0 text-xs"
  return (
    <Tabs
      variant="underline"
      className="conversation-tabs min-w-0 shrink-0 px-2 shadow-[inset_0_-1px_var(--border)]"
      value={selected ? desktopExtensionKey(selected.entry) : "chat"}
      onValueChange={(value) => {
        if (value === "chat") return session.selectChat()
        const entry = entries.find((item) => desktopExtensionKey(item) === value)
        if (entry) session.open(entry)
      }}
    >
      <TabsList aria-label="会话视图" className="flex gap-0 border-0">
        <TabsTrigger value="chat" indicatorClassName={indicatorStyle} className={tabStyle}>
          对话
        </TabsTrigger>
        {entries.map((entry) => {
          const key = desktopExtensionKey(entry)
          const description = entry.title + " · " + (entry.pluginDisplayName ?? entry.pluginId)
          return (
            <TabsTrigger
              key={key}
              value={key}
              indicatorClassName={indicatorStyle}
              title={description}
              className={tabStyle}
            >
              <span className="max-w-36 truncate">{entry.title}</span>
              {entries.some((other) => other !== entry && other.title === entry.title) && (
                <span className="max-w-20 truncate text-muted-foreground">
                  {entry.pluginDisplayName ?? entry.pluginId}
                </span>
              )}
            </TabsTrigger>
          )
        })}
      </TabsList>
    </Tabs>
  )
}

const actionIcons = {
  "book-open": BookOpen,
  "file-text": FileText,
  list: List,
  "panel-right": PanelRight,
  "panels-top-left": PanelsTopLeft,
  search: Search,
}
export function SessionExtensionButtons({
  placement,
}: {
  placement: "conversation.header.actions" | DesktopComposerPlacement
}) {
  const host = useDesktopExtensions(),
    session = useSessionViews()
  const [error, setError] = useState("")
  if (!session?.sessionId || !host?.snapshot?.online || host.catalogError) return null
  const entries = host.snapshot.entries.filter((entry) =>
    entry.placement === placement && (!entry.component || session.extensionSessionGeneration !== undefined)
  )
  if (!entries.length) return null
  const open = async (entry: DesktopExtensionEntry) => {
    try {
      setError("")
      const sessionId = session.sessionId!
      const key = await window.desktop.desktopExtensions.actionTarget({
        key: entryKey(entry),
        sessionId,
      })
      if (window.location.hash.split("?")[0] !== "#/conversation/" + encodeURIComponent(sessionId))
        return
      session.open(key)
    } catch {
      setError("当前会话无法打开此扩展")
    }
  }
  const renderButton = (entry: DesktopExtensionEntry) => {
    const Icon = actionIcons[entry.icon as keyof typeof actionIcons] ?? Puzzle
    return (
      <Button
        key={desktopExtensionKey(entry)}
        type="button"
        shape="circle"
        title={entry.title}
        aria-label={entry.title}
        size="icon-sm"
        variant="ghost"
        onClick={() => void open(entry)}
      >
        <Icon />
      </Button>
    )
  }
  if (placement !== "conversation.header.actions") {
    const sessionId = session.sessionId
    const generation = host.snapshot.connectionGeneration
    return (
      <>
        <ComposerSlot
          placement={placement}
          entries={entries.sort((a, b) => a.pluginId.localeCompare(b.pluginId))}
          renderEntry={(entry) =>
            entry.component ? (
              <ComposerComponent
                key={JSON.stringify([
                  generation,
                  session.extensionSessionGeneration,
                  sessionId,
                  entry.scope,
                  entry.version,
                  entry.packageDigest,
                  entry.approvedCapabilities,
                ])}
                entry={entry}
                placement={placement}
                sessionId={sessionId}
                generation={generation}
              />
            ) : (
              renderButton(entry)
            )
          }
        />
        {error && (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        )}
      </>
    )
  }
  return (
    <div className="flex shrink-0 items-center gap-1">
      {entries.slice(0, 2).map(renderButton)}
      {entries.length > 2 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                shape="circle"
                aria-label="更多扩展操作"
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuGroup>
              {entries.slice(2).map((entry) => (
                <DropdownMenuItem key={desktopExtensionKey(entry)} onClick={() => void open(entry)}>
                  {entry.title}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  )
}
