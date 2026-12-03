import { createFileRoute } from "@tanstack/react-router"

import { MainLayout } from "@renderer/components/desktop/layout/main-layout"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"

export const Route = createFileRoute("/_main")({
  beforeLoad: () => useDesktopSessionStore.getState().initialize(),
  component: MainLayout,
})
