import { expect, it, vi } from "vitest"
import { sidebarQuery } from "../sidebar-query"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"
import { readPersistedActiveSessionId } from "../persistence"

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
  const credential = await sessions.connect()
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
    sidebarQuery.connect({ ...credential, connectionId: "replacement-connection" })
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

it.each([true, false])("clears the original selection after a same-address library replacement (session ID reused: %s)", async reused => {
  resetDesktopSessionStore()
  const view = emptySessionView("s1", 5)
  const replacement = emptySessionView(reused ? "s1" : "only-in-replacement", 1)
  let libraryID = "original-library"
  const sessions = {
    ...sidebarFixture(
      () => ({ ...refreshedBootstrap, sessions: [libraryID === "original-library" ? view.session : replacement.session] }),
      id => libraryID === "original-library" ? view : emptySessionView(id, 1),
    ),
    bindHostSession: vi.fn(async () => {}),
    unbindHostSession: vi.fn(async () => {}),
  }
  const fetch = globalThis.fetch
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === "/session-sidebar/library") return Promise.resolve(Response.json({ id: libraryID }))
    if (!reused && libraryID === "replacement-library" && path === "/sessions/s1/state")
      return Promise.resolve(Response.json({ error: "Session is outside the credential scope" }, { status: 403 }))
    return fetch(url, init)
  })
  vi.stubGlobal("window", { desktop: { ...window.desktop, sessions } })
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  try {
    await getState().refreshBootstrap()
    await getState().openSession("s1")
    expect(getState().sessionReadAccess?.sessionID).toBe("s1")
    expect(readPersistedActiveSessionId()).toBe("s1")
    sessions.bindHostSession.mockClear()
    const original = sidebarQuery.connection!
    libraryID = "replacement-library"
    sessions.connect.mockResolvedValueOnce({ baseUrl: original.baseUrl, connectionId: "replacement-connection" })
    await getState().refreshBootstrap()
    await vi.waitFor(() => expect(getState().activeSessionId).toBeNull())
    expect(sessions.unbindHostSession).toHaveBeenCalled()
    expect(sessions.bindHostSession).not.toHaveBeenCalled()
    expect(readPersistedActiveSessionId()).toBeNull()
    expect(getState().sessionView).toBeNull()
    expect(sidebarQuery.connection?.readAccessId).toBe("replacement-connection")
    expect(getState().sessions.map(session => session.id)).toEqual([replacement.session.id])
  } finally {
    detach()
    resetDesktopSessionStore()
    vi.unstubAllGlobals()
  }
})
