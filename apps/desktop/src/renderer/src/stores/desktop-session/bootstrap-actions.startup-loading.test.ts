import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useDesktopSessionStore } from "./store"
import { emptySessionView, refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "./store-test-fixtures"

function mountSplash(): void {
  document.body.innerHTML = `
    <div id="root"></div>
    <div id="startup-loading">splash</div>
  `
}

function stubDesktopSessions(sessions: {
  bootstrap?: () => Promise<unknown>
  daemonStatus?: () => Promise<unknown>
  connect?: () => Promise<unknown>
}): void {
  Object.defineProperty(window, "desktop", {
    configurable: true,
    writable: true,
    value: {
      businessData: businessDataFixture,
      sessions: {
        ...sidebarFixture(),
        ...(sessions.connect ? { connect: sessions.connect } : {}),
        daemonStatus:
          sessions.daemonStatus ??
          vi.fn(async () => ({
            phase: "ready",
            message: "ready",
            updatedAt: 1,
          })),
        bootstrap: sessions.bootstrap ?? vi.fn(async () => refreshedBootstrap),
        onDaemonStatusChanged: vi.fn(),
      },
    },
  })
}

describe("desktop session initialize splash", () => {
  beforeEach(() => {
    resetDesktopSessionStore()
    mountSplash()
  })

  afterEach(() => {
    document.body.innerHTML = ""
    vi.unstubAllGlobals()
  })

  it("returns the local shell before the daemon connection is ready", async () => {
    let finish!: (value: { baseUrl: string; connectionId: string }) => void
    stubDesktopSessions({ connect: () => new Promise(resolve => { finish = resolve }) })
    const store = useDesktopSessionStore.getState()
    await store.initialize()
    expect(useDesktopSessionStore.getState().outsideProjectWorkspaceRoot).toBe(refreshedBootstrap.outsideProjectWorkspaceRoot)
    expect(useDesktopSessionStore.getState().loadStatus).toBe("loading")
    finish({ baseUrl: "http://127.0.0.1:4310", connectionId: "fixture-connection" })
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
    expect(document.getElementById("startup-loading")?.dataset.startupReady).toBeUndefined()
  })

  it("keeps startup runtime defaults when a replayed new session refreshes the side panel", async () => {
    const pending = Promise.withResolvers<Response>()
    stubDesktopSessions({})
    const original = fetch
    vi.stubGlobal("fetch", vi.fn((url: string, options?: RequestInit) =>
      new URL(url).pathname === "/session-sidebar/models" ? pending.promise : original(url, options)))
    const store = useDesktopSessionStore.getState()
    await store.initialize()
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
    store.applyActivityUpdate({
      cursor: 1,
      delivery: "catchup",
      eventType: "session.created",
      sessions: [{
        session: emptySessionView("new-activity").session,
        executionState: "idle",
        attentionState: "read",
        activitySeq: 1,
        updatedAt: 1,
      }],
      scheduled: [],
    })
    await vi.waitFor(() => {
      const listRequests = vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname === "/sessions")
      expect(listRequests).toHaveLength(2)
    })
    pending.resolve(Response.json({
      model: refreshedBootstrap.defaultModel, provider: refreshedBootstrap.defaultProvider,
      models: refreshedBootstrap.models.map(({ provider, providerName, ...model }) => ({ ...model, provider: providerName, providerLabel: provider })),
    }))
    await vi.waitFor(() => {
      const state = useDesktopSessionStore.getState()
      expect(state.defaultModel).toBe(refreshedBootstrap.defaultModel)
      expect(state.selectedProvider).toBe(refreshedBootstrap.defaultProvider)
      expect(state.models).toEqual(refreshedBootstrap.models)
    })
  })

  it("uses the granted project for composer defaults when the grant disallows outside workspaces", async () => {
    stubDesktopSessions({})
    const original = fetch
    const projects = [{ id: "registered", path: "D:/repo", name: "Repo", lastOpenedAt: 1 }]
    const requests: string[] = []
    vi.stubGlobal("fetch", vi.fn((url: string, options?: RequestInit) => {
      const path = new URL(url)
      if (path.pathname === "/session-sidebar/projects") return Promise.resolve(Response.json({ projects }))
      if (path.pathname === "/session-sidebar/write-access")
        return Promise.resolve(Response.json({ libraryID: "fixture-library", operations: [], outsideProject: false }))
      if (path.pathname === "/session-sidebar/models") requests.push(path.search)
      return original(url, options)
    }))
    await useDesktopSessionStore.getState().initialize()
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().defaultModel).toBe(refreshedBootstrap.defaultModel))
    expect(requests).toEqual(["?projectId=registered"])
  })

  it("loads write access beside the directory and publishes models before attachment metadata", async () => {
    stubDesktopSessions({})
    const directory = Promise.withResolvers<Response>()
    const models = Promise.withResolvers<Response>()
    const capabilities = Promise.withResolvers<{ features: Record<string, number>; protocol: { version: number }; serverVersion: string }>()
    const writeAccessRequested = vi.fn()
    const original = fetch
    vi.stubGlobal("fetch", vi.fn((url: string, options?: RequestInit) => {
      const { pathname } = new URL(url)
      if (pathname === "/session-sidebar/projects") return directory.promise
      if (pathname === "/session-sidebar/write-access") writeAccessRequested()
      if (pathname === "/session-sidebar/models") return models.promise
      return original(url, options)
    }))
    const { sidebarQuery } = await import("./sidebar-query")
    const connect = sidebarQuery.connect.bind(sidebarQuery)
    const readAttachments = vi.fn(() => capabilities.promise)
    const connectSpy = vi.spyOn(sidebarQuery, "connect").mockImplementation(descriptor => {
      const connection = connect(descriptor)
      connection.capabilities = readAttachments
      return connection
    })
    try {
      await useDesktopSessionStore.getState().initialize()
      await vi.waitFor(() => expect(writeAccessRequested).toHaveBeenCalledOnce())
      expect(readAttachments).toHaveBeenCalledOnce()
      directory.resolve(Response.json({ projects: [] }))
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
      expect(useDesktopSessionStore.getState().modelCatalogStatus).toBe("loading")
      models.resolve(Response.json({
        model: "live-model",
        provider: "codex",
        models: [{ id: "live-model", label: "Live", provider: "codex" }],
      }))
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().selectedModel).toBe("live-model"))
      expect(useDesktopSessionStore.getState().modelCatalogStatus).toBe("ready")
    } finally {
      directory.resolve(Response.json({ projects: [] }))
      models.resolve(Response.json({ models: [] }))
      capabilities.resolve({ features: {}, serverVersion: "test", protocol: { version: 1 } })
      connectSpy.mockRestore()
    }
  })

  it("leaves splash readiness to the rendered page when already initialized", async () => {
    stubDesktopSessions({})
    useDesktopSessionStore.setState({ loadStatus: "ready" })

    await useDesktopSessionStore.getState().initialize()

    expect(document.getElementById("startup-loading")?.dataset.startupReady).toBeUndefined()
  })

  it("does not mark the splash ready while another initialize is in flight", async () => {
    stubDesktopSessions({})
    useDesktopSessionStore.setState({ loadStatus: "loading" })

    await useDesktopSessionStore.getState().initialize()

    expect(document.getElementById("startup-loading")).not.toBeNull()
  })

  it("keeps the splash until the error page has rendered after initialize fails", async () => {
    stubDesktopSessions({
      connect: vi.fn(async () => {
        throw new Error("bootstrap unavailable")
      }),
    })
    useDesktopSessionStore.setState({ loadStatus: "idle" })

    await useDesktopSessionStore.getState().initialize()

    await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("error"))
    expect(document.getElementById("startup-loading")?.dataset.startupReady).toBeUndefined()
  })
})
