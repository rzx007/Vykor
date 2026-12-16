import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { DESKTOP_DOCUMENT_HEADER } from "@vykor/protocol"
import type { DesktopDaemonStatus, DesktopSessionConnectResult } from "@shared/session-types"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "./store"
import { sidebarQuery } from "./sidebar-query"
import { emptySessionView, refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "./store-test-fixtures"
import { clearPersistedActiveSessionId, writePersistedActiveSessionId } from "./persistence"

afterEach(() => { resetDesktopSessionStore(); vi.unstubAllGlobals() })
function attach(readDaemonStatus?: () => Promise<DesktopDaemonStatus>) {
  const callbacks: {
    status?: (status: DesktopDaemonStatus) => void
    data?: () => void
    connectionClosed?: (id: string) => void
  } = {}
  const detach = vi.fn()
  const fixture = sidebarFixture(() => ({
    ...refreshedBootstrap,
    sessions: [emptySessionView("saved").session],
  }), id => emptySessionView(id, 2))
  const sessions = { ...fixture, connect: vi.fn<() => Promise<DesktopSessionConnectResult>>(fixture.connect) }
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: {
    ...sessions,
    ...(readDaemonStatus && { daemonStatus: readDaemonStatus }),
    onDaemonStatusChanged: (cb: (status: DesktopDaemonStatus) => void) => { callbacks.status = cb; return detach },
    onDataDirectoryChanged: (cb: () => void) => { callbacks.data = cb; return detach },
    onConnectionClosed: (cb: (id: string) => void) => { callbacks.connectionClosed = cb; return detach },
    bootstrap: vi.fn(async () => refreshedBootstrap),
  } } })
  return { callbacks, detach, sessions, close: attachDesktopSessionEvents() }
}
describe("backend settings lifecycle", () => {
  it("keeps a live ready status when the initial startup snapshot arrives late", async () => {
    const initial = Promise.withResolvers<DesktopDaemonStatus>()
    const { callbacks, close } = attach(() => initial.promise)
    try {
      await useDesktopSessionStore.getState().initialize()
      callbacks.status!({ phase: "ready", message: "", updatedAt: 2 })
      initial.resolve({ phase: "starting", message: "", updatedAt: 1 })
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
      expect(useDesktopSessionStore.getState().daemonStatus.phase).toBe("ready")
    } finally { close() }
  })

  it("backs off a transient initial registration failure and restores the previous selection", async () => {
    vi.useFakeTimers()
    const { sessions, close } = attach()
    try {
      writePersistedActiveSessionId("saved")
      sessions.connect.mockResolvedValueOnce({ retryableError: "fixture registration transport error" })
      await useDesktopSessionStore.getState().initialize()
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("error"))
      expect(useDesktopSessionStore.getState().daemonStatus?.phase).toBe("ready")
      expect(sessions.connect).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(sessions.connect).toHaveBeenCalledTimes(2)
      expect(useDesktopSessionStore.getState().loadStatus).toBe("ready")
      expect(useDesktopSessionStore.getState().activeSessionId).toBe("saved")
    } finally {
      close()
      clearPersistedActiveSessionId()
      vi.useRealTimers()
    }
  })

  it("does not retry a rejected registration", async () => {
    vi.useFakeTimers()
    const { sessions, close } = attach()
    try {
      sessions.connect.mockRejectedValueOnce(new Error("unsupported daemon protocol"))
      await useDesktopSessionStore.getState().initialize()
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("error"))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(sessions.connect).toHaveBeenCalledTimes(1)
    } finally {
      close()
      vi.useRealTimers()
    }
  })

  it("backs off a transient first read failure while the daemon stays ready", async () => {
    vi.useFakeTimers()
    const { sessions, close } = attach()
    const fetch = globalThis.fetch
    try {
      sessions.connect.mockResolvedValueOnce({ baseUrl: "http://127.0.0.1:4310", connectionId: "closed" })
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (new Headers(init.headers).get(DESKTOP_DOCUMENT_HEADER) === "closed")
          throw new TypeError("The closed window connection rejected its request")
        return fetch(url, init)
      })
      await useDesktopSessionStore.getState().initialize()
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("error"))
      await vi.advanceTimersByTimeAsync(1_500)
      expect(sessions.connect).toHaveBeenCalledTimes(2)
      expect(useDesktopSessionStore.getState().loadStatus).toBe("ready")
    } finally {
      close()
      vi.useRealTimers()
    }
  })

  it("resubscribes the selected conversation after replacing the closed connection", async () => {
    resetDesktopSessionStore()
    useDesktopSessionStore.setState({ activeSessionId: "old", sessionView: emptySessionView("old", 1) })
    const { callbacks, sessions, close, detach } = attach()
    try {
      await useDesktopSessionStore.getState().refreshBootstrap()
      const original = sidebarQuery.connection!
      sessions.connect.mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "replacement" })
      callbacks.connectionClosed!(original.readAccessId!)
      await vi.waitFor(() => expect(sidebarQuery.connection?.readAccessId).toBe("replacement"))
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2))
      expect(useDesktopSessionStore.getState().activeSessionId).toBe("old")
    } finally { close() }
    expect(detach).toHaveBeenCalledTimes(3)
  })
  it("reopens a closed host connection and ignores a delayed close for the old connection", async () => {
    const { callbacks, sessions, close } = attach()
    try {
      await useDesktopSessionStore.getState().refreshBootstrap()
      const original = sidebarQuery.connection!
      sessions.connect.mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "replacement" })
      callbacks.connectionClosed!(original.readAccessId!)
      expect(original.signal.aborted).toBe(true)
      await vi.waitFor(() => expect(sidebarQuery.connection?.readAccessId).toBe("replacement"))
      callbacks.connectionClosed!(original.readAccessId!)
      expect(sidebarQuery.connection?.readAccessId).toBe("replacement")
      expect(sessions.connect).toHaveBeenCalledTimes(2)
    } finally { close() }
  })
  it("re-registers the window after a successful diagnostics reconnect", async () => {
    const { callbacks, sessions, close } = attach()
    try {
      await useDesktopSessionStore.getState().refreshBootstrap()
      const original = sidebarQuery.connection!
      sessions.connect.mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "replacement" })
      callbacks.status!({ phase: "idle", message: "", updatedAt: 1 })
      expect(original.signal.aborted).toBe(false)
      callbacks.connectionClosed!(original.readAccessId!)
      expect(original.signal.aborted).toBe(true)
      callbacks.status!({ phase: "ready", message: "", updatedAt: 2, url: original.baseUrl })
      await vi.waitFor(() => expect(sidebarQuery.connection?.readAccessId).toBe("replacement"))
      expect(sessions.connect).toHaveBeenCalledTimes(2)
    } finally { close() }
  })
  it("reconnects again when the replacement closes while its session list is pending", async () => {
    const { callbacks, sessions, close } = attach()
    const pendingList = Promise.withResolvers<Response>()
    try {
      await useDesktopSessionStore.getState().refreshBootstrap()
      const original = sidebarQuery.connection!
      const fetch = globalThis.fetch
      const loadPendingList = vi.fn(() => pendingList.promise)
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        if (new URL(url).pathname === "/sessions" &&
            new Headers(init.headers).get(DESKTOP_DOCUMENT_HEADER) === "replacement") return loadPendingList()
        return fetch(url, init)
      })
      sessions.connect
        .mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "replacement" })
        .mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "recovered" })
      callbacks.status!({ phase: "ready", message: "", updatedAt: 1, url: original.baseUrl })
      callbacks.connectionClosed!(original.readAccessId!)
      await vi.waitFor(() => expect(loadPendingList).toHaveBeenCalledOnce())
      callbacks.connectionClosed!("replacement")
      pendingList.resolve(Response.json({ sessions: [] }))
      await vi.waitFor(() => expect(sidebarQuery.connection?.readAccessId).toBe("recovered"), { timeout: 3_000 })
      expect(sessions.connect).toHaveBeenCalledTimes(3)
    } finally {
      pendingList.resolve(Response.json({ sessions: [] }))
      close()
    }
  })
  it("clears old conversations and refreshes data after switching directories", async () => {
    resetDesktopSessionStore()
    useDesktopSessionStore.setState({ activeSessionId: "old", sessionView: emptySessionView("old", 1), sessionRuntimes: { old: {} as never } })
    const { callbacks, close } = attach()
    try {
      callbacks.data!()
      expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
      expect(useDesktopSessionStore.getState().sessionRuntimes).toEqual({})
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
      expect(useDesktopSessionStore.getState().sessionView).toBeNull()
    } finally { close() }
  })
})
