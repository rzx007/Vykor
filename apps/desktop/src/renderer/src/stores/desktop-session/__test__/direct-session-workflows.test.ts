import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, expect, it, vi } from "vitest"
import { sidebarQuery } from "../sidebar-query"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"

afterEach(() => {
  resetDesktopSessionStore()
  vi.unstubAllGlobals()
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
    open: vi.fn(async () => ({ ...snapshot, messages: [] })),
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

it("refreshes workflows from SDK snapshots and workflow events without Main updates", async () => {
  resetDesktopSessionStore()
  const sessionId = "s1"
  let snapshotCursor = 1
  const sessions = {
    ...sidebarFixture(undefined, id => emptySessionView(id, snapshotCursor)),
    open: vi.fn(async () => emptySessionView(sessionId)),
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
    await getState().openSession(sessionId)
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
    stream.close()
    await vi.waitFor(() => expect(getState().sessionView?.workflowRevision).toBe(8), { timeout: 3_000 })
  } finally {
    detach()
  }
})
