import { expect, it, vi } from "vitest"
import { sidebarQuery } from "../sidebar-query"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"

it("requires a fresh snapshot before restoring access after a stale manual refresh", async () => {
  resetDesktopSessionStore()
  let cursor = 5
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id, cursor)),
    bindHostSession: vi.fn(async () => {}),
    unbindHostSession: vi.fn(async () => {}),
  }
  const original = globalThis.fetch
  const event = { id: "e6", seq: 6, schemaVersion: 1, type: "session.updated", sessionId: "s1",
    createdAt: 6, payload: { session: { ...emptySessionView("s1").session, title: "After stale snapshot" } } }
  const staleStream = vi.fn(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) },
  })))
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = new URL(url)
    return path.pathname === "/events/stream" && path.searchParams.get("cursor") === "1"
      ? staleStream() : original(url, init)
  })
  vi.stubGlobal("window", { desktop: { ...window.desktop, sessions } })
  const credential = await sessions.readAccess()
  sidebarQuery.connect(credential)
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  try {
    await getState().openSession("s1")
    const originalAccess = getState().sessionReadAccess!
    cursor = 1
    await expect(getState().resyncActiveSessionSnapshot({ throwOnError: true })).rejects.toThrow(/快照/)
    // Let an already queued SSE event reach the subscriber before checking the retained view.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getState().sessionView).toMatchObject({ cursor: 5, syncStatus: "reconnecting" })
    expect(getState().sessionReadAccess).toBeUndefined()
    expect(getState().sessionReadError).toMatch(/快照/)
    expect(originalAccess.signal.aborted).toBe(true)
    expect(staleStream).not.toHaveBeenCalled()
    expect(sessions.unbindHostSession).toHaveBeenCalledOnce()

    await getState().openSession("s1")
    expect(getState().sessionReadError).toMatch(/快照/)
    expect(getState().sessionReadAccess).toBeUndefined()
    expect(staleStream).not.toHaveBeenCalled()

    cursor = 7
    await getState().openSession("s1")
    expect(getState().sessionView).toMatchObject({ cursor: 7, syncStatus: "connected" })
    expect(getState().sessionReadAccess?.signal.aborted).toBe(false)
    expect(getState().sessionReadError).toBeUndefined()

    cursor = 1
    await getState().openSession("s2")
    expect(getState().sessionReadAccess?.sessionID).toBe("s2")
    await getState().openSession("s1")
    expect(getState().sessionReadError).toMatch(/快照/)
    expect(getState().sessionReadAccess).toBeUndefined()

    cursor = 2
    sidebarQuery.connect({ ...credential, token: "vks1_" + "b".repeat(64) })
    await vi.waitFor(() => expect(getState().sessionView).toMatchObject({ cursor: 2, syncStatus: "connected" }))
    cursor = 0
    await getState().openSession("s2")
    expect(getState().sessionView).toMatchObject({ cursor: 0, session: { id: "s2" }, syncStatus: "connected" })
  } finally {
    detach()
    resetDesktopSessionStore()
    vi.unstubAllGlobals()
  }
})
