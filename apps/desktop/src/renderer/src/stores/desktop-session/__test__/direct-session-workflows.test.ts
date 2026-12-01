import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { sidebarQuery } from "../sidebar-query"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"
import { composerDocument } from "../composer-document"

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

it("reuses the durable fork ID after a lost receipt and opens the branch through the SDK", async () => {
  resetDesktopSessionStore()
  const libraryID = "fixture-library"
  const forkSnapshot = (sessionId: string) => {
    const view = emptySessionView(sessionId)
    view.session = { ...view.session, parentId: "source", metadata: { fork: { sourceSessionId: "source" } } }
    view.messages = [{
      id: "sdk-message", sessionId, seq: 1, role: "assistant", createdAt: 1, updatedAt: 1, metadata: {},
    }]
    return view
  }
  const sessions = {
    ...sidebarFixture(undefined, forkSnapshot),
    fork: vi.fn(),
  }
  const fetchSidebar = globalThis.fetch
  const fork = vi.fn((forkID: string) => Response.json({ session: forkSnapshot(forkID).session }))
    .mockReturnValueOnce(Response.json({ error: "response lost" }, { status: 503 }))
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    const path = new URL(input).pathname
    if (path === "/capabilities") {
      const response = await fetchSidebar(input, options)
      const capabilities = await response.json()
      return Response.json({ ...capabilities, features: { ...capabilities.features, ordinarySessionPrompt: 1, ordinarySessionOperations: 1 } })
    }
    if (path === "/session-sidebar/write-access") return Response.json({ libraryID, operations: ["session.fork"] })
    if (path === "/sessions/source/fork-persistent") {
      expect(options?.method).toBe("POST")
      const body = JSON.parse(String(options?.body))
      expect(body).toEqual({ libraryID, forkID: expect.stringMatching(/^fork-/) })
      return fork(body.forkID)
    }
    return fetchSidebar(input, options)
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  try {
    await expect(useDesktopSessionStore.getState().forkSession("source")).rejects.toThrow(/response lost/)
    useDesktopSessionStore.setState({ pendingForks: {}, composerRecoveryReady: false })
    await useDesktopSessionStore.getState().forkSession("source")
    expect(fork).toHaveBeenCalledTimes(2)
    expect(fork.mock.calls[1]).toEqual(fork.mock.calls[0])
    expect(sessions.fork).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().sessionView?.messages).toMatchObject([{ id: "sdk-message" }])
    expect(useDesktopSessionStore.getState().activeSessionId).toBe(fork.mock.calls[0]?.[0])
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
    create: vi.fn(async () => { throw new Error("ordinary sessions must use the SDK") }),
    sendPrompt: vi.fn(async () => {}),
    checkPromptAccepted: vi.fn(async () => false),
  }
  const original = globalThis.fetch
  let creatingSessionId: string | undefined
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === "/capabilities") return Response.json({
      serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 2, ordinarySessionPrompt: 2, ordinarySessionCreate: 2 },
    })
    if (path === "/session-sidebar/write-access") return Response.json({
      libraryID: "fixture-library", operations: ["create", "create.reconcile", "prompt", "prompt.reconcile"], outsideProject: true,
    })
    if (path === "/sessions" && init.method === "POST") {
      creatingSessionId = JSON.parse(String(init.body)).id
      return Response.json({ status: "created", session: await created.promise }, { status: 201 })
    }
    return original(url, init)
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions, computer: {
    getSettings: async () => ({ enabled: true }),
  } } })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  const { getState, setState } = useDesktopSessionStore
  try {
    setState({ selectedModel: "test-model", workspaceMode: "outside_project" })
    const start = getState().startSession("First Computer request")
    const outcome = expect(start).rejects.toThrow(/电脑操作/)
    await vi.waitFor(() => expect(creatingSessionId).toMatch(/^ordinary-/))
    const sessionId = creatingSessionId!
    // The created row can already be visible from the sidebar before its creation reply arrives.
    await getState().openSession(sessionId)
    created.resolve(emptySessionView(sessionId).session)
    await outcome
    expect(sessions.create).not.toHaveBeenCalled()
    expect(sessions.sendPrompt).not.toHaveBeenCalled()
    const [pending] = Object.values(getState().sessionRuntimes[sessionId]!.pendingPromptSubmissions)
    expect(pending).toMatchObject({ requireComputer: true, phase: "failed" })
    await getState().retryPromptSubmission(pending!.id, sessionId)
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

it("creates with composer options and submits rich content on the same scoped SDK", async () => {
  resetDesktopSessionStore()
  const sessions = { ...sidebarFixture(undefined, id => emptySessionView(id)), sendPrompt: vi.fn(), create: vi.fn() }
  const credential = await sessions.readAccess()
  const original = globalThis.fetch
  const received: Record<string, unknown>[] = []
  const createReceipt = Promise.withResolvers<Response>()
  let sessionId: string | undefined
  let interactiveUiEnabled = true
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === "/capabilities") return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 2, ordinarySessionPrompt: 2, ordinarySessionCreate: 2 },
    })
    if (path === "/session-sidebar/write-access") return Response.json({ libraryID: "fixture-library", outsideProject: true,
      operations: ["create", "create.reconcile", "prompt", "prompt.reconcile"],
    })
    if (init?.method !== "POST") return original(url, init)
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${credential.token}`)
    const body = JSON.parse(String(init.body))
    received.push(body)
    if (path === "/sessions") {
      sessionId = body.id
      return createReceipt.promise
    }
    expect(path).toBe(`/sessions/${sessionId}/prompts`)
    return Response.json({ status: "admitted", sessionID: sessionId, inputID: body.id }, { status: 202 })
  })
  vi.stubGlobal("window", { desktop: { sessions, businessData: businessDataFixture,
    settings: { getInteractiveUiEnabled: async () => interactiveUiEnabled },
  } })
  sidebarQuery.connect(credential)
  const detach = attachDesktopSessionEvents()
  try {
    const document = composerDocument([{ type: "capability", kind: "plugin", pluginId: "plugin", displayName: "Plugin" },
      { type: "text", text: "Inspect this" }])
    const attachments = [{ draftId: "draft-image", taskId: "upload", assetId: "asset-image", displayName: "image.png", sizeBytes: 45,
      status: "ready" as const, mediaType: "image/png", declaredMediaType: "image/png", bytesUploaded: 45, progress: null }]
    useDesktopSessionStore.setState({ selectedModel: "test-model", selectedEffort: "high", workspaceMode: "outside_project",
      newSessionModes: { permissionMode: "ask", workMode: "plan" },
      composerDraftsByScope: { "new-conversation": { document, attachments, browserAnnotations: [{
        id: "annotation", pageUrl: "http://127.0.0.1/", target: "Preview", selector: "#preview", comment: "a Browser comment",
        locatorKind: "unique-id", tagName: "section", role: "region", name: "Preview",
      }] } },
    })
    const starting = useDesktopSessionStore.getState().startSession("Inspect this", { document, attachments })
    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(sessionId).toBeTypeOf("string")
    interactiveUiEnabled = false
    createReceipt.resolve(Response.json({ status: "created", session: emptySessionView(sessionId!).session }, { status: 201 }))
    expect(await starting).toBe(sessionId)
    expect(received).toHaveLength(2)
    expect(received[0]).toMatchObject({ id: sessionId, libraryID: "fixture-library", model: "test-model", effort: "high",
      permissionMode: "ask", workMode: "plan", location: "current",
    })
    expect(received[1]).toMatchObject({ id: expect.stringMatching(/^ordinary-/), libraryID: "fixture-library",
      interactiveUiEnabled: true, attachmentDraftIDs: ["draft-image"], attachments: [{ assetId: "asset-image" }],
      items: [{ type: "capability", pluginId: "plugin" }, { type: "text", text: "Inspect this" },
        { type: "text", text: expect.stringContaining("a Browser comment") }],
    })
    expect(received[1]?.id).not.toBe(received[0]?.id)
    await useDesktopSessionStore.getState().sendMessage("Keep this reply as text")
    expect(received).toHaveLength(3)
    expect(received[2]).toMatchObject({ items: [{ type: "text", text: "Keep this reply as text" }] })
    expect(received[2]).not.toHaveProperty("interactiveUiEnabled")
    expect(sessions.create).not.toHaveBeenCalled()
    expect(sessions.sendPrompt).not.toHaveBeenCalled()
  } finally {
    createReceipt.resolve(Response.error())
    detach()
  }
})
