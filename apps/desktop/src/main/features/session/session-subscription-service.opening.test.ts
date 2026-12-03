import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionStateSnapshot } from "@rzx/client"

import { SessionSubscriptionService } from "./session-subscription-service"

afterEach(() => vi.useRealTimers())

function snapshot(sessionId: string): SessionStateSnapshot {
  return {
    cursor: 1,
    session: {
      id: sessionId,
      cwd: "D:/repo",
      title: sessionId,
      model: "m",
      status: "idle",
      metadata: { desktop: { workspaceMode: "outside_project" } },
      createdAt: 1,
      updatedAt: 1,
    },
    inputs: [],
    messages: [],
    parts: [],
    runs: [],
    attempts: [],
    permissions: [],
    tasks: [],
  }
}

function harness(ignoreAbort = false) {
  vi.useFakeTimers()
  const service = new SessionSubscriptionService()
  const owner = Object.assign(new EventEmitter(), {
    id: 77, isDestroyed: () => false, send: vi.fn(),
  })
  const reads: Array<{
    sessionId: string
    signal: AbortSignal
    resolve: (value: SessionStateSnapshot) => void
    reject: (error: Error) => void
  }> = []
  const client = {
    sessions: {
      getState: vi.fn((sessionId: string, options?: { signal?: AbortSignal }) =>
        new Promise<SessionStateSnapshot>((resolve, reject) => {
          const signal = options?.signal
          if (!signal) throw new Error("Expected a cancellable snapshot request")
          signal.throwIfAborted()
          if (!ignoreAbort) signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          reads.push({ sessionId, signal, resolve, reject })
        })
      ),
    },
    events: {
      list: async () => [],
      stream: vi.fn(async function* ({ signal }: { signal?: AbortSignal }) {
        if (signal && !signal.aborted)
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      }),
    },
  }
  const open = (sessionId: string, window: typeof owner = owner, scopedSignal?: AbortSignal) =>
    service.openSession(client, window as never, sessionId, { client, scopedSignal })
  return { service, owner, client, reads, open }
}

describe("opening a primary session", () => {
  it("shares a pending snapshot when the same window opens the same session twice", async () => {
    const h = harness()
    try {
      const first = h.open("A")
      const firstOutcome = Promise.allSettled([first])
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      const second = h.open("A")
      const secondOutcome = Promise.allSettled([second])
      await Promise.resolve()
      for (const read of h.reads) read.resolve(snapshot(read.sessionId))

      expect((await firstOutcome)[0]).toMatchObject({
        status: "fulfilled",
        value: { session: { id: "A" } },
      })
      expect((await secondOutcome)[0]).toMatchObject({
        status: "fulfilled",
        value: { session: { id: "A" } },
      })
      expect(h.reads).toHaveLength(1)
      expect(h.reads[0]!.signal.aborted).toBe(false)
    } finally {
      h.service.clearAll()
    }
  })

  it("still cancels a pending snapshot when the window switches to another session", async () => {
    const h = harness(true)
    try {
      const firstOutcome = Promise.allSettled([h.open("A")])
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      const second = h.open("B")
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      h.reads[1]!.resolve(snapshot("B"))

      await expect(second).resolves.toMatchObject({ session: { id: "B" } })
      const active = h.service.bindings.getOwnerSessionToken(77, "B")
      expect(active).toBeDefined()
      expect(h.reads[0]!.signal.aborted).toBe(true)
      h.reads[0]!.resolve(snapshot("A"))
      expect((await firstOutcome)[0]).toMatchObject({ status: "rejected" })
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
      expect(h.service.bindings.getOwnerSessionToken(77, "B")).toBe(active)
    } finally {
      h.service.clearAll()
    }
  })

  it("starts a fresh snapshot when a closed pending session is reopened", async () => {
    const h = harness()
    try {
      const firstOutcome = Promise.allSettled([h.open("A")])
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      h.service.bindings.closeOwner(77)
      const second = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      h.reads[1]!.resolve(snapshot("A"))

      expect((await firstOutcome)[0]).toMatchObject({ status: "rejected" })
      await expect(second).resolves.toMatchObject({ session: { id: "A" } })
      expect(h.reads[1]!.signal.aborted).toBe(false)
    } finally {
      h.service.clearAll()
    }
  })

  it("releases a failed open so another attempt can load the session", async () => {
    const h = harness()
    try {
      const firstOutcome = Promise.allSettled([h.open("A")])
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      h.reads[0]!.reject(new Error("connection failed"))
      expect((await firstOutcome)[0]).toMatchObject({
        status: "rejected",
        reason: { message: "connection failed" },
      })
      const second = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      h.reads[1]!.resolve(snapshot("A"))

      await expect(second).resolves.toMatchObject({ session: { id: "A" } })
    } finally {
      h.service.clearAll()
    }
  })

  it("fetches a new snapshot when a completed open is refreshed", async () => {
    const h = harness()
    try {
      const first = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      h.reads[0]!.resolve(snapshot("A"))
      await first
      const old = h.service.bindings.getOwnerSessionToken(77, "A")
      expect(old).toBeDefined()

      const refresh = h.open("A")
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      const updated = snapshot("A")
      updated.session.title = "Updated title"
      h.reads[1]!.resolve(updated)

      await refresh
      expect(h.service.bindings.getOwnerSessionRecord(77)?.title).toBe("Updated title")
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).not.toBe(old)
    } finally {
      h.service.clearAll()
    }
  })

  it("loads the same session independently in different windows", async () => {
    const h = harness()
    try {
      const first = h.open("A")
      const another = Object.assign(new EventEmitter(), { id: 78, isDestroyed: () => false, send: vi.fn() })
      const second = h.open("A", another)
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      for (const read of h.reads) read.resolve(snapshot("A"))

      await expect(Promise.all([first, second])).resolves.toHaveLength(2)
      const token = h.service.bindings.getOwnerSessionToken(78, "A")
      const otherToken = h.service.bindings.getOwnerSessionToken(77, "A")
      expect(token).toBeDefined()
      expect(token).not.toBe(otherToken)
      h.service.bindings.closeOwner(77)
      expect(otherToken?.aborted).toBe(true)
      expect(token?.aborted).toBe(false)
      expect(h.service.bindings.getOwnerSessionId(77)).toBeUndefined()
      expect(h.service.bindings.getOwnerSessionId(78)).toBe("A")
      expect(h.service.bindings.getOwnerSessionToken(78, "A")).toBe(token)
    } finally {
      h.service.clearAll()
    }
  })

  it("drops host binding when the status stream reconnects and replaces it after a fresh snapshot", async () => {
    const h = harness()
    const notify = vi.fn()
    h.service.onOwnerSnapshot(notify)
    h.client.events.stream.mockImplementationOnce(async function* () {})
    try {
      const open = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      h.reads[0]!.resolve(snapshot("A"))
      await open
      const old = h.service.bindings.primarySession(77)!
      expect(old.token).toBe(h.service.bindings.getOwnerSessionToken(77, "A"))
      await vi.advanceTimersByTimeAsync(5)
      expect(old.signal?.aborted).toBe(true)
      expect(h.service.bindings.getOwnerSessionRecord(77)).toBeUndefined()
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
      expect(notify).toHaveBeenCalledWith(h.owner.id, expect.objectContaining({
        session: expect.objectContaining({ id: "A" }), syncStatus: "reconnecting",
      }))
      await vi.advanceTimersByTimeAsync(250)
      expect(h.reads).toHaveLength(2)
      h.reads[1]!.resolve({ ...snapshot("A"), cursor: 0 })
      await vi.advanceTimersByTimeAsync(5)
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
      await vi.advanceTimersByTimeAsync(500)
      expect(h.reads).toHaveLength(3)
      h.reads[2]!.resolve(snapshot("A"))
      await vi.advanceTimersByTimeAsync(5)
      const recovered = h.service.bindings.getOwnerSessionToken(77, "A")
      expect(recovered).toBeDefined()
      expect(recovered).not.toBe(old.token)
    } finally {
      h.service.clearAll()
    }
  })

  it("invalidates the current document on top-level navigation and ignores iframe and same-document navigation", async () => {
    const h = harness()
    try {
      const opening = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(1))
      h.reads[0]!.resolve(snapshot("A"))
      await opening
      const old = h.service.bindings.primarySession(77)!
      h.owner.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false })
      h.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true })
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBe(old.token)
      h.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).toBeUndefined()
      expect(old.signal?.aborted).toBe(true)
      expect(h.reads[0]!.signal.aborted).toBe(true)
      await expect(h.open("A")).rejects.toThrow()
      expect(h.reads).toHaveLength(1)
      h.owner.emit("did-navigate")
      const newDocument = h.open("A")
      await vi.waitFor(() => expect(h.reads).toHaveLength(2))
      h.reads[1]!.resolve(snapshot("A"))
      await newDocument
      expect(h.service.bindings.getOwnerSessionToken(77, "A")).not.toBe(old.token)
    } finally {
      h.service.clearAll()
    }
  })
})
