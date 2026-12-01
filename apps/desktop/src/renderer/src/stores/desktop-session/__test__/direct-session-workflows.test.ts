import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { sidebarQuery } from "../sidebar-query"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"

afterEach(() => {
  resetDesktopSessionStore()
  vi.unstubAllGlobals()
})

it("opens through the SDK before the route mounts the Desktop event bridge", async () => {
  resetDesktopSessionStore()
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id, 2)),
    bindHostSession: vi.fn(async () => {}),
  }
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  sidebarQuery.connect(await sessions.readAccess())
  let detach: (() => void) | undefined
  try {
    await useDesktopSessionStore.getState().openSession("restored")
    expect(useDesktopSessionStore.getState().sessionView).toMatchObject({ session: { id: "restored" }, cursor: 2 })
    detach = attachDesktopSessionEvents()
    expect(sessions.bindHostSession).toHaveBeenCalledExactlyOnceWith("restored")
  } finally {
    (detach ?? attachDesktopSessionEvents())()
  }
})

it("opens a user fork through the SDK after the existing fork action completes", async () => {
  resetDesktopSessionStore()
  const snapshot = emptySessionView("fork")
  snapshot.session = { ...snapshot.session, parentId: "source", metadata: { fork: { sourceSessionId: "source" } } }
  snapshot.messages = [{
    id: "sdk-message", sessionId: "fork", seq: 1, role: "assistant", createdAt: 1, updatedAt: 1, metadata: {},
  }]
  const sessions = {
    ...sidebarFixture(undefined, () => snapshot),
    fork: vi.fn(async () => snapshot.session),
  }
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  try {
    await useDesktopSessionStore.getState().forkSession("source")
    expect(sessions.fork).toHaveBeenCalledWith({ sessionId: "source" })
    expect(useDesktopSessionStore.getState().sessionView?.messages).toMatchObject([{ id: "sdk-message" }])
    expect(useDesktopSessionStore.getState().activeSessionId).toBe("fork")
  } finally {
    detach()
  }
})

it.each(["pending", "failed"])("loads, refreshes and observes ordinary chat with a %s Main binding", async hostState => {
  resetDesktopSessionStore()
  const sessionId = "s1"
  let snapshotCursor = 1
  const hostBinding = Promise.withResolvers<void>()
  const bindHostSession = vi.fn(() => hostState === "pending" ? hostBinding.promise : Promise.reject(new Error("Host snapshot unavailable")))
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id, snapshotCursor)),
    bindHostSession,
  }
  const fetchSidebar = globalThis.fetch
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder()
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    if (new URL(input).pathname !== "/events/stream") return fetchSidebar(input, options)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller
        controller.enqueue(encoder.encode(": connected\n\n"))
      },
    }))
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  const send = (seq: number, type: string, payload: unknown) => {
    const event = { id: `e${seq}`, schemaVersion: 1, seq, type, payload, sessionId, createdAt: seq }
    stream.enqueue(encoder.encode(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`))
  }

  try {
    const timeout = AbortSignal.timeout(2_000)
    const timedOut = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)))
    await Promise.race([
      getState().openSession(sessionId),
      timedOut,
    ])
    expect(bindHostSession).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(getState().sessionView?.workflowRevision).toBe(1)

    send(2, "session.message.part.delta", { sessionId, messageId: "m1", partId: "p1", field: "text", delta: "hello" })
    send(3, "permission.asked", {
      request: { id: "permission-1", sessionId, toolName: "Bash", payload: {}, status: "pending", createdAt: 3, updatedAt: 3 },
    })
    await vi.waitFor(() => expect(getState().sessionView).toMatchObject({
      cursor: 3,
      workflowRevision: 1,
      parts: [{ id: "p1", text: "hello" }],
      permissions: [{ id: "permission-1", status: "pending" }],
    }))

    send(4, "workflow.workflow_started", { event: { runId: "new-workflow" } })
    await vi.waitFor(() => expect(getState().sessionView?.workflowRevision).toBe(4))

    snapshotCursor = 8
    const originalAccess = getState().sessionReadAccess
    stream.close()
    await vi.waitFor(() => expect(originalAccess?.signal.aborted).toBe(true))
    await vi.waitFor(() => expect(getState().sessionView?.workflowRevision).toBe(8), { timeout: 3_000 })
    expect(getState().sessionReadAccess?.signal.aborted).toBe(false)
    expect(bindHostSession).toHaveBeenCalledOnce()
    snapshotCursor = 9
    await Promise.race([
      getState().resyncActiveSessionSnapshot({ throwOnError: true }),
      timedOut,
    ])
    expect(getState().sessionView?.cursor).toBe(9)
    expect(bindHostSession).toHaveBeenCalledTimes(2)
  } finally {
    hostBinding.resolve()
    detach()
  }
})

it("replaces the SDK view on A–B–A, same-ID reopen and credential renewal", async () => {
  resetDesktopSessionStore()
  const reads: AbortSignal[] = []
  const first = Promise.withResolvers<Response>()
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id)),
    bindHostSession: vi.fn(async () => {}),
    unbindHostSession: vi.fn(async () => {}),
  }
  const original = globalThis.fetch
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const id = /^\/sessions\/(.+)\/state$/.exec(new URL(url).pathname)?.[1]
    if (!id) return original(url, init)
    reads.push(init.signal!)
    if (reads.length === 1) return first.promise
    const token = new Headers(init.headers).get("authorization")
    const view = emptySessionView(id, reads.length)
    view.session.title = token?.endsWith("b") ? "Renewed credential" : `View ${reads.length}`
    return Response.json({ ...view, attempts: [] })
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  const credential = await sessions.readAccess()
  sidebarQuery.connect(credential)
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  try {
    const opening = getState().openSession("A")
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    await getState().openSession("B")
    await getState().openSession("A")
    expect(reads[0]?.aborted).toBe(true)
    first.resolve(Response.json({ ...emptySessionView("A", 100), attempts: [] }))
    await opening
    expect(getState().sessionView?.cursor).toBe(3)

    const prior = getState().sessionReadAccess!
    await getState().openSession("A")
    expect(prior.signal.aborted).toBe(true)
    expect(getState().sessionView?.cursor).toBe(4)

    const replaced = getState().sessionReadAccess!
    const newConnection = sidebarQuery.connect({ ...credential, token: "vks1_" + "b".repeat(64) })
    await vi.waitFor(() => expect(getState().sessionView?.session.title).toBe("Renewed credential"))
    expect(replaced.signal.aborted).toBe(true)
    expect(getState().sessionReadAccess?.connection).toBe(newConnection)
    expect(sessions.bindHostSession.mock.calls).toEqual([["A"], ["B"], ["A"], ["A"], ["A"]])
    expect(sessions.unbindHostSession).toHaveBeenCalledOnce()
  } finally {
    first.resolve(Response.json({ ...emptySessionView("A", 100), attempts: [] }))
    detach()
  }
})

it.each(["settings", "save"])("preserves the Computer request for explicit retry after A–B–A during %s", async stage => {
  resetDesktopSessionStore()
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id)),
    sendPrompt: vi.fn(async () => {}),
    checkPromptAccepted: vi.fn(async () => false),
  }
  const businessData = {
    ...businessDataFixture,
    async write(...args: Parameters<typeof businessDataFixture.write>) {
      if (stage === "save" && args[0].kind === "composer" && JSON.stringify(args[1]).includes("Computer test")) {
        entered.resolve()
        await resume.promise
      }
      return businessDataFixture.write(...args)
    },
  }
  const computer = { async getSettings() {
    if (stage === "settings") {
      entered.resolve()
      await resume.promise
    }
    return { enabled: true }
  } }
  vi.stubGlobal("window", { desktop: { sessions, computer, businessData } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  try {
    await getState().openSession("A")
    const send = getState().sendMessage("Computer test")
    await entered.promise
    await getState().openSession("B")
    await getState().openSession("A")
    resume.resolve()
    await expect(send).rejects.toThrow(/电脑操作/)
    expect(sessions.sendPrompt).not.toHaveBeenCalled()
    const [pending] = Object.values(getState().sessionRuntimes.A!.pendingPromptSubmissions)
    expect(pending).toMatchObject({ requireComputer: true, phase: "failed", content: "Computer test" })
    await getState().retryPromptSubmission(pending!.id, "A")
    expect(sessions.checkPromptAccepted).toHaveBeenCalledExactlyOnceWith({ sessionId: "A", inputId: pending!.id })
    expect(sessions.sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: pending!.id, requireComputer: true }))
  } finally {
    resume.resolve()
    detach()
  }
})

it("requires a new user attempt for the first Computer prompt when creation lost its page", async () => {
  resetDesktopSessionStore()
  const created = Promise.withResolvers<ReturnType<typeof emptySessionView>["session"]>()
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id)),
    create: vi.fn(() => created.promise),
    sendPrompt: vi.fn(async () => {}),
    checkPromptAccepted: vi.fn(async () => false),
  }
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions, computer: {
    getSettings: async () => ({ enabled: true }),
  } } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  const { getState, setState } = useDesktopSessionStore
  try {
    setState({ selectedModel: "test-model", workspaceMode: "outside_project" })
    const start = getState().startSession("First Computer request")
    await vi.waitFor(() => expect(sessions.create).toHaveBeenCalledOnce())
    // The created row can already be visible from the sidebar before its creation reply arrives.
    await getState().openSession("created")
    created.resolve(emptySessionView("created").session)
    await expect(start).rejects.toThrow(/电脑操作/)
    expect(sessions.sendPrompt).not.toHaveBeenCalled()
    const [pending] = Object.values(getState().sessionRuntimes.created!.pendingPromptSubmissions)
    expect(pending).toMatchObject({ requireComputer: true, phase: "failed" })
    await getState().retryPromptSubmission(pending!.id, "created")
    expect(sessions.sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: pending!.id, requireComputer: true }))
  } finally {
    created.resolve(emptySessionView("created").session)
    detach()
  }
})

it("keeps ordinary read and prompt refusals on the scoped connection", async () => {
  resetDesktopSessionStore()
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id)),
    bindHostSession: async () => {},
    unbindHostSession: vi.fn(async () => {}),
    openTemporary: vi.fn(async () => emptySessionView("outside")),
    sendPrompt: vi.fn(async () => {}),
  }
  const original = globalThis.fetch
  const credential = await sessions.readAccess()
  let writes = 0
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === "/capabilities") return Response.json({
      serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 2, ordinarySessionPrompt: 1 },
    })
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${credential.token}`)
    if (path === "/sessions/outside/state") return Response.json({ error: "read denied" }, { status: 403 })
    if (path === "/sessions/missing/state") return Response.json({ error: "missing session" }, { status: 404 })
    if (path === "/session-sidebar/write-access") return Response.json({
      libraryID: "fixture-library", operations: ["prompt", "prompt.reconcile"],
    })
    if (path === "/sessions/allowed/prompts") {
      writes++
      return Response.json({ error: "send denied" }, { status: 403 })
    }
    return original(url, init)
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  sidebarQuery.connect(credential)
  const detach = attachDesktopSessionEvents()
  const { getState } = useDesktopSessionStore
  try {
    await getState().openSession("outside")
    expect(getState().sessionView).toBeNull()
    expect(getState().sessionReadError).toBe("read denied")
    await getState().openSession("missing")
    expect(getState().sessionView).toBeNull()
    expect(getState().sessionReadError).toBe("missing session")
    await expect(getState().sendMessage("unknown session")).rejects.toThrow("missing session")
    expect(sessions.openTemporary).not.toHaveBeenCalled()
    expect(sessions.unbindHostSession).toHaveBeenCalledTimes(2)

    await getState().openSession("allowed")
    await expect(getState().sendMessage("refused prompt")).rejects.toMatchObject({
      message: "发送结果待核对。",
      cause: { message: "send denied", status: 403 },
    })
    expect(writes).toBe(1)
    expect(sessions.sendPrompt).not.toHaveBeenCalled()
  } finally {
    detach()
  }
})
