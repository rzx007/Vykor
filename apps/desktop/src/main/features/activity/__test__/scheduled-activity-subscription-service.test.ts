import { describe, expect, it, vi } from "vitest"
import { createInitialClientState, type SyncEventUpdate } from "@rzx/client"
import { ScheduledActivitySubscriptionService } from "../scheduled-activity-subscription-service"

function source() {
  const callbacks: Array<{
    resolve: (value: IteratorResult<SyncEventUpdate>) => void
    reject: (error: unknown) => void
  }> = []
  const values: SyncEventUpdate[] = []
  const state = createInitialClientState()
  const iterator: AsyncIterator<SyncEventUpdate> = {
    next: () =>
      values.length
        ? Promise.resolve({ value: values.shift()!, done: false })
        : new Promise((resolve, reject) => callbacks.push({ resolve, reject })),
  }
  return {
    iterator,
    push(value: SyncEventUpdate) {
      const resolve = callbacks.shift()
      if (resolve) resolve.resolve({ value, done: false })
      else values.push(value)
    },
    fail(error: unknown) {
      callbacks.shift()?.reject(error)
    },
    state,
  }
}

describe("ScheduledActivitySubscriptionService", () => {
  it("carries the original daemon library on baseline and live scheduled notices", async () => {
    const stream = source()
    const service = new ScheduledActivitySubscriptionService(() => stream.iterator)
    const owner = { id: 52, once: vi.fn(), removeListener: vi.fn(), isDestroyed: () => false, send: vi.fn() }
    const library = vi.fn(async () => "scheduled-library")
    const opened = service.open({ session: { library } } as never, owner as never)
    stream.push({ state: stream.state, source: "snapshot" })
    expect(await opened).toMatchObject({ libraryID: "scheduled-library" })
    stream.push({ state: { ...stream.state, lastSeq: 1 }, source: "live", event: {
      id: "scheduled", seq: 1, type: "scheduled.run.updated", schemaVersion: 1, createdAt: 1,
      payload: { run: { id: "r", taskId: "t", status: "succeeded", cause: "scheduled", scheduledFor: 1,
        unread: true, createdAt: 1, updatedAt: 1 } },
    } })
    await vi.waitFor(() => expect(owner.send).toHaveBeenCalledWith("schedule:activity-updated",
      expect.objectContaining({ libraryID: "scheduled-library", delivery: "live" })))
    service.clearAll()
  })

  it("recovers the same owner when the initial replay fails once", async () => {
    const recovered = source()
    const createIterator = vi
      .fn()
      .mockImplementationOnce(() => ({
        next: async () => {
          throw new Error("temporary replay failure")
        },
      }))
      .mockImplementation(() => recovered.iterator)
    const service = new ScheduledActivitySubscriptionService(createIterator)
    const webContents = {
      id: 41,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    }
    const client = {} as never
    const opened = service.open(client, webContents as never)

    await vi.waitFor(() => expect(createIterator).toHaveBeenCalledTimes(2))
    recovered.push({ state: recovered.state, source: "snapshot" })

    expect(await opened).toMatchObject({ delivery: "baseline", cursor: 0 })
    expect(service.hasOwner(41)).toBe(true)
    expect(await service.open(client, webContents as never)).toMatchObject({
      delivery: "baseline",
    })
    service.clearAll()
  })

  it("restarts a failed live iterator and delivers missed events as catchup", async () => {
    const first = source()
    const recovered = source()
    const createIterator = vi
      .fn()
      .mockReturnValueOnce(first.iterator)
      .mockReturnValue(recovered.iterator)
    const service = new ScheduledActivitySubscriptionService(createIterator)
    const webContents = {
      id: 42,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    }
    const opened = service.open({} as never, webContents as never)
    first.push({ state: first.state, source: "snapshot" })
    await opened
    first.fail(new Error("stream crashed"))
    await vi.waitFor(() => expect(createIterator).toHaveBeenCalledTimes(2))
    recovered.push({
      event: {
        id: "missed",
        seq: 1,
        type: "scheduled.run.created",
        schemaVersion: 1,
        payload: {
          run: {
            id: "run",
            taskId: "task",
            status: "queued",
            cause: "scheduled",
            scheduledFor: 1,
            unread: false,
            createdAt: 1,
            updatedAt: 1,
          },
        },
        createdAt: 1,
      },
      state: { ...recovered.state, lastSeq: 1 },
      source: "replay",
    })
    recovered.push({ state: { ...recovered.state, lastSeq: 1 }, source: "snapshot" })
    await vi.waitFor(() =>
      expect(webContents.send).toHaveBeenCalledWith(
        "schedule:activity-updated",
        expect.objectContaining({ delivery: "catchup", cursor: 1 })
      )
    )
    await vi.waitFor(() =>
      expect(webContents.send).toHaveBeenCalledWith(
        "schedule:activity-updated",
        expect.objectContaining({ delivery: "baseline" })
      )
    )
    service.clearAll()
  })
  it("opens one stream per owner, waits for baseline, and aborts on destruction", async () => {
    const stream = source()
    const createIterator = vi.fn(() => stream.iterator)
    const service = new ScheduledActivitySubscriptionService(createIterator)
    const listeners = new Map<string, () => void>()
    const webContents = {
      id: 1,
      isDestroyed: () => false,
      send: vi.fn(),
      once: (event: string, listener: () => void) => {
        listeners.set(event, listener)
      },
      removeListener: vi.fn(),
    }
    const client = {} as never
    const opened = service.open(client, webContents as never)
    stream.push({ state: stream.state, source: "snapshot" })
    expect(await opened).toEqual({ cursor: 0, delivery: "baseline", scheduled: [] })
    expect(await service.open(client, webContents as never)).toEqual({
      cursor: 0,
      delivery: "baseline",
      scheduled: [],
    })
    expect(createIterator).toHaveBeenCalledTimes(1)

    listeners.get("destroyed")!()
    expect(service.hasOwner(1)).toBe(false)
  })

  it("sends a full scheduled baseline then only the changed run for catchup and live", async () => {
    const stream = source()
    const service = new ScheduledActivitySubscriptionService(() => stream.iterator)
    const webContents = {
      id: 2,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    }
    const run = {
      id: "run1",
      taskId: "task1",
      cause: "manual" as const,
      status: "running" as const,
      scheduledFor: 1,
      unread: false,
      createdAt: 1,
      updatedAt: 1,
    }
    const event = (
      seq: number,
      status: typeof run.status | "succeeded",
      sourceName: "replay" | "live"
    ) =>
      ({
        event: {
          id: `e${seq}`,
          seq,
          type: seq === 1 ? "scheduled.run.created" : "scheduled.run.updated",
          schemaVersion: 1,
          payload: {
            run: { ...run, status, unread: status === "succeeded", updatedAt: seq },
            previousStatus: "running",
          },
          createdAt: seq,
        },
        state: { ...stream.state, lastSeq: seq },
        source: sourceName,
      }) as SyncEventUpdate

    const client = {} as never
    const opened = service.open(client, webContents as never)
    stream.push(event(1, "running", "replay"))
    stream.push({ state: { ...stream.state, lastSeq: 1 }, source: "snapshot" })
    const baseline = await opened
    expect(baseline).toMatchObject({
      cursor: 1,
      delivery: "baseline",
      scheduled: [{ run: { id: "run1", status: "running" } }],
    })
    expect(webContents.send).not.toHaveBeenCalled()

    stream.push(event(2, "succeeded", "replay"))
    stream.push(event(3, "succeeded", "live"))
    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledTimes(2))
    expect(webContents.send.mock.calls[0]![1]).toMatchObject({
      delivery: "catchup",
      eventType: "scheduled.run.updated",
      previousStatus: "running",
      scheduled: [{ run: { status: "succeeded" } }],
    })
    expect(webContents.send.mock.calls[1]![1]).toMatchObject({
      delivery: "live",
      cursor: 3,
      scheduled: [{ run: { id: "run1" } }],
    })
    expect(await service.open(client, webContents as never)).toMatchObject({
      delivery: "baseline",
      cursor: 3,
      scheduled: [{ run: { id: "run1", status: "succeeded" } }],
    })
    service.clearAll()
    expect(webContents.removeListener).toHaveBeenCalledWith("destroyed", expect.any(Function))
  })

  it("removes a deleted task's old runs from live updates and future baselines", async () => {
    const stream = source()
    const service = new ScheduledActivitySubscriptionService(() => stream.iterator)
    const webContents = {
      id: 43,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    }
    const client = {} as never
    const opened = service.open(client, webContents as never)
    stream.push({
      event: {
        id: "e1",
        seq: 1,
        type: "scheduled.run.created",
        schemaVersion: 1,
        payload: {
          run: {
            id: "run",
            taskId: "task",
            status: "queued",
            cause: "scheduled",
            scheduledFor: 1,
            unread: false,
            createdAt: 1,
            updatedAt: 1,
          },
        },
        createdAt: 1,
      },
      state: { ...stream.state, lastSeq: 1 },
      source: "replay",
    })
    stream.push({ state: { ...stream.state, lastSeq: 1 }, source: "snapshot" })
    expect((await opened).scheduled).toHaveLength(1)
    stream.push({
      event: {
        id: "e2",
        seq: 2,
        type: "scheduled.task.deleted",
        schemaVersion: 1,
        payload: { taskId: "task" },
        createdAt: 2,
      },
      state: { ...stream.state, lastSeq: 2 },
      source: "live",
    })
    await vi.waitFor(() =>
      expect(webContents.send).toHaveBeenCalledWith(
        "schedule:activity-updated",
        expect.objectContaining({ removedTaskId: "task" })
      )
    )
    expect((await service.open(client, webContents as never)).scheduled).toEqual([])
    service.clearAll()
  })

  it("requests summary parts for replay and live events while preserving scheduled runs and native revocation", async () => {
    const closed = Promise.withResolvers<void>()
    const events = {
      list: vi.fn(async () => [{
        id: "create", seq: 1, type: "scheduled.run.created", schemaVersion: 1, createdAt: 1,
        payload: { run: { id: "run", taskId: "task", status: "queued", cause: "scheduled",
          scheduledFor: 1, unread: false, createdAt: 1, updatedAt: 1 } },
      }]),
      stream: vi.fn(async function* () {
        yield { id: "delete", seq: 2, type: "session.deleted", schemaVersion: 1,
          payload: { sessionIds: ["gone"] }, createdAt: 2 }
        await closed.promise
      }),
    }
    const revoke = vi.fn()
    const service = new ScheduledActivitySubscriptionService(undefined, revoke)
    const webContents = { id: 44, isDestroyed: () => false, send: vi.fn(), once: vi.fn(), removeListener: vi.fn() }
    const document = new AbortController()
    try {
      const baseline = await service.open({ events, sessions: { getState: vi.fn() } }, webContents as never, document.signal)
      expect(baseline).toMatchObject({ cursor: 1, delivery: "baseline", scheduled: [{ run: { id: "run" } }] })
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(44, ["gone"]))
      expect(webContents.send).not.toHaveBeenCalled()
      expect(events.list).toHaveBeenCalledWith(expect.objectContaining({ partView: "summary" }))
      expect(events.stream).toHaveBeenCalledWith(expect.objectContaining({ partView: "summary" }))
      document.abort()
      expect(service.hasOwner(webContents.id)).toBe(false)
    } finally {
      service.clearAll()
      closed.resolve()
    }
  })
})
