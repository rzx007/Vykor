import { createMemoryHistory, createRouter } from "@tanstack/react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { selectActiveSessionComposerError } from "@renderer/stores/desktop-session/selectors"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import {
  emptySessionView,
  resetDesktopSessionStore,
  sidebarFixture,
} from "@renderer/stores/desktop-session/store-test-fixtures"
import { routeTree } from "@renderer/routeTree.gen"

vi.mock("./__root", async () => {
  const { createRootRoute } = await import("@tanstack/react-router")
  return { Route: createRootRoute() }
})

vi.mock("@renderer/components/desktop/layout/main-layout", () => ({
  MainLayout: () => null,
  useMainLayout: () => ({ conversationWorkspace: null }),
}))
vi.mock("@renderer/components/desktop/layout/settings-layout", () => ({
  SettingsLayout: () => null,
}))
vi.mock("@renderer/components/desktop/settings-page/settings-content", () => ({
  SettingsContent: () => null,
}))
vi.mock("@renderer/components/desktop/pet-page/pet-page", () => ({ PetWindow: () => null }))
vi.mock("@renderer/components/desktop/plugin-page", () => ({ PluginPage: () => null }))

function navigationRouter(path: string) {
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
  })
}

describe("conversation navigation", () => {
  const readState = vi.fn<(id: string, signal: AbortSignal) => Promise<Response>>()
  beforeEach(async () => {
    resetDesktopSessionStore()
    readState.mockReset()
    const sessions = sidebarFixture(undefined, emptySessionView)
    vi.stubGlobal("window", { desktop: { sessions: { ...sessions, unbindHostSession: vi.fn(async () => {}) } } })
    const otherRequests = globalThis.fetch
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      const match = /^\/sessions\/([^/]+)\/state$/.exec(new URL(url).pathname)
      return match ? readState(decodeURIComponent(match[1]!), init.signal!) : otherRequests(url, init)
    })
    sidebarQuery.connect(await sessions.connect())
    useDesktopSessionStore.setState({ loadStatus: "ready" })
  })

  afterEach(() => {
    sidebarQuery.disconnect("test finished")
    vi.unstubAllGlobals()
  })

  it.each(["/", "/conversation/unavailable"])(
    "keeps a failed session open at %s without redirecting repeatedly",
    async (path) => {
      readState.mockImplementation(async () => Response.json({ error: "会话不可用" }, { status: 404 }))
      if (path === "/") {
        await useDesktopSessionStore.getState().openSession("unavailable")
        readState.mockClear()
      }
      const router = navigationRouter(path)

      await router.load()

      expect(router.state.matches.map((match) => match.error).filter(Boolean)).toEqual([])
      expect(router.state.matches.every((match) => match.status === "success")).toBe(true)
      expect(router.state.location.pathname).toBe("/conversation/unavailable")
      expect(readState).toHaveBeenCalledExactlyOnceWith("unavailable", expect.any(AbortSignal))
      expect(selectActiveSessionComposerError(useDesktopSessionStore.getState())).toBe("会话不可用")
    }
  )

  it("opens a healthy session and allows retry after a failed open", async () => {
    // A missing session needs an explicit retry. Transient daemon failures are retried by the SDK.
    readState.mockResolvedValueOnce(Response.json({ error: "会话不可用" }, { status: 404 }))
      .mockImplementation(async id => Response.json({ ...emptySessionView(id), attempts: [] }))
    const router = navigationRouter("/conversation/session-1")

    await router.load()
    expect(selectActiveSessionComposerError(useDesktopSessionStore.getState())).toBe("会话不可用")
    await router.invalidate()

    expect(router.state.location.pathname).toBe("/conversation/session-1")
    expect(useDesktopSessionStore.getState().sessionView?.session.id).toBe("session-1")
    expect(selectActiveSessionComposerError(useDesktopSessionStore.getState())).toBeNull()
    expect(readState.mock.calls.map(([id]) => id)).toEqual(["session-1", "session-1"])
  })

  it("returns to the start page when opening is superseded by a new conversation", async () => {
    const pending = Promise.withResolvers<Response>()
    readState.mockReturnValue(pending.promise)
    const router = navigationRouter("/conversation/session-1")
    const loading = router.load()
    await vi.waitFor(() => expect(readState).toHaveBeenCalledOnce())

    await useDesktopSessionStore.getState().startNewConversation()
    expect(readState.mock.calls[0]![1].aborted).toBe(true)
    pending.resolve(Response.json({ ...emptySessionView("session-1"), attempts: [] }))
    await loading

    expect(router.state.location.pathname).toBe("/")
    expect(router.state.matches.every((match) => match.status === "success")).toBe(true)
    expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
    expect(useDesktopSessionStore.getState().sessionView).toBeNull()
    expect(readState).toHaveBeenCalledTimes(1)
  })
})
