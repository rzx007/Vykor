// @vitest-environment jsdom
import { createMemoryHistory, createRouter, Outlet, RouterProvider } from "@tanstack/react-router"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AppearanceProvider } from "@renderer/components/appearance/appearance-provider"
import { VykorApiError } from "@rzx/client"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

const sessionEvents = vi.hoisted(() => ({
  detach: vi.fn(),
  attach: vi.fn(() => sessionEvents.detach),
  initialize: vi.fn<() => Promise<void>>(async () => undefined),
  refreshSidebar: vi.fn<() => Promise<void>>(async () => undefined),
  loadStatus: "ready",
  activeSessionId: "session-1",
  openingSession: false,
  open: vi.fn(async (sessionId: string) => { sessionEvents.activeSessionId = sessionId }),
}))

// Keep the production router and route tree; replace page bodies and the IPC/store boundary.
vi.mock("@renderer/components/desktop/layout/main-layout", () => ({
  MainLayout: () => <Outlet />,
  useMainLayout: () => ({ conversationWorkspace: <p>Conversation</p> }),
}))
vi.mock("@renderer/components/desktop/layout/settings-layout", () => ({
  SettingsLayout: () => <Outlet />,
}))
vi.mock("@renderer/components/desktop/settings-page", () => ({
  SettingsContent: () => <p>Settings</p>,
}))
vi.mock("@renderer/components/desktop/pet-page/pet-page", () => ({
  PetWindow: () => <p>Pet</p>,
}))
vi.mock("@renderer/components/desktop/plugin-page", () => ({
  PluginPage: () => null,
}))
vi.mock("@renderer/stores/desktop-session", () => ({
  attachDesktopSessionEvents: sessionEvents.attach,
  useDesktopSessionStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({
        appOperations: {},
        daemonStatus: { phase: "ready", message: "正在恢复会话", updatedAt: 1 },
      }),
    {
      getState: () => ({
        initialize: sessionEvents.initialize,
        refreshSidebar: sessionEvents.refreshSidebar,
        loadStatus: sessionEvents.loadStatus,
        activeSessionId: sessionEvents.activeSessionId,
        sessionView: sessionEvents.openingSession ? null : { session: { id: sessionEvents.activeSessionId } },
        sessionRuntimes: sessionEvents.openingSession ? {
          [sessionEvents.activeSessionId]: { operations: { opening: { kind: "open-session", phase: "pending" } } },
        } : {},
        openSession: sessionEvents.open,
      }),
    }
  ),
}))

import { routeTree } from "./routeTree.gen"
import { createDesktopRouter } from "./router"

function deferredSession() {
  let resolve!: (session: { id: string } | null) => void
  let reject!: (cause: Error) => void
  const promise = new Promise<{ id: string } | null>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

function notificationClicks(readSession: (id: string) => Promise<{ id: string } | null>) {
  const connection = {
    libraryID: "original-library",
    signal: new AbortController().signal,
    readSession,
  } as SidebarConnection
  const current = vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue(connection)
  let listener: ((id: string, libraryID: string) => void) | undefined
  const detach = vi.fn()
  const attach = vi.fn((next: (id: string, libraryID: string) => void) => {
    listener = next
    return detach
  })
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: { tray: { onNotificationClick: attach } },
  })
  return { click: (id: string) => listener!(id, "original-library"), attach, detach, connection, current }
}

async function flushNotification() {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

it("keeps the last notification selection when an earlier lookup resolves later", async () => {
  const first = deferredSession()
  const second = deferredSession()
  const clicks = notificationClicks((id) => (id === "session-a" ? first.promise : second.promise))
  const router = await mountRouter("/settings/general")

  await act(async () => {
    clicks.click("session-a")
    clicks.click("session-b")
  })
  await act(async () => {
    second.resolve({ id: "session-b" })
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/conversation/session-b")

  await act(async () => {
    first.resolve({ id: "session-a" })
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/conversation/session-b")
  expect(container.textContent).toBe("Conversation")
  expect(clicks.attach).toHaveBeenCalledOnce()
  expect(clicks.detach).not.toHaveBeenCalled()
})

it("does not start a second session open when the conversation route follows a pending open", async () => {
  sessionEvents.openingSession = true
  const router = await mountRouter("/conversation/session-1")
  expect(router.state.location.pathname).toBe("/conversation/session-1")
  expect(sessionEvents.open).not.toHaveBeenCalled()
})

it.each(["settings", "conversation"] as const)(
  "keeps a user's %s navigation while a notification lookup is pending",
  async (destination) => {
    const request = deferredSession()
    const clicks = notificationClicks(() => request.promise)
    const router = await mountRouter("/settings/general")
    await act(async () => {
      clicks.click("session-a")
    })
    await act(async () => {
      if (destination === "settings") {
        await router.navigate({ to: "/settings/$section", params: { section: "appearance" } })
      } else {
        await router.navigate({
          to: "/conversation/$sessionId",
          params: { sessionId: "session-b" },
        })
      }
    })
    const chosenPath =
      destination === "settings" ? "/settings/appearance" : "/conversation/session-b"
    expect(router.state.location.pathname).toBe(chosenPath)

    await act(async () => {
      request.resolve({ id: "session-a" })
      await flushNotification()
    })
    expect(router.state.location.pathname).toBe(chosenPath)
    expect(clicks.attach).toHaveBeenCalledOnce()
    expect(clicks.detach).not.toHaveBeenCalled()
  }
)

it.each(["resolved", "deleted", "rejected"] as const)(
  "ignores a notification lookup %s after its root has unmounted",
  async (outcome) => {
    const request = deferredSession()
    const clicks = notificationClicks(() => request.promise)
    const previousRouter = await mountRouter("/settings/general")
    await act(async () => {
      clicks.click("session-a")
    })
    act(() => root.unmount())
    root = createRoot(container)
    const currentRouter = await mountRouter("/settings/general")

    await act(async () => {
      if (outcome === "rejected") request.reject(new Error("Connection closed"))
      else request.resolve(outcome === "deleted" ? null : { id: "session-a" })
      await flushNotification()
    })
    expect(previousRouter.state.location.pathname).toBe("/settings/general")
    expect(currentRouter.state.location.pathname).toBe("/settings/general")
    expect(document.body.textContent).not.toContain("无法打开通知对应的会话")
    expect(document.body.textContent).not.toContain("通知对应的会话已删除")
  }
)

it("allows a notification retry after a current connection failure", async () => {
  let attempt = 0
  const clicks = notificationClicks(async (id) => {
    if (attempt++ === 0) throw new Error("Connection closed")
    return { id }
  })
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("session-a")
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.body.textContent).toContain("无法打开通知对应的会话")

  await act(async () => {
    clicks.click("session-a")
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/conversation/session-a")
})

it("opens the notification's chat from settings and releases the click listener", async () => {
  const clicks = notificationClicks(async (id) => ({ id }))
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("session-1")
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/conversation/session-1")
    })
  })
  act(() => root.unmount())
  expect(clicks.detach).toHaveBeenCalledOnce()
  root = createRoot(container)
})

it("keeps settings open when a notification's session has been deleted", async () => {
  const clicks = notificationClicks(async () => null)
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("deleted-session")
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.body.textContent).toContain("通知对应的会话已删除。")
})

it("reports a scoped denial without treating it as a transient connection failure", async () => {
  const clicks = notificationClicks(async () => {
    throw new VykorApiError("Session is outside the credential scope", 403, null)
  })
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("unavailable-session")
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.body.textContent).toContain("通知对应的会话已删除或当前授权不可用。")
  expect(document.body.textContent).not.toContain("请检查后台连接后重试")
})

it("ignores a pending notification lookup when its scoped connection changes", async () => {
  const request = deferredSession()
  const lookup = vi.fn(() => request.promise)
  const clicks = notificationClicks(lookup)
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("session-a")
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    clicks.current.mockReturnValue({ ...clicks.connection, libraryID: "other-library" })
    request.resolve({ id: "session-a" })
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(lookup).toHaveBeenCalledOnce()
})

it.each(["original-library", "other-library"])(
  "checks the notification library when the first SDK connection is %s",
  async (libraryID) => {
    const lookup = vi.fn(async (id: string) => ({ id }))
    const clicks = notificationClicks(lookup)
    clicks.current.mockReturnValue(undefined)
    sessionEvents.refreshSidebar.mockImplementation(async () => {
      clicks.current.mockReturnValue({ ...clicks.connection, libraryID })
    })
    const router = await mountRouter("/settings/general")
    await act(async () => {
      clicks.click("session-a")
      await flushNotification()
    })
    expect(sessionEvents.refreshSidebar).toHaveBeenCalledOnce()
    if (libraryID === "original-library") {
      expect(router.state.location.pathname).toBe("/conversation/session-a")
      expect(lookup).toHaveBeenCalledWith("session-a")
    } else {
      expect(router.state.location.pathname).toBe("/settings/general")
      expect(lookup).not.toHaveBeenCalled()
    }
  }
)

it("waits for the existing startup without starting a competing sidebar refresh", async () => {
  const lookup = vi.fn(async (id: string) => ({ id }))
  const clicks = notificationClicks(lookup)
  clicks.current.mockReturnValue(undefined)
  sessionEvents.loadStatus = "loading"
  const listeners = new Set<() => void>()
  vi.spyOn(sidebarQuery, "subscribe").mockImplementation((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  })
  const router = await mountRouter("/settings/general")
  await act(async () => {
    clicks.click("session-a")
    expect(lookup).not.toHaveBeenCalled()
    expect(sessionEvents.refreshSidebar).not.toHaveBeenCalled()
    clicks.current.mockReturnValue(clicks.connection)
    for (const listener of [...listeners]) listener()
    await flushNotification()
  })
  expect(router.state.location.pathname).toBe("/conversation/session-a")
  expect(lookup).toHaveBeenCalledOnce()
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
  sessionEvents.attach.mockClear()
  sessionEvents.detach.mockClear()
  sessionEvents.initialize.mockReset()
  sessionEvents.initialize.mockResolvedValue(undefined)
  sessionEvents.refreshSidebar.mockReset()
  sessionEvents.refreshSidebar.mockResolvedValue(undefined)
  sessionEvents.loadStatus = "ready"
  sessionEvents.activeSessionId = "session-1"
  sessionEvents.openingSession = false
  sessionEvents.open.mockClear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.getElementById("startup-loading")?.remove()
  delete (window as unknown as { desktop?: unknown }).desktop
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("marks startup ready only after the route page has committed", async () => {
  const overlay = document.createElement("div")
  overlay.id = "startup-loading"
  document.body.append(overlay)

  await mountRouter("/conversation/session-1")

  expect(container.textContent).toBe("Conversation")
  expect(overlay.dataset.startupReady).toBe("true")
})

it("keeps the splash while child route initialization is pending, then reveals the committed page", async () => {
  let finishInitialization!: () => void
  sessionEvents.initialize.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishInitialization = resolve
      })
  )
  const overlay = document.createElement("div")
  overlay.id = "startup-loading"
  document.body.append(overlay)
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/conversation/session-1"] }),
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  })

  await act(async () => root.render(<AppearanceProvider><RouterProvider router={router} /></AppearanceProvider>))
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  expect(container.textContent).toBe("")
  expect(overlay.dataset.startupReady).toBeUndefined()

  await act(async () => {
    sessionEvents.initialize.mockResolvedValue(undefined)
    finishInitialization()
    await router.load()
  })
  expect(container.textContent).toBe("Conversation")
  expect(overlay.dataset.startupReady).toBe("true")
})

async function mountRouter(path: string) {
  if (!window.desktop) Object.defineProperty(window, "desktop", { configurable: true, value: {} })
  const router = createDesktopRouter(createMemoryHistory({ initialEntries: [path] }))
  await router.load()
  await act(async () => root.render(<AppearanceProvider><RouterProvider router={router} /></AppearanceProvider>))
  return router
}

it("subscribes before the production router initializes an Electron session route", async () => {
  Object.defineProperty(window, "desktop", { configurable: true, value: {} })
  const router = createDesktopRouter(createMemoryHistory({ initialEntries: ["/conversation/session-1"] }))
  await router.load()
  expect(sessionEvents.attach).toHaveBeenCalledOnce()
  expect(sessionEvents.attach).toHaveBeenCalledBefore(sessionEvents.initialize)
})

it("keeps the root session subscription across conversation → settings → conversation", async () => {
  const router = await mountRouter("/conversation/session-1")
  expect(container.textContent).toBe("Conversation")
  expect(sessionEvents.attach).toHaveBeenCalledTimes(1)

  await act(async () => {
    await router.navigate({ to: "/settings/$section", params: { section: "general" } })
  })
  expect(container.textContent).toBe("Settings")
  expect(sessionEvents.attach).toHaveBeenCalledTimes(1)
  expect(sessionEvents.detach).not.toHaveBeenCalled()

  await act(async () => {
    await router.navigate({ to: "/conversation/$sessionId", params: { sessionId: "session-1" } })
  })
  expect(container.textContent).toBe("Conversation")
  // No new attach means no re-entry into attach's active-session recovery sync.
  expect(sessionEvents.attach).toHaveBeenCalledTimes(1)
  expect(sessionEvents.detach).not.toHaveBeenCalled()
})

it("toggles the document subscription only when entering or leaving /pet", async () => {
  const router = await mountRouter("/pet")
  expect(container.textContent).toBe("Pet")
  expect(sessionEvents.attach).not.toHaveBeenCalled()
  expect(sessionEvents.detach).not.toHaveBeenCalled()

  await act(async () => {
    await router.navigate({ to: "/settings/$section", params: { section: "general" } })
  })
  expect(sessionEvents.attach).toHaveBeenCalledOnce()
  expect(sessionEvents.attach).toHaveBeenCalledBefore(sessionEvents.initialize)

  await act(async () => { await router.navigate({ to: "/pet" }) })
  expect(sessionEvents.attach).toHaveBeenCalledOnce()
  expect(sessionEvents.detach).toHaveBeenCalledOnce()
})
