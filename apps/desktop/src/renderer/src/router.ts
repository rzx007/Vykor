import {
  createHashHistory,
  createMemoryHistory,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router"

import { shouldAttachDesktopSessionEvents } from "@renderer/components/desktop/shell/desktop-session-path"
import { routeTree } from "@renderer/routeTree.gen"
import { attachDesktopSessionEvents } from "@renderer/stores/desktop-session"

const history: RouterHistory =
  typeof window === "undefined"
    ? createMemoryHistory({ initialEntries: ["/"] })
    : createHashHistory()

export function createDesktopRouter(history: RouterHistory) {
  const router = createRouter({ routeTree, history })
  if (typeof window !== "undefined" && window.desktop && !window.desktop.dataRootMaintenance) {
    // Route initialization can open a daemon connection before React commits the first page.
    let detachSessions: (() => void) | undefined
    router.subscribe("onBeforeLoad", ({ toLocation }) => {
      if (shouldAttachDesktopSessionEvents(toLocation.pathname)) {
        detachSessions ??= attachDesktopSessionEvents()
      } else {
        detachSessions?.()
        detachSessions = undefined
      }
    })
  }
  return router
}

export const router = createDesktopRouter(history)

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}
