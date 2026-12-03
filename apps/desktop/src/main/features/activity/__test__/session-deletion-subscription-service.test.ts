import { EventEmitter } from "node:events"
import { createInitialClientState, type SyncEventUpdate } from "@rzx/client"
import { expect, it, vi } from "vitest"
import { SessionDeletionSubscriptionService } from "../session-deletion-subscription-service"

const state = createInitialClientState()
const baseline: SyncEventUpdate = { state, source: "snapshot" }
const deletion = (seq: number, source: "live" | "replay"): SyncEventUpdate => ({
  state, source, event: {
    id: String(seq), seq, schemaVersion: 1, createdAt: 1,
    type: "session.deleted", payload: { sessionIds: ["removed"] },
  },
})
const owner = () => Object.assign(new EventEmitter(), { id: 41, isDestroyed: () => false, send: vi.fn() })

it("revokes native bindings for deletion after stream failure without forwarding events over IPC", async () => {
  const reconnected = Promise.withResolvers<SyncEventUpdate>()
  const missed = Promise.withResolvers<SyncEventUpdate>()
  const initial = Promise.withResolvers<SyncEventUpdate>()
  const broken = Promise.withResolvers<SyncEventUpdate>()
  const iterators = [
    (async function* () { yield await initial.promise; yield await broken.promise })(),
    (async function* () { yield await missed.promise; yield await reconnected.promise })(),
  ]
  const createIterator = vi.fn(() => iterators.shift()!)
  const revoke = vi.fn()
  const receiver = owner()
  const service = new SessionDeletionSubscriptionService(createIterator, revoke)
  const client = {} as never
  const ready = service.open(client, receiver as never)
  initial.resolve(baseline)
  await ready
  expect(service.open(client, receiver as never)).toBe(ready)
  broken.reject(new Error("daemon disconnected"))
  missed.resolve(deletion(5, "replay"))
  reconnected.resolve(baseline)
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith(receiver.id, ["removed"]))
  expect(receiver.send).not.toHaveBeenCalled()
  service.clearAll()
})

it("rejects old document readiness and ignores its late deletion", async () => {
  const old = Promise.withResolvers<SyncEventUpdate>()
  const current = Promise.withResolvers<SyncEventUpdate>()
  const iterators = [
    (async function* () { yield await old.promise })(),
    (async function* () { yield await current.promise; yield baseline })(),
  ]
  const revoke = vi.fn()
  const service = new SessionDeletionSubscriptionService(() => iterators.shift()!, revoke)
  const receiver = owner()
  const previousDocument = new AbortController()
  const previousReady = service.open({} as never, receiver as never, previousDocument.signal)
  previousDocument.abort()
  await expect(previousReady).rejects.toThrow("closed")
  const ready = service.open({} as never, receiver as never, new AbortController().signal)
  old.resolve(deletion(1, "live"))
  current.resolve(deletion(2, "live"))
  await ready
  expect(revoke).toHaveBeenCalledExactlyOnceWith(receiver.id, ["removed"])
  service.clearAll()
})
