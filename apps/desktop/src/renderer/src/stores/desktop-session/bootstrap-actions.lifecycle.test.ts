import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "./store"
import { emptySessionView, refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "./store-test-fixtures"

afterEach(() => { resetDesktopSessionStore(); vi.unstubAllGlobals() })
function attach() {
  const callbacks: Record<string, () => void> = {}
  const detach = vi.fn()
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: {
    ...sidebarFixture(undefined, id => emptySessionView(id, 2)),
    onDaemonStatusChanged: () => detach,
    onDataDirectoryChanged: (cb: () => void) => { callbacks.data = cb; return detach },
    onDaemonRestarted: (cb: () => void) => { callbacks.restart = cb; return detach },
    bootstrap: vi.fn(async () => refreshedBootstrap),
    openTemporary: vi.fn(async (id: string) => emptySessionView(id, 1)),
  } } })
  return { callbacks, detach, close: attachDesktopSessionEvents() }
}
describe("backend settings lifecycle", () => {
  it("resubscribes the selected conversation after a successful restart", async () => {
    resetDesktopSessionStore()
    useDesktopSessionStore.setState({ activeSessionId: "old", sessionView: emptySessionView("old", 1) })
    const { callbacks, close, detach } = attach()
    callbacks.restart!()
    try {
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2))
      expect(useDesktopSessionStore.getState().activeSessionId).toBe("old")
    } finally { close() }
    expect(detach).toHaveBeenCalledTimes(3)
  })
  it("clears old conversations and refreshes data after switching directories", async () => {
    resetDesktopSessionStore()
    useDesktopSessionStore.setState({ activeSessionId: "old", sessionView: emptySessionView("old", 1), sessionRuntimes: { old: {} as never } })
    const { callbacks, close } = attach()
    vi.mocked(window.desktop.sessions.openTemporary).mockClear()
    try {
      callbacks.data!()
      expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
      expect(useDesktopSessionStore.getState().sessionRuntimes).toEqual({})
      await vi.waitFor(() => expect(useDesktopSessionStore.getState().loadStatus).toBe("ready"))
      expect(window.desktop.sessions.openTemporary).not.toHaveBeenCalled()
      expect(useDesktopSessionStore.getState().sessionView).toBeNull()
    } finally { close() }
  })
})
