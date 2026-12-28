import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import type { SessionStateSnapshot } from "@rzx/client"
import { SessionSubscriptionService } from "../session-subscription-service"

function fixture() {
  const owner = Object.assign(new EventEmitter(), { id: 77, isDestroyed: () => false, send: vi.fn() })
  const service = new SessionSubscriptionService()
  const sent = Promise.withResolvers<void>()
  const blocked = Promise.withResolvers<void>()
  const snapshot = (id: string, cursor = 10): SessionStateSnapshot => ({
    cursor,
    session: { id, cwd: "D:/repo", title: id, model: "model", status: "idle", createdAt: 1, updatedAt: 1, metadata: {} },
    inputs: [], messages: [], parts: [], attempts: [], runs: [], permissions: [],
    tasks: [{ id: `task-${id}`, sessionId: id, type: "agent", childSessionId: `child-${id}`,
      description: "worker", cwd: "D:/repo", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 }],
  })
  const client = {
    sessions: { getState: vi.fn(async (id: string) => snapshot(id)) },
    events: {
      list: async () => [],
      stream: async function* ({ signal }: { signal?: AbortSignal } = {}) {
        if (signal && !signal.aborted)
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    },
  }
  const grant = new AbortController()
  const agent = vi.fn(async function* (_input, { signal }: { signal: AbortSignal }) {
    yield { sessionID: "child-A", status: "running" as const, needsInput: false }
    if (!signal.aborted)
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
  })
  const prepare = vi.fn(async () => ({ client: client as never, scopedClient: {
    session: { observeAgentStatus: agent },
  } as never, signal: grant.signal }))
  const bind = (id: string) => service.bindPrimary(owner as never, id, () =>
    ({ client, access: { client, scopedSignal: grant.signal } }))
  const details = (bindingId = "1") => service.bindAgent(owner as never, {
    bindingId, parentSessionId: "A", taskId: "task-A", sessionId: "child-A",
  }, prepare)
  const pending = () => {
    client.sessions.getState.mockImplementationOnce(async id => {
      sent.resolve()
      await blocked.promise
      return snapshot(id)
    })
    return bind("A")
  }
  return { owner, service, client, snapshot, bind, details, prepare, agent, pending, sent, blocked, grant }
}

it("waits for the actual primary snapshot before binding an Agent to its status stream", async () => {
  const h = fixture()
  try {
    const primary = h.pending()
    await h.sent.promise
    const agent = h.details()
    expect(h.prepare).not.toHaveBeenCalled()
    h.blocked.resolve()
    await Promise.all([primary, agent])
    expect(h.agent).toHaveBeenCalledWith({
      sessionID: "child-A", agent: { parentSessionID: "A", taskID: "task-A" },
    }, { signal: expect.any(AbortSignal) })
    const token = h.service.bindings.getOwnerSessionToken(h.owner.id, "child-A")
    expect(token?.aborted).toBe(false)
    h.service.closeAgentBinding(h.owner.id, "old")
    expect(token?.aborted).toBe(false)
    h.service.closeAgentBinding(h.owner.id, "1")
    expect(token?.aborted).toBe(true)
  } finally {
    h.blocked.resolve()
    h.service.clearAll()
  }
})

it.each(["close", "reopen", "switch-back", "destroy", "replace"])("cancels a waiting Agent bind on %s", async (action) => {
  const h = fixture()
  try {
    const opening = h.pending().catch(() => undefined)
    await h.sent.promise
    const first = expect(h.details()).rejects.toThrow()
    if (action === "close") h.service.closeAgentBinding(h.owner.id, "1")
    if (action === "reopen") await h.bind("A")
    if (action === "switch-back") { await h.bind("B"); await h.bind("A") }
    if (action === "destroy") h.owner.emit("destroyed")
    const replacement = action === "replace" ? h.details("2") : undefined
    await first
    expect(h.prepare).not.toHaveBeenCalled()
    h.blocked.resolve()
    await opening
    await replacement
    expect(h.service.bindings.getOwnerSessionToken(h.owner.id, "child-A")).toEqual(
      action === "replace" ? expect.any(AbortSignal) : undefined
    )
  } finally {
    h.blocked.resolve()
    h.service.clearAll()
  }
})

it("preserves the Main cursor for A after binding B and verifies a new grant independently", async () => {
  const h = fixture()
  try {
    await h.bind("A")
    const a = h.service.bindings.getOwnerSessionToken(h.owner.id, "A")
    await h.bind("B")
    expect(a?.aborted).toBe(true)
    h.client.sessions.getState.mockImplementationOnce(async id => h.snapshot(id, 3))
    await expect(h.bind("A")).rejects.toThrow("后台快照与当前会话不同步")
    expect(h.service.bindings.getOwnerSessionToken(h.owner.id, "A")).toBeUndefined()
    const renewed = new AbortController()
    h.client.sessions.getState.mockImplementationOnce(async id => h.snapshot(id, 3))
    await h.service.bindPrimary(h.owner as never, "A", () => ({
      client: h.client, access: { client: h.client, scopedSignal: renewed.signal },
    }))
    expect(h.service.bindings.getOwnerSessionToken(h.owner.id, "A")?.aborted).toBe(false)
  } finally { h.service.clearAll() }
})

it("retains only verified browser sessions on the same document and grant", async () => {
  const h = fixture()
  try {
    const bindings = h.service.bindings
    await h.bind("A")
    const token = bindings.getBrowserSessionToken(77, "A")!
    await h.bind("B")
    expect(bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
    expect(bindings.getBrowserSessionToken(77, "A")).toBe(token)
    expect(bindings.getBrowserSessionToken(77, "unknown")).toBeUndefined()
    expect(bindings.getBrowserSessionToken(78, "A")).toBeUndefined()
    const current = bindings.getBrowserSessionToken(77, "B")!
    bindings.releaseBrowserSession(77, "A")
    expect(token.aborted).toBe(true)
    expect(current.aborted).toBe(false)
    h.grant.abort()
    expect(current.aborted).toBe(true)
    expect(bindings.getBrowserSessionToken(77, "A")).toBeUndefined()
  } finally { h.service.clearAll() }
})
