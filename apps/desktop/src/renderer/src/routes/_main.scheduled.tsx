import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { useCallback } from "react"

import { useMainLayout } from "@renderer/components/desktop/layout/main-layout"
import { ScheduledPage } from "@renderer/components/desktop/scheduled-page"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"

export const Route = createFileRoute("/_main/scheduled")({
  beforeLoad: () => useDesktopSessionStore.getState().initialize(),
  component: ScheduledRoute,
})

function ScheduledRoute(): React.JSX.Element {
  const { startNewConversation } = useMainLayout()
  const navigate = useNavigate()
  const openConversation = useCallback(
    async (sessionId: string): Promise<void> => {
      await useDesktopSessionStore.getState().openSession(sessionId)
      if (useDesktopSessionStore.getState().sessionView?.session.id !== sessionId) {
        throw new Error("会话已删除或不可用")
      }
      await navigate({ to: "/conversation/$sessionId", params: { sessionId } })
    },
    [navigate]
  )

  return (
    <ScheduledPage
      onStartConversation={startNewConversation}
      onOpenConversation={openConversation}
    />
  )
}
