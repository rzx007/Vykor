import { useLayoutEffect, useState } from "react"
import {
  BookOpen,
  FileText,
  List,
  MoreHorizontal,
  PanelRight,
  PanelsTopLeft,
  Puzzle,
  Search,
  X,
} from "lucide-react"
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
  return (
    <div
      role="tablist"
      aria-label="会话视图"
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-3 py-1"
    >
      <Button
        role="tab"
        aria-selected={!session.selected}
        size="sm"
        variant={session.selected ? "ghost" : "secondary"}
        onClick={session.selectChat}
      >
        对话
      </Button>
      {entries.map((entry) => {
        const key = desktopExtensionKey(entry)
        const opened = session.views.find(
          (v) => v.sessionId === session.sessionId && desktopExtensionKey(v.entry) === key
        )
        const active = !!opened && opened.id === session.selected
        return (
          <div className="flex shrink-0 items-center" key={key}>
            <Button
              role="tab"
              aria-selected={active}
              size="sm"
              variant={active ? "secondary" : "ghost"}
              onClick={() => session.open(entry)}
            >
              {entry.title}
            </Button>
            {opened && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={"关闭 " + entry.title}
                onClick={() => session.close(opened.id)}
              >
                <X />
              </Button>
            )}
          </div>
        )
      })}
    </div>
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
  placement: "conversation.header.actions" | "composer.actions"
}) {
  const host = useDesktopExtensions(),
    session = useSessionViews()
  const [error, setError] = useState("")
  if (!session?.sessionId || !host?.snapshot?.online) return null
  const entries = host.snapshot.entries.filter((entry) => entry.placement === placement)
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
  return (
    <div className="flex shrink-0 items-center gap-1">
      {entries.slice(0, 2).map((entry) => {
        const Icon = actionIcons[entry.icon as keyof typeof actionIcons] ?? Puzzle
        return (
          <Button
            key={desktopExtensionKey(entry)}
            title={entry.title}
            aria-label={entry.title}
            size="icon-sm"
            variant="ghost"
            onClick={() => void open(entry)}
          >
            <Icon />
          </Button>
        )
      })}
      {entries.length > 2 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="icon-sm" variant="ghost" aria-label="更多扩展操作" />}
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
