import { useState } from "react"
import type { DesktopComposerPlacement } from "@vykor/protocol"
import { BookOpen, FileText, List, PanelRight, PanelsTopLeft, Puzzle, Search } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { entryKey, useDesktopExtensions } from "./context"
import { useSessionViews } from "./session-views"

export function useSessionEntryActions(
  placement: "conversation.header.actions" | DesktopComposerPlacement
) {
  const host = useDesktopExtensions()
  const session = useSessionViews()
  const [failedSession, setFailedSession] = useState<string | null>(null)
  if (!session?.sessionId || !host?.snapshot?.online || host.catalogError) return null
  const { sessionId } = session
  const { snapshot } = host

  const open = async (entry: DesktopExtensionEntry) => {
    setFailedSession(null)
    try {
      const target = await window.desktop.desktopExtensions.actionTarget({
        key: entryKey(entry),
        sessionId,
      })
      if (window.location.hash.split("?")[0] === "#/conversation/" + encodeURIComponent(sessionId))
        session.open(target)
    } catch {
      setFailedSession(sessionId)
    }
  }

  return {
    entries: snapshot.entries.filter((entry) => entry.placement === placement),
    sessionId,
    connectionGeneration: snapshot.connectionGeneration,
    extensionSessionGeneration: session.extensionSessionGeneration,
    open,
    error: failedSession === sessionId && (
      <span role="alert" className="text-xs text-destructive">
        当前会话无法打开此扩展
      </span>
    ),
  }
}

const actionIcons = {
  "book-open": BookOpen,
  "file-text": FileText,
  list: List,
  "panel-right": PanelRight,
  "panels-top-left": PanelsTopLeft,
  search: Search,
}

export function SessionActionButton({
  entry,
  onOpen,
}: {
  entry: DesktopExtensionEntry
  onOpen(entry: DesktopExtensionEntry): void
}) {
  const Icon = actionIcons[entry.icon as keyof typeof actionIcons] ?? Puzzle
  return (
    <Button
      type="button"
      shape="circle"
      title={entry.title}
      aria-label={entry.title}
      size="icon-sm"
      variant="ghost"
      onClick={() => onOpen(entry)}
    >
      <Icon />
    </Button>
  )
}
