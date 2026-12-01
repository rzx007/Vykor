import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useDesktopSessionStore } from "./store"
import { refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "./store-test-fixtures"

function mountSplash(): void {
  document.body.innerHTML = `
    <div id="root"></div>
    <div id="startup-loading">splash</div>
  `
}

function stubDesktopSessions(sessions: {
  bootstrap?: () => Promise<unknown>
  daemonStatus?: () => Promise<unknown>
  readAccess?: () => Promise<unknown>
}): void {
  Object.defineProperty(window, "desktop", {
    configurable: true,
    writable: true,
    value: {
      businessData: businessDataFixture,
      sessions: {
        ...sidebarFixture(),
        ...(sessions.readAccess ? { readAccess: sessions.readAccess } : {}),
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

  it("returns the local shell before a daemon credential becomes available", async () => {
    let finish!: (value: { baseUrl: string; token: string; expiresAt: number }) => void
    stubDesktopSessions({ readAccess: () => new Promise(resolve => { finish = resolve }) })
    const store = useDesktopSessionStore.getState()
    await store.initialize()
    expect(useDesktopSessionStore.getState().outsideProjectWorkspaceRoot).toBe(refreshedBootstrap.outsideProjectWorkspaceRoot)
    expect(useDesktopSessionStore.getState().loadStatus).toBe("loading")
    finish({ baseUrl: "http://127.0.0.1:4310", token: ("vks1_" + "a".repeat(64)), expiresAt: Date.now() + 60_000 })
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
    expect(document.getElementById("startup-loading")?.dataset.startupReady).toBeUndefined()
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
      readAccess: vi.fn(async () => {
        throw new Error("bootstrap unavailable")
      }),
    })
    useDesktopSessionStore.setState({ loadStatus: "idle" })

    await useDesktopSessionStore.getState().initialize()

    await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("error"))
    expect(document.getElementById("startup-loading")?.dataset.startupReady).toBeUndefined()
  })
})
