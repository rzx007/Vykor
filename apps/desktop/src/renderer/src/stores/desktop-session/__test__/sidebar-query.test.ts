import { expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { DESKTOP_DOCUMENT_HEADER } from "@vykor/protocol"
import { SidebarQuery } from "../sidebar-query"

const credential = { baseUrl: "http://127.0.0.1:4310", token: ("vks1_" + "a".repeat(64)) }
const capabilities = (features: Record<string, number> = { scopedSessionReads: 1 }, version = CURRENT_PROTOCOL_VERSION) =>
  Response.json({ serverVersion: "fixture", protocol: { version }, features })
const row = (id: string, updatedAt: number, status = "idle", metadata = {}) =>
  ({ id, cwd: "C:\\projects\\a", projectId: "a", status, updatedAt, metadata })

it("checks notification targets with ordinary session access without closing the connection on target denial", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, request) => {
    const url = new URL(String(input))
    if (url.pathname === "/capabilities") return capabilities()
    const headers = new Headers(request?.headers)
    expect(headers.get("authorization")).toBe(`Bearer ${credential.token}`)
    expect(headers.has(DESKTOP_DOCUMENT_HEADER)).toBe(false)
    expect(url.searchParams.get("partView")).toBe("summary")
    if (url.pathname === "/sessions/deleted/state") return Response.json({}, { status: 404 })
    if (url.pathname === "/sessions/hidden/state") return Response.json({}, { status: 403 })
    if (url.pathname !== "/sessions/a/state") throw new Error(`Unexpected request ${url.pathname}`)
    return Response.json({
      cursor: 1,
      session: { ...row("a", 1), title: "notification target", model: "test", createdAt: 1, storage: "sqlite" },
      inputs: [], messages: [], parts: [], runs: [], attempts: [], permissions: [], tasks: [],
    })
  })
  const reader = new SidebarQuery(fetch)
  const connection = reader.connect(credential)
  await expect(connection.readSession("deleted")).resolves.toBeNull()
  await expect(connection.readSession("hidden")).rejects.toMatchObject({ status: 403 })
  expect(reader.connection).toBe(connection)
  await expect(connection.readSession("a")).resolves.toEqual({ id: "a", storage: "sqlite" })
})

it("drops an old session file response and keeps file denial in the active preview", async () => {
  let finish!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { finish = resolve })
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const { pathname } = new URL(String(input))
    if (pathname === "/capabilities") return capabilities({ sessionFiles: 1 })
    if (pathname.includes("/old/")) return delayed
    return Response.json({ message: "Workspace path cannot be read" }, { status: 403 })
  })
  const reader = new SidebarQuery(fetch)
  const connection = reader.connect(credential)
  const old = new AbortController()
  const dropped = expect(connection.readFile("old", "same.txt", old.signal)).rejects.toMatchObject({ name: "AbortError" })
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  old.abort()
  await expect(connection.readFile("new", "same.txt", new AbortController().signal)).rejects.toThrow("Workspace path cannot be read")
  finish(Response.json({ path: "same.txt", content: "old file", encoding: "utf-8", truncated: false }))
  await dropped
  expect(reader.connection).toBe(connection)
})

it("drops a delayed snapshot when rapidly switching sessions and credentials", async () => {
  const delayed = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname === "/capabilities") return capabilities({ scopedSessionReads: 2 })
    const old = new Headers(init?.headers).get("authorization") === "Bearer " + credential.token
    if (pathname === "/session-sidebar/library") return Response.json({ id: old ? "old-library" : "new-library" })
    if (pathname === "/sessions/a/state") {
      started.resolve()
      await delayed.promise
    }
    return Response.json({
      cursor: old ? 100 : 1,
      session: { ...row(old ? "a" : "b", 1), title: old ? "old snapshot" : "new snapshot", model: "test", createdAt: 1 },
      inputs: [], messages: [], parts: [], runs: [], attempts: [], permissions: [], tasks: [],
    })
  })
  const reader = new SidebarQuery(fetch)
  const abortA = new AbortController()
  const observerA = reader.connect(credential).observe("a", abortA.signal)[Symbol.asyncIterator]()
  const firstA = observerA.next()
  await started.promise
  abortA.abort()
  const abortB = new AbortController()
  const observerB = reader.connect({ ...credential, token: "vks1_" + "b".repeat(64) })
    .observe("b", abortB.signal)[Symbol.asyncIterator]()
  expect((await observerB.next()).value).toMatchObject({
    libraryID: "new-library", cursor: 1, session: { id: "b", title: "new snapshot" },
  })
  delayed.resolve()
  expect(await firstA).toEqual({ done: true, value: undefined })
  abortB.abort()
  expect(await observerB.next()).toEqual({ done: true, value: undefined })
  expect(fetch.mock.calls.filter(([input]) => String(input).endsWith("/capabilities"))).toHaveLength(2)
})

it("delivers one text batch before publishing the next durable update", async () => {
  const session = { ...row("a", 1), title: "Before", model: "test", createdAt: 1, storage: "sqlite" }
  const delta = (seq: number, text: string) => ({
    id: `e${seq}`, seq, schemaVersion: 1, sessionId: "a", createdAt: seq,
    type: "session.message.part.delta",
    payload: { sessionId: "a", messageId: "m", partId: "p", field: "text", delta: text },
  })
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case "/capabilities": return capabilities({ scopedSessionReads: 2 })
      case "/session-sidebar/library": return Response.json({ id: "library" })
      case "/sessions/a/state": return Response.json({
        cursor: 1, session, inputs: [], messages: [], parts: [], runs: [], attempts: [], permissions: [], tasks: [],
      })
      case "/events/stream": return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const events = [delta(2, "first "), delta(3, "second"), {
            id: "e4", seq: 4, schemaVersion: 1, sessionId: "a", createdAt: 4,
            type: "session.updated", payload: { session: { ...session, title: "After" } },
          }]
          const body = events.map(event =>
            `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
          ).join("")
          controller.enqueue(new TextEncoder().encode(body))
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true })
        },
      }), { headers: { "content-type": "text/event-stream" } })
      default: throw new Error("Unexpected request")
    }
  })
  const abort = new AbortController()
  const views = new SidebarQuery(fetch).connect(credential).observe("a", abort.signal)[Symbol.asyncIterator]()
  try {
    expect((await views.next()).value).toMatchObject({ cursor: 1, parts: [] })
    expect((await views.next()).value).toMatchObject({
      cursor: 3, event: { seq: 3 }, parts: [{ text: "first second" }],
    })
    expect((await views.next()).value).toMatchObject({
      cursor: 4, session: { title: "After" }, parts: [{ text: "first second" }],
    })
  } finally {
    abort.abort()
    await views.return?.()
  }
})

it.each([
  { baseUrl: "http://127.0.0.1:4312", token: ("vks1_" + "a".repeat(64)) },
  { baseUrl: "http://127.0.0.1:4310", token: ("vks1_" + "b".repeat(64)) },
])("discards list and search responses when a connection changes", async replacement => {
  let unblock!: () => void
  const delayed = new Promise<void>(resolve => { unblock = resolve })
  let requests = 0
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, options) => {
    const { origin, pathname } = new URL(String(input))
    if (pathname === "/capabilities") return capabilities()
    const old = origin === credential.baseUrl && new Headers(options?.headers).get("authorization") === ("Bearer vks1_" + "a".repeat(64))
    if (old && pathname !== "/session-sidebar/projects") {
      requests++
      await delayed // Deliberately ignores AbortSignal.
    }
    if (pathname === "/sessions") return Response.json({ sessions: [row(old ? "old" : "new", 1)] })
    if (pathname === "/sessions/search") return Response.json({ results: [{ session: row(old ? "old" : "new", 1), messageId: "m", snippet: "match" }] })
    return Response.json({ projects: [] })
  })
  const reader = new SidebarQuery(fetch)
  const prior = reader.connect(credential)
  const droppedList = expect(prior.list()).rejects.toMatchObject({ name: "AbortError" })
  const droppedSearch = expect(prior.search("match")).rejects.toMatchObject({ name: "AbortError" })
  await vi.waitFor(() => expect(requests).toBe(2))
  const next = reader.connect(replacement)
  expect((await next.list()).sessions.map(item => item.id)).toEqual(["new"])
  unblock()
  await Promise.all([droppedList, droppedSearch])
})

it.each([401, 403, 409, 426])("closes scoped Web reads on %i without falling back", async status => {
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    if (new URL(String(input)).pathname === "/capabilities") return capabilities()
    return Response.json({ error: "fixture denial" }, { status })
  })
  const reader = new SidebarQuery(fetch)
  await expect(reader.connect(credential).list()).rejects.toThrow("fixture denial")
  expect(reader.connection).toBeUndefined()
  expect(reader.reason).toBe("fixture denial")
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname).sort())
    .toEqual(["/capabilities", "/session-sidebar/projects", "/sessions"])
})

it.each([403, 409])("keeps the Desktop connection usable after a request returns %i", async status => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const headers = new Headers(init?.headers)
    expect(headers.get(DESKTOP_DOCUMENT_HEADER)).toBe("main-document")
    expect(headers.has("authorization")).toBe(false)
    switch (new URL(String(input)).pathname) {
      case "/capabilities": return capabilities()
      case "/sessions/search": return Response.json({ error: "fixture denial" }, { status })
      case "/session-sidebar/library": return Response.json({ id: "original-library" })
      default: throw new Error("Unexpected request")
    }
  })
  const reader = new SidebarQuery(fetch)
  const connection = reader.connect({ baseUrl: credential.baseUrl, connectionId: "main-document" })
  await expect(connection.search("original query")).rejects.toMatchObject({ status })
  expect(reader.connection).toBe(connection)
  expect(connection.signal.aborted).toBe(false)
  await expect(connection.library()).resolves.toBe("original-library")
})

it.each([capabilities({}), capabilities(undefined, CURRENT_PROTOCOL_VERSION + 1)])(
  "stops at the handshake when the daemon cannot enforce ordinary credentials",
  async unsupported => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => unsupported)
    const reader = new SidebarQuery(fetch)
    await expect(reader.connect(credential).list()).rejects.toThrow()
    expect(reader.connection).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0]?.[0]).toBe(credential.baseUrl + "/capabilities")
  },
)

it("uses one list and keeps the existing activity, archive and project grouping order", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    switch (new URL(String(input)).pathname) {
      case "/capabilities": return capabilities()
      case "/sessions": return Response.json({ sessions: [
        row("recent", 6), row("pinned", 1, "idle", { desktop: { pinnedAt: 2 } }),
        row("old-archive", 2, "archived"), row("new-archive", 4, "archived"),
        { ...row("channel", 5, "idle", { source: "channel" }), cwd: "C:\\channel" },
      ] })
      default: return Response.json({ projects: [
        { id: "a", path: "C:\\projects\\a" },
        { id: "legacy", path: "C:\\Documents\\Vykor\\2026-11-30\\x1" },
        { id: "channel", path: "C:\\channel" },
      ] })
    }
  })
  const result = await new SidebarQuery(fetch).connect(credential).list({
    documentsDir: "C:\\Documents", outsideProjectWorkspaceRoot: "C:\\local", managedWorkspaceRoots: [],
  })
  expect(result.sessions.map(item => item.id)).toEqual(["pinned", "recent", "channel"])
  expect(result.archivedSessions.map(item => item.id)).toEqual(["new-archive", "old-archive"])
  expect(result.projects.map(item => item.id)).toEqual(["a"])
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname).sort())
    .toEqual(["/capabilities", "/session-sidebar/projects", "/sessions"])
})
