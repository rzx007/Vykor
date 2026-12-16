import { sendOrdinaryFixtureMessage, stubOrdinaryPromptWindow } from "./store-test-fixtures"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ordinarySessionView as emptySessionView, resetDesktopSessionStore } from "./store-test-fixtures"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "./store"
import { createActivityState } from "./activity-state"
import { sidebarQuery, type SidebarConnection } from "./sidebar-query"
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
  it("shares one direct scheduled activity stream until the final bridge detaches", async () => {
    const document = new AbortController()
    const activity = vi.fn(async function* ({ signal }: { signal: AbortSignal }) {
      yield { libraryID: "scheduled-library", cursor: 2, delivery: "baseline" as const, runs: [] }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    })
    const connection = vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue({
      signal: document.signal, platform: { schedule: { activity } },
      library: async () => "scheduled-library",
      observeActivity: async function* () {},
    } as unknown as SidebarConnection)
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        sessions: {
          onDaemonStatusChanged: () => () => undefined,
          onDataDirectoryChanged: () => () => undefined,
          onConnectionClosed: () => () => undefined,
        },
      },
    })
    useDesktopSessionStore.setState({ activity: createActivityState() })
    const first = attachDesktopSessionEvents()
    const second = attachDesktopSessionEvents()
    try {
      await vi.waitFor(() => {
        expect(activity).toHaveBeenCalledOnce()
        expect(useDesktopSessionStore.getState().activity.scheduledCursor).toBe(2)
      })
      const { signal } = activity.mock.calls[0]![0]
      first()
      expect(signal.aborted).toBe(false)
      second()
      expect(signal.aborted).toBe(true)
    } finally {
      first()
      second()
      connection.mockRestore()
    }
  })

  it("shares daemon listeners until final cleanup without subscribing to upload IPC", () => {
    const unsubscribeDaemon = vi.fn()
    const onDaemonStatusChanged = vi.fn(() => unsubscribeDaemon)
    const onUploadEvent = vi.fn()
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        sessions: { onDaemonStatusChanged, onDataDirectoryChanged: () => () => {}, onConnectionClosed: () => () => {} },
        attachments: { onUploadEvent },
      },
    })
    const first = attachDesktopSessionEvents()
    const second = attachDesktopSessionEvents()
    expect(onDaemonStatusChanged).toHaveBeenCalledOnce()
    expect(onUploadEvent).not.toHaveBeenCalled()
    first()
    first()
    expect(unsubscribeDaemon).not.toHaveBeenCalled()
    second()
    expect(unsubscribeDaemon).toHaveBeenCalledOnce()
    attachDesktopSessionEvents()()
    expect(onDaemonStatusChanged).toHaveBeenCalledTimes(2)
    expect(onUploadEvent).not.toHaveBeenCalled()
  })
})
describe("desktop session store integration races", () => {
  it("queues a rapid second send before the first SSE confirmation", async () => {
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    await sendOrdinaryFixtureMessage("first")
    await sendOrdinaryFixtureMessage("second")

    const [firstCall, secondCall] = sendPrompt.mock.calls
    const submissions =
      useDesktopSessionStore.getState().sessionRuntimes["session-1"]?.pendingPromptSubmissions
    expect(submissions?.[firstCall![0].id]).toMatchObject({ placement: "transcript" })
    expect(submissions?.[secondCall![0].id]).toMatchObject({ placement: "queue" })
  })

  it("keeps an SSE-confirmed send successful when its SDK response arrives as an error", async () => {
    let rejectSend!: (error: Error) => void
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = sendOrdinaryFixtureMessage("confirmed")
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
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-old" })

    const request = sendOrdinaryFixtureMessage("old request")
    useDesktopSessionStore.setState({ activeSessionId: "session-new" })
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("old request failed"))

    await expect(request).rejects.toThrow("暂时无法确认消息是否送达，请重试")
    expect(
      Object.values(
        useDesktopSessionStore.getState().sessionRuntimes["session-old"]
          ?.pendingPromptSubmissions ?? {}
      )
    ).toContainEqual(expect.objectContaining({ phase: "failed", error: "暂时无法确认消息是否送达，请重试。" }))
    expect(useDesktopSessionStore.getState().sessionRuntimes["session-new"]).toBeUndefined()
  })
})
