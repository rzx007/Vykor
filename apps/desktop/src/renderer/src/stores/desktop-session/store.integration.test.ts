import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { emptySessionView, resetDesktopSessionStore } from "./store-test-fixtures"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "./store"
import { createActivityState } from "./activity-state"
import { createEmptySessionRuntime } from "./operation-state"
import type { DesktopSessionUpdate } from "@shared/session-types"

function snapshotUpdate(view: ReturnType<typeof emptySessionView>): DesktopSessionUpdate {
  return {
    kind: "snapshot",
    subscriptionId: "primary:test",
    generation: 1,
    deliveryId: `snapshot-${view.cursor}`,
    view,
  }
}

beforeEach(() => {
  vi.unstubAllGlobals()
  resetDesktopSessionStore()
})

afterEach(() => vi.unstubAllGlobals())

describe("desktop session store composition", () => {
  it("provides every action from the composed store", () => {
    const state = useDesktopSessionStore.getState()

    expect(state.initialize).toEqual(expect.any(Function))
    expect(state.selectProject).toEqual(expect.any(Function))
    expect(state.openSession).toEqual(expect.any(Function))
    expect(state.sendMessage).toEqual(expect.any(Function))
    expect(state.promoteQueuedPrompt).toEqual(expect.any(Function))
    expect(state.applySessionUpdate).toEqual(expect.any(Function))
  })
})

describe("desktop session store event lifecycle", () => {
  it("refreshes Goal usage through GET on snapshots and reconnect snapshots", async () => {
    vi.useFakeTimers();
    let listener!: (update: DesktopSessionUpdate) => void;
    const refreshGoal = vi.fn(async () => {});
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: {
      onUpdated: (callback: typeof listener) => { listener = callback; return () => {}; },
      onDaemonStatusChanged: () => () => {}, onDataDirectoryChanged: () => () => {}, onDaemonRestarted: () => () => {},
      acknowledgeUpdate: vi.fn(async () => ({ accepted: true })), requestUpdateResync: vi.fn(),
    } } });
    const cleanup = attachDesktopSessionEvents();
    useDesktopSessionStore.setState({ refreshGoal });
    try {
      listener(snapshotUpdate(emptySessionView("s1", 2)));
      await vi.advanceTimersByTimeAsync(1000);
      expect(refreshGoal).toHaveBeenLastCalledWith("s1");
      const reconnect = snapshotUpdate(emptySessionView("s1", 3));
      reconnect.generation = 2;
      listener(reconnect);
      await vi.advanceTimersByTimeAsync(1000);
      expect(refreshGoal).toHaveBeenCalledTimes(2);
    } finally { cleanup(); vi.useRealTimers(); }
  });
  it("applies session part deltas without running snapshot reconciliation", async () => {
    vi.useFakeTimers()
    const listeners = new Set<(update: DesktopSessionUpdate) => void>()
    const acknowledgeUpdate = vi.fn(async () => ({ accepted: true }))
    const getGoal = vi.fn(async () => null)
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        sessions: {
          onUpdated: (listener: (update: DesktopSessionUpdate) => void) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          onDaemonStatusChanged: () => () => undefined,
          onDataDirectoryChanged: () => () => undefined,
          onDaemonRestarted: () => () => undefined,
          acknowledgeUpdate,
          requestUpdateResync: vi.fn(async () => ({ accepted: true })),
          getGoal,
          openTemporary,
        },
      },
    })
    const view = emptySessionView("session-1", 1)
    view.messages.push({
      id: "message-1",
      sessionId: "session-1",
      seq: 1,
      role: "assistant",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    })
    view.parts.push({
      id: "part-1",
      sessionId: "session-1",
      messageId: "message-1",
      seq: 1,
      type: "text",
      status: "running",
      text: "hello",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    })
    const sessionsBefore = [view.session]
    const runtimesBefore = { "session-1": createEmptySessionRuntime() }
    useDesktopSessionStore.setState({
      activeSessionId: null,
      sessionView: null,
      sessions: sessionsBefore,
    })
    const cleanup = attachDesktopSessionEvents()
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: view,
      sessionRuntimes: runtimesBefore,
    })

    try {
      const update: DesktopSessionUpdate = {
        kind: "part-delta",
        subscriptionId: "primary:1",
        generation: 1,
        deliveryId: "delivery-1",
        sessionId: "session-1",
        deltas: [{
          seq: 2,
          messageId: "message-1",
          partId: "part-1",
          field: "text",
          delta: " world",
          baseLength: 5,
          createdAt: 2,
        }],
      }
      listeners.forEach((listener) => listener(update))
      await Promise.resolve()

      expect(useDesktopSessionStore.getState().sessionView?.parts[0]?.text).toBe("hello world")
      expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2)
      expect(useDesktopSessionStore.getState().sessions).toBe(sessionsBefore)
      expect(useDesktopSessionStore.getState().sessionRuntimes["session-1"]).toBe(
        runtimesBefore["session-1"]
      )
      expect(openTemporary).not.toHaveBeenCalled()
      expect(acknowledgeUpdate).toHaveBeenCalledWith({
        subscriptionId: "primary:1",
        generation: 1,
        deliveryId: "delivery-1",
        result: "applied",
      })
      listeners.forEach((listener) => listener({
        ...update,
        generation: 0,
        deliveryId: "stale-generation",
        deltas: [{ ...update.deltas[0]!, seq: 3, delta: "stale", baseLength: 11 }],
      }))
      expect(acknowledgeUpdate).toHaveBeenCalledTimes(1)
      expect(useDesktopSessionStore.getState().sessionView?.parts[0]?.text).toBe("hello world")
      const mismatchedUpdate: DesktopSessionUpdate = {
        ...update,
        deliveryId: "delivery-2",
        deltas: [{ ...update.deltas[0]!, seq: 3, delta: "!", baseLength: 0, createdAt: 3 }],
      }
      listeners.forEach((listener) => listener(mismatchedUpdate))
      await Promise.resolve()
      expect(useDesktopSessionStore.getState().sessionView?.parts[0]?.text).toBe("hello world")
      expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2)
      expect(acknowledgeUpdate).toHaveBeenLastCalledWith({
        subscriptionId: "primary:1",
        generation: 1,
        deliveryId: "delivery-2",
        result: "resync-required",
      })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(getGoal).not.toHaveBeenCalled()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it("shares one Activity listener under two mounted bridges and removes it on final detach", async () => {
    const listeners = new Set<
      (value: import("@shared/activity-types").DesktopActivityUpdate) => void
    >()
    const open = vi.fn(async () => ({
      cursor: 0,
      delivery: "baseline" as const,
      sessions: [],
      scheduled: [],
    }))
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        sessions: {
          onUpdated: () => () => undefined,
          onDaemonStatusChanged: () => () => undefined,
          onDataDirectoryChanged: () => () => undefined,
          onDaemonRestarted: () => () => undefined,
        },
        activity: {
          open,
          onUpdated: (
            listener: (value: import("@shared/activity-types").DesktopActivityUpdate) => void
          ) => {
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
            }
          },
        },
      },
    })
    useDesktopSessionStore.setState({ activity: createActivityState() })
    const first = attachDesktopSessionEvents()
    const second = attachDesktopSessionEvents()
    expect(listeners.size).toBe(1)
    expect(open).toHaveBeenCalledOnce()
    first()
    expect(listeners.size).toBe(1)
    second()
    expect(listeners.size).toBe(0)
  })

  it("shares subscriptions until the last cleanup and can attach again", () => {
    const sessionSubscribers = new Set<(update: DesktopSessionUpdate) => void>()
    const daemonSubscribers = new Set<
      (status: { phase: "ready"; message: string; updatedAt: number }) => void
    >()
    const unsubscribeSession = vi.fn()
    const unsubscribeDaemon = vi.fn()
    const unsubscribeAttachment = vi.fn()
    const onUpdated = vi.fn((listener: (update: DesktopSessionUpdate) => void) => {
      sessionSubscribers.add(listener)
      return () => {
        unsubscribeSession()
        sessionSubscribers.delete(listener)
      }
    })
    const onDaemonStatusChanged = vi.fn(
      (listener: (status: { phase: "ready"; message: string; updatedAt: number }) => void) => {
        daemonSubscribers.add(listener)
        return () => {
          unsubscribeDaemon()
          daemonSubscribers.delete(listener)
        }
      }
    )
    const onUploadEvent = vi.fn(() => unsubscribeAttachment)
    const publishSession = (view: ReturnType<typeof emptySessionView>): void => {
      const update = snapshotUpdate(view)
      sessionSubscribers.forEach((listener) => listener(update))
    }
    const publishDaemon = (status: {
      phase: "ready"
      message: string
      updatedAt: number
    }): void => {
      daemonSubscribers.forEach((listener) => listener(status))
    }
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        sessions: {
          onUpdated,
          onDaemonStatusChanged,
          onDataDirectoryChanged: () => () => undefined,
          onDaemonRestarted: () => () => undefined,
          acknowledgeUpdate: vi.fn(async () => ({ accepted: true })),
          requestUpdateResync: vi.fn(async () => ({ accepted: true })),
        },
        attachments: { onUploadEvent },
      },
    })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })

    const firstCleanup = attachDesktopSessionEvents()
    const secondCleanup = attachDesktopSessionEvents()

    expect(onUpdated).toHaveBeenCalledOnce()
    expect(onDaemonStatusChanged).toHaveBeenCalledOnce()
    expect(onUploadEvent).toHaveBeenCalledOnce()

    publishDaemon({ phase: "ready", message: "connected", updatedAt: 1 })
    publishSession(emptySessionView("session-1", 1))
    expect(useDesktopSessionStore.getState().daemonStatus.message).toBe("connected")
    expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(1)

    firstCleanup()
    firstCleanup()
    publishDaemon({ phase: "ready", message: "still connected", updatedAt: 2 })
    expect(useDesktopSessionStore.getState().daemonStatus.message).toBe("still connected")
    expect(unsubscribeSession).not.toHaveBeenCalled()
    expect(unsubscribeDaemon).not.toHaveBeenCalled()
    expect(unsubscribeAttachment).not.toHaveBeenCalled()

    secondCleanup()
    publishDaemon({ phase: "ready", message: "detached", updatedAt: 3 })
    publishSession(emptySessionView("session-1", 3))
    expect(unsubscribeSession).toHaveBeenCalledOnce()
    expect(unsubscribeDaemon).toHaveBeenCalledOnce()
    expect(unsubscribeAttachment).toHaveBeenCalledOnce()
    expect(useDesktopSessionStore.getState().daemonStatus.message).toBe("still connected")
    expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(1)

    const thirdCleanup = attachDesktopSessionEvents()
    expect(onUpdated).toHaveBeenCalledTimes(2)
    expect(onDaemonStatusChanged).toHaveBeenCalledTimes(2)
    expect(onUploadEvent).toHaveBeenCalledTimes(2)
    publishDaemon({ phase: "ready", message: "reattached", updatedAt: 4 })
    expect(useDesktopSessionStore.getState().daemonStatus.message).toBe("reattached")

    thirdCleanup()
    expect(unsubscribeSession).toHaveBeenCalledTimes(2)
    expect(unsubscribeDaemon).toHaveBeenCalledTimes(2)
    expect(unsubscribeAttachment).toHaveBeenCalledTimes(2)
  })

  it("resnapshots the active session after the final listener reattaches", async () => {
    const sessionSubscribers = new Set<(update: DesktopSessionUpdate) => void>()
    const onUpdated = vi.fn((listener: (update: DesktopSessionUpdate) => void) => {
      sessionSubscribers.add(listener)
      return () => sessionSubscribers.delete(listener)
    })
    const onDaemonStatusChanged = vi.fn(() => () => undefined)
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 2))
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: {
      onUpdated, onDaemonStatusChanged, openTemporary,
      acknowledgeUpdate: vi.fn(async () => ({ accepted: true })),
      requestUpdateResync: vi.fn(async () => ({ accepted: true })),
      onDataDirectoryChanged: () => () => undefined, onDaemonRestarted: () => () => undefined,
    } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1", 1),
    })

    const firstCleanup = attachDesktopSessionEvents()
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(1))
    firstCleanup()
    const secondCleanup = attachDesktopSessionEvents()
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(2))

    expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2)
    secondCleanup()
  })

  it("debounces goal refreshes across a burst of session updates", async () => {
    vi.useFakeTimers()
    const sessionSubscribers = new Set<(update: DesktopSessionUpdate) => void>()
    const onUpdated = vi.fn((listener: (update: DesktopSessionUpdate) => void) => {
      sessionSubscribers.add(listener)
      return () => sessionSubscribers.delete(listener)
    })
    const getGoal = vi.fn(async () => null)
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture, sessions: {
        onUpdated,
        onDaemonStatusChanged: () => () => undefined,
        getGoal,
        acknowledgeUpdate: vi.fn(async () => ({ accepted: true })),
        requestUpdateResync: vi.fn(async () => ({ accepted: true })),
        onDataDirectoryChanged: () => () => undefined,
        onDaemonRestarted: () => () => undefined,
      } },
    })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })

    const cleanup = attachDesktopSessionEvents()
    try {
      for (const cursor of [2, 3, 4]) {
        sessionSubscribers.forEach((listener) =>
          listener(snapshotUpdate(emptySessionView("session-1", cursor)))
        )
      }
      expect(getGoal).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      expect(getGoal).toHaveBeenCalledTimes(1)
      expect(getGoal).toHaveBeenCalledWith({ sessionId: "session-1" })
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })
})

describe("desktop session store integration races", () => {
  it("queues a rapid second send before the first SSE confirmation", async () => {
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(async () => undefined)
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    await useDesktopSessionStore.getState().sendMessage("first")
    await useDesktopSessionStore.getState().sendMessage("second")

    const [firstCall, secondCall] = sendPrompt.mock.calls
    const submissions =
      useDesktopSessionStore.getState().sessionRuntimes["session-1"]?.pendingPromptSubmissions
    expect(submissions?.[firstCall![0].id]).toMatchObject({ placement: "transcript" })
    expect(submissions?.[secondCall![0].id]).toMatchObject({ placement: "queue" })
  })

  it("keeps an SSE-confirmed send successful when its IPC response arrives as an error", async () => {
    let rejectSend!: (error: Error) => void
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = useDesktopSessionStore.getState().sendMessage("confirmed")
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled())
    const inputId = sendPrompt.mock.calls[0]![0].id
    const confirmedView = emptySessionView("session-1", 1)
    confirmedView.inputs = [
      {
        id: inputId,
        sessionId: "session-1",
        seq: 1,
        delivery: "queue",
        items: [{ type: "text" as const, text: "confirmed" }],
        content: "confirmed",
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ]
    useDesktopSessionStore.getState().applySessionUpdate(confirmedView)
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("response lost"))

    await expect(request).resolves.toBeUndefined()
    expect(
      useDesktopSessionStore.getState().sessionRuntimes["session-1"]?.pendingPromptSubmissions[
        inputId
      ]
    ).toMatchObject({ phase: "accepted" })
  })

  it("keeps a background session failure out of the active session error scope", async () => {
    let rejectSend!: (error: Error) => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-old" })

    const request = useDesktopSessionStore.getState().sendMessage("old request")
    useDesktopSessionStore.setState({ activeSessionId: "session-new" })
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("old request failed"))

    await expect(request).rejects.toThrow("old request failed")
    expect(
      Object.values(
        useDesktopSessionStore.getState().sessionRuntimes["session-old"]
          ?.pendingPromptSubmissions ?? {}
      )
    ).toContainEqual(expect.objectContaining({ phase: "failed", error: "old request failed" }))
    expect(useDesktopSessionStore.getState().sessionRuntimes["session-new"]).toBeUndefined()
  })
})
