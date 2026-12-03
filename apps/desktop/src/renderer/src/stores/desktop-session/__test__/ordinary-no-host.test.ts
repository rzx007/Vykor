// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { observeSession, StaleSessionSnapshotError, usesDirectSessionRead } from "../session-observation"
import { emptySessionView } from "../store-test-fixtures"
import type { SessionSubscriptionView } from "@rzx/client"
import type { SidebarConnection } from "../sidebar-query"

afterEach(() => vi.unstubAllGlobals())

it("recognizes ordinary and temporary sessions without a preload", () => {
  vi.stubGlobal("desktop", undefined)
  const ordinary = emptySessionView("ordinary").session
  expect(usesDirectSessionRead(ordinary)).toBe(true)
  expect(usesDirectSessionRead({ ...ordinary, storage: "memory" })).toBe(true)
  expect(usesDirectSessionRead({ ...ordinary, storage: "memory", metadata: { childId: "task" } })).toBe(false)
})

it("checks overlapping observers independently and retains the highest cursor for a later reopen", async () => {
  const slow = Promise.withResolvers<void>()
  const fast = Promise.withResolvers<void>()
  const fastDelivered = Promise.withResolvers<void>()
  let iterator = 0
  const snapshot = (cursor: number) => ({ libraryID: "library", cursor, status: "connected", session: { id: "ordinary" } }) as SessionSubscriptionView
  const connection = { signal: new AbortController().signal, async *observe() {
    const index = iterator++
    if (index === 2) { yield snapshot(34); return }
    yield snapshot(32)
    await (index === 0 ? fast : slow).promise
    yield snapshot(index === 0 ? 35 : 33)
  } } as unknown as SidebarConnection
  const errors = vi.fn()
  const first: number[] = [], second: number[] = []
  const firstRead = observeSession(connection, "ordinary", view => {
    first.push(view.cursor)
    if (view.cursor === 35) fastDelivered.resolve()
  }, errors, connection.signal)
  const secondRead = observeSession(connection, "ordinary", view => second.push(view.cursor), errors, connection.signal)
  fast.resolve()
  await fastDelivered.promise
  slow.resolve()
  await Promise.all([firstRead, secondRead])
  expect(errors).not.toHaveBeenCalled()
  expect(first).toEqual([32, 35])
  expect(second).toEqual([32, 33])
  await observeSession(connection, "ordinary", () => {}, errors, connection.signal)
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.any(StaleSessionSnapshotError))
})


it("keeps the SDK's temporary owner record across reconnects and stops when it expires", async () => {
  const snapshot = { libraryID: "library", cursor: 1, session: { id: "temporary", storage: "memory" } } as SessionSubscriptionView
  const prepare = vi.fn().mockResolvedValueOnce({ sessionID: "temporary", recovery: "opaque-original-owner" })
    .mockRejectedValueOnce(new Error("original owner changed"))
  const connection = { signal: new AbortController().signal, prepare, async *observe() {
    yield { ...snapshot, status: "connected" }
    yield { ...snapshot, status: "reconnecting" }
    yield { ...snapshot, status: "connected" }
  } } as unknown as SidebarConnection
  const update = vi.fn(), errors = vi.fn()
  await observeSession(connection, "temporary", update, errors, connection.signal)
  expect(prepare).toHaveBeenNthCalledWith(1, { sessionID: "temporary" }, expect.objectContaining({ temporary: true }))
  expect(prepare).toHaveBeenNthCalledWith(2, { sessionID: "temporary", recovery: "opaque-original-owner" }, expect.objectContaining({ temporary: true }))
  expect(update).toHaveBeenCalledTimes(2)
  expect(update.mock.calls[0]?.[1]).toHaveProperty("recovery", "opaque-original-owner")
  expect(update.mock.calls[0]?.[1].signal.aborted).toBe(true)
  expect(update.mock.calls[1]?.[1]).toBeUndefined()
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "original owner changed" }))
})
