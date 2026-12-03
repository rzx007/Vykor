import { createContext, useContext, type ReactNode } from "react"

import type { AttachmentSource } from "@renderer/components/desktop/image-viewer/image-source"

export type MainLayoutContextValue = {
  conversationWorkspace: ReactNode
  headerNewConversation?: () => void
  startNewConversation: () => void
  openSideChat: (sourceId: string, text: string) => void
  openFile?: (path: string | AttachmentSource, line?: number) => void
}

export const MainLayoutContext = createContext<MainLayoutContextValue | null>(null)

export function useMainLayout(): MainLayoutContextValue {
  const context = useContext(MainLayoutContext)
  if (!context) throw new Error("useMainLayout must be used inside MainLayout")
  return context
}
