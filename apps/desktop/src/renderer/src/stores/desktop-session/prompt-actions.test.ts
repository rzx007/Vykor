import { sendOrdinaryFixtureMessage, stubOrdinaryPromptWindow } from "./store-test-fixtures"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopSessionView, SendDesktopPromptInput } from "@shared/session-types"
import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import { createEmptySessionRuntime } from "./operation-state"
import { createQueuedPromptActions } from "./queued-prompt-actions"
import { ordinarySessionView as emptySessionView, resetDesktopSessionStore, sessionRuntime } from "./store-test-fixtures"
import { useDesktopSessionStore } from "./store"
import {
  selectActiveSessionQueuedPromptActions,
  selectSessionInterrupting,
  selectSessionSending,
} from "./selectors"
import type { DesktopSessionRuntime } from "./types"
import { composerDocument, emptyComposerDocument } from "./composer-document"
import { readPersistedActiveSessionId, writePersistedActiveSessionId } from "./persistence"
import { sidebarQuery } from "./sidebar-query"

function viewContainingInput(
  sessionId: string,
  inputId: string,
  cursor: number
): DesktopSessionView {
  return {
    libraryID: "fixture-library",
    cursor,
    syncStatus: "connected",
    session: {
      id: sessionId,
      cwd: "D:\\repo",
      title: "test",
      model: "test-model",
      status: "idle",
      metadata: {},
      createdAt: 1,
      updatedAt: cursor,
    },
    inputs: [
      {
        id: inputId,
        sessionId,
        seq: 1,
        delivery: "queue",
        content: "confirmed",
        items: [{ type: "text", text: "confirmed" }],
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ],
    messages: [],
    parts: [],
    runs: [],
    tasks: [],
    permissions: [],
  }
}

function viewWithActiveRun(sessionId: string, runId: string, cursor = 1): DesktopSessionView {
  const view = emptySessionView(sessionId, cursor)
  return {
    ...view,
    session: { ...view.session, status: "running" },
    runs: [
      { id: runId, sessionId, status: "running", metadata: {}, createdAt: 1, updatedAt: cursor },
    ],
  }
}

function viewWithPermission(sessionId: string, id: string): DesktopSessionView {
  const view = viewWithActiveRun(sessionId, "run")
  view.permissions = [{
    id, sessionId, runId: "run", toolName: "AskUser", payload: {}, status: "pending", createdAt: 1, updatedAt: 1,
  }]
  return view
}

describe("prompt actions session runtime", () => {
  beforeEach(() => {
    resetDesktopSessionStore()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    { metadata: { hostPrivate: true }, toolName: "AskUser", answer: "yes" },
    { metadata: { pluginAppAction: "action" }, toolName: "AskUser", answer: "yes" },
    { metadata: {}, toolName: "McpConfigure", answer: undefined },
    { metadata: {}, toolName: "BrowserDeveloper", answer: undefined },
  ])("answers a managed Run approval for $toolName through the existing SDK", async ({ metadata, toolName, answer }) => {
    const replyComputerPermission = vi.fn()
    const replyPermission = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { sessions: { replyComputerPermission, replyPermission } } })
    const view = viewWithPermission("main", "question")
    view.runs[0]!.metadata = metadata
    view.permissions[0]!.toolName = toolName
    useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: view })
    await useDesktopSessionStore.getState().replyPermission("question", "approved", "once", answer)
    expect(replyPermission).toHaveBeenCalledExactlyOnceWith({
      permissionId: "question", status: "approved", decision: "once", ...(answer && { answer }),
    })
    expect(replyComputerPermission).not.toHaveBeenCalled()
  })

  it("keeps actual Computer authorization on Main", async () => {
    const replyComputerPermission = vi.fn(async () => undefined)
    const replyPermission = vi.fn()
    stubOrdinaryPromptWindow({ desktop: { sessions: { replyComputerPermission, replyPermission } } })
    const view = viewWithPermission("main", "question")
    Object.assign(view.permissions[0]!, { toolName: "Computer", payload: { computerApproval: true } })
    useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: view })
    await useDesktopSessionStore.getState().replyPermission("question", "approved")
    expect(replyComputerPermission).toHaveBeenCalledExactlyOnceWith({
      sessionId: "main", permissionId: "question", status: "approved",
    })
    expect(replyPermission).not.toHaveBeenCalled()
  })

  it("rechecks the original decision after a lost reply before another click can send", async () => {
    const replyPermission = vi.fn(async () => { throw new Error("response lost") })
    stubOrdinaryPromptWindow({ desktop: { sessions: { replyPermission } } })
    const view = viewWithPermission("main", "question")
    const connection = sidebarQuery.connection!
    const read = vi.spyOn(connection, "readPermission").mockResolvedValue({ ...view.permissions[0]!, status: "approved" })
    vi.spyOn(connection, "library").mockResolvedValue("fixture-library")
    useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: view })
    const actions = useDesktopSessionStore.getState()
    await actions.replyPermission("question", "approved")
    expect(read).not.toHaveBeenCalled()
    await actions.replyPermission("question", "denied")
    expect(read).toHaveBeenCalledOnce()
    expect(replyPermission).toHaveBeenCalledOnce()
  })

  it.each(["full_access", "ask"] as const)("binds a main-chat follow-up in %s mode to its selected Run", async (mode) => {
    const sendPrompt = vi.fn(async (_input: SendDesktopPromptInput) => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "main",
      sessionView: viewWithActiveRun("main", "active-run"),
      selectedPermissionMode: mode,
    })

    await sendOrdinaryFixtureMessage("follow-up", {
      delivery: "steer", expectedActiveRunId: "active-run",
    })

    const request = sendPrompt.mock.calls[0]![0]
    expect(request).toMatchObject({ sessionId: "main", delivery: "steer", expectedActiveRunId: "active-run" })
    expect(sessionRuntime("main").pendingPromptSubmissions[request.id]).toMatchObject({
      phase: "accepted", placement: mode === "full_access" ? "transcript" : "queue",
    })
  })

  it.each([String.raw`安装 D:\Downloads\example.zip`, "安装这个技能"])(
    "sends the explicit install request through ordinary chat with Windows computer actions enabled: %s",
    async (content) => {
      const getSettings = vi.fn(async () => ({ enabled: true }))
      const sendPrompt = vi.fn(async (_input: SendDesktopPromptInput) => undefined)
      const nativePrompt = vi.fn(async () => undefined)
      stubOrdinaryPromptWindow({ desktop: { computer: { getSettings }, sessions: { sendPrompt } } })
      window.desktop.sessions.sendPrompt = nativePrompt
      vi.spyOn(sidebarQuery.connection!, "library").mockResolvedValue("fixture-library")
      useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: emptySessionView("main") })

      await sendOrdinaryFixtureMessage(content, content === "安装这个技能" ? {
        attachments: [{ ...readyAttachment("zip-draft", "zip-asset"), displayName: "example.zip",
          declaredMediaType: "application/zip", mediaType: "application/zip" }],
      } : undefined)

      expect(nativePrompt).not.toHaveBeenCalled()
      expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: "main",
        items: [{ type: "text", text: content }],
      }))
    }
  )

  it.each(["accepted", "rejected"])("does not recreate a destroyed runtime when a pending send is later %s", async (result) => {
    let finish!: () => void
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt: () => new Promise<void>((resolve, reject) => {
      finish = () => result === "accepted" ? resolve() : reject(new Error("Session deleted"))
    }) } } })
    const view = emptySessionView("temporary")
    const document = composerDocument([{ type: "text", text: "in flight" }])
    useDesktopSessionStore.setState({
      activeSessionId: "main",
      sessionView: emptySessionView("main"),
      composerDraftsByScope: { "session:temporary": { document, attachments: [] } },
    })
    const request = sendOrdinaryFixtureMessage("in flight", { document, target: { sessionId: "temporary", view } })
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionRuntimes.temporary).toBeDefined())
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
    // Confirmed destruction removes the cache and draft; late replies must not recreate them.
    useDesktopSessionStore.setState({ sessionRuntimes: {}, composerDraftsByScope: {} })
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
    finish()
    if (result === "rejected") await expect(request).rejects.toThrow("暂时无法确认消息是否送达，请重试")
    else await request
    expect(useDesktopSessionStore.getState().sessionRuntimes.temporary).toBeUndefined()
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:temporary"]).toBeUndefined()
    expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
  })

  it.each([
    ["interrupt", "accepted"], ["interrupt", "rejected"],
    ["permission", "accepted"], ["permission", "rejected"],
  ])("does not recreate a destroyed runtime after a late %s %s reply", async (operation, result) => {
    let finish!: () => void
    const delayed = () => new Promise<void>((resolve, reject) => {
      finish = () => result === "accepted" ? resolve() : reject(new Error("Session deleted"))
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt: delayed, replyPermission: delayed } } })
    useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: emptySessionView("main") })
    const actions = useDesktopSessionStore.getState()
    const view = viewWithPermission("temporary", "permission-1")
    const request = operation === "interrupt"
      ? actions.interrupt({ sessionId: "temporary", view })
      : actions.replyPermission("permission-1", "approved", "once", undefined, "temporary", { view })
    useDesktopSessionStore.setState({ sessionRuntimes: {} })
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
    finish()
    await request
    expect(useDesktopSessionStore.getState().sessionRuntimes.temporary).toBeUndefined()
    expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
  })

  it("preserves a failed plugin draft and retries the same structured submission", async () => {
    const received: SendDesktopPromptInput[] = []
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { checkPromptAccepted: vi.fn().mockResolvedValue(false), sendPrompt: async (input: SendDesktopPromptInput) => {
      received.push(input)
      if (received.length === 1) throw new Error("session_plugin_capability_unavailable")
    } } } })
    const document = composerDocument([
      { type: "capability", kind: "plugin", pluginId: "dev.quality", displayName: "Quality" },
      { type: "text", text: " review" },
    ])
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      composerDraftsByScope: { "session:session-1": { document, attachments: [] } },
    })
    await expect(sendOrdinaryFixtureMessage("@Quality review", { document })).rejects.toThrow("暂时无法确认消息是否送达，请重试")
    expect(received[0].items).toEqual([
      { type: "capability", kind: "plugin", pluginId: "dev.quality", displayName: "Quality" },
      { type: "text", text: " review" },
    ])
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:session-1"]?.document).toEqual(document)
    expect(onlyPendingPromptSubmission()).toMatchObject({ content: "@Quality review", phase: "failed", items: document.items })
    await sendOrdinaryFixtureMessage("@Quality review", { document })
    expect(received[1]).toEqual(received[0])
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:session-1"]?.document).toEqual(emptyComposerDocument)
  })

  it("keeps the session runtime pending until SSE confirms the submitted input", async () => {
    let resolveSend!: () => void
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: null,
      sessionRuntimes: { "session-1": createEmptySessionRuntime() },
    })

    const request = sendOrdinaryFixtureMessage("pending")
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled())
    const inputId = sendPrompt.mock.calls[0]![0].id
    useDesktopSessionStore.getState().applySessionUpdate({
      ...viewContainingInput("session-1", inputId, 1),
      inputs: [],
    })

    expect(useDesktopSessionStore.getState().sessionRuntimes["session-1"]).toMatchObject({
      operations: {
        [inputId]: expect.objectContaining({ phase: "pending" }),
      },
      pendingPromptSubmissions: {
        [inputId]: expect.objectContaining({ phase: "submitting", content: "pending" }),
      },
    })

    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request
  })

  it("sends an attachment-only snapshot in ready-card order", async () => {
    const sendPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })
    const attachments = [
      readyAttachment("draft-b", "asset-b"),
      readyAttachment("draft-a", "asset-a"),
    ]

    await sendOrdinaryFixtureMessage("", { attachments })

    expect(sendPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: "session-1",
      items: [],
      attachments: [
        { assetId: "asset-b", intent: "auto", displayName: "asset-b.png" },
        { assetId: "asset-a", intent: "auto", displayName: "asset-a.png" },
      ],
    })
    expect(onlyPendingPromptSubmission()).toMatchObject({
      items: [],
      attachments: [
        { assetId: "asset-b", mediaType: "image/png", sizeBytes: 100 },
        { assetId: "asset-a", mediaType: "image/png", sizeBytes: 100 },
      ],
    })
  })

  it("does not send while any attachment is not ready", async () => {
    const sendPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })
    const uploading = { ...readyAttachment("draft-a", "asset-a"), status: "uploading" as const }

    await sendOrdinaryFixtureMessage("describe this", {
      attachments: [uploading],
    })

    expect(sendPrompt).not.toHaveBeenCalled()
  })

  it("removes only the submitted attachment cards after acceptance", async () => {
    let resolveSend!: () => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    const submitted = readyAttachment("draft-submitted", "asset-submitted")
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      composerDraftsByScope: {
        "session:session-1": { document: emptyComposerDocument, attachments: [submitted] },
      },
    })

    const request = sendOrdinaryFixtureMessage("", {
      attachments: [submitted],
    })
    const addedLater = readyAttachment("draft-later", "asset-later")
    useDesktopSessionStore.setState((state) => ({
      composerDraftsByScope: {
        ...state.composerDraftsByScope,
        "session:session-1": {
          document: emptyComposerDocument,
          attachments: [submitted, addedLater],
        },
      },
    }))
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request

    expect(
      useDesktopSessionStore.getState().composerDraftsByScope["session:session-1"]?.attachments
    ).toEqual([addedLater])
  })

  it("keeps ready attachment cards when sending fails", async () => {
    const sendPrompt = vi.fn<(input: SendDesktopPromptInput) => Promise<void>>(async () => {
      throw new Error("offline")
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    const attachment = readyAttachment("draft-a", "asset-a")
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      composerDraftsByScope: {
        "session:session-1": { document: emptyComposerDocument, attachments: [attachment] },
      },
    })

    await expect(
      sendOrdinaryFixtureMessage("", { attachments: [attachment] })
    ).rejects.toThrow("暂时无法确认消息是否送达，请重试")

    expect(
      useDesktopSessionStore.getState().composerDraftsByScope["session:session-1"]?.attachments
    ).toEqual([attachment])
  })

  it("does not reuse a failed input id for a different ordered attachment snapshot", async () => {
    const sendPrompt = vi.fn<(input: SendDesktopPromptInput) => Promise<void>>(async () => {
      throw new Error("offline")
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })
    const first = readyAttachment("draft-a", "asset-a")
    const second = readyAttachment("draft-b", "asset-b")

    await expect(
      sendOrdinaryFixtureMessage("same text", { attachments: [first] })
    ).rejects.toThrow("暂时无法确认消息是否送达，请重试")
    await expect(
      sendOrdinaryFixtureMessage("same text", { attachments: [second] })
    ).rejects.toThrow("暂时无法确认消息是否送达，请重试")

    expect(sendPrompt.mock.calls[0]?.[0].id).not.toBe(sendPrompt.mock.calls[1]?.[0].id)
  })

  it("submits a selected skill as an ordered item and keeps attachments", async () => {
    const sendPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })
    const document = composerDocument([
      { type: "text", text: "review " },
      { type: "skill", name: "review", path: "D:/skills/review/SKILL.md", displayName: "Review" },
      { type: "text", text: "this" },
    ])

    await sendOrdinaryFixtureMessage("", {
      document,
      attachments: [readyAttachment("draft-a", "asset-a")],
    })

    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        items: document.items,
        attachments: [{ assetId: "asset-a", intent: "auto", displayName: "asset-a.png" }],
      })
    )
  })

  it("submits a selected skill even when it has no task text", async () => {
    const sendPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })
    const document = composerDocument([
      { type: "skill", name: "archify", path: "D:/skills/archify/SKILL.md", displayName: "Archify" },
    ])

    await sendOrdinaryFixtureMessage("", { document })

    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ items: document.items })
    )
  })

  it("cleans an acknowledged send after its session loses the primary stream", async () => {
    let resolveOld!: () => void
    let resolveNew!: () => void
    const sendPrompt = vi.fn(
      ({ items }: { items: Array<{ type: string; text?: string }> }) =>
        new Promise<void>((resolve) => {
          if (items[0]?.text === "old") resolveOld = resolve
          else resolveNew = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-old",
      sessionView: null,
      sessionRuntimes: {
        "session-old": createEmptySessionRuntime(),
        "session-new": createEmptySessionRuntime(),
      },
    })

    const oldRequest = sendOrdinaryFixtureMessage("old")
    useDesktopSessionStore.setState({ activeSessionId: "session-new" })
    const newRequest = sendOrdinaryFixtureMessage("new")

    await vi.waitFor(() => expect(resolveOld).toBeTypeOf("function"))
    resolveOld()
    await oldRequest

    const runtimes = useDesktopSessionStore.getState().sessionRuntimes
    expect(runtimes["session-old"]!.operations).toEqual({})
    expect(runtimes["session-old"]!.pendingPromptSubmissions).toEqual({})
    expect(Object.values(runtimes["session-new"]!.operations)).toHaveLength(1)

    await vi.waitFor(() => expect(resolveNew).toBeTypeOf("function"))
    resolveNew()
    await newRequest
  })

  it("does not submit a second reply while the same permission is pending", async () => {
    let resolveReply!: () => void
    const replyPermission = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveReply = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { replyPermission } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: viewWithPermission("session-1", "permission-1") })

    const firstReply = useDesktopSessionStore.getState().replyPermission("permission-1", "approved")
    const secondReply = useDesktopSessionStore.getState().replyPermission("permission-1", "denied")

    expect(replyPermission).toHaveBeenCalledOnce()
    expect(replyPermission).toHaveBeenCalledWith({
      permissionId: "permission-1",
      status: "approved",
      decision: "once",
    })

    resolveReply()
    await Promise.all([firstReply, secondReply])
  })

  it("treats an SSE-confirmed input as success when its SDK request rejects later", async () => {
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
      sessionView: null,
      sessionRuntimes: { "session-1": createEmptySessionRuntime() },
    })

    const request = sendOrdinaryFixtureMessage("confirmed")
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled())
    const inputId = sendPrompt.mock.calls[0]![0].id
    useDesktopSessionStore
      .getState()
      .applySessionUpdate(viewContainingInput("session-1", inputId, 1))

    expect(useDesktopSessionStore.getState().sessionRuntimes["session-1"]).toMatchObject({
      operations: {},
      pendingPromptSubmissions: {},
    })
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("response lost"))

    await expect(request).resolves.toBeUndefined()
    const runtime = useDesktopSessionStore.getState().sessionRuntimes["session-1"]!
    expect(runtime.pendingPromptSubmissions[inputId]).toMatchObject({ phase: "accepted" })
    expect(runtime.operations).toEqual({})
  })

  it("reconciles a queued action and its stable operation key when SSE reaches its run", async () => {
    let rejectPromote!: (error: Error) => void
    const promoteQueuedPrompt = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPromote = reject
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: null,
      sessionRuntimes: { "session-1": createEmptySessionRuntime() },
    })

    const request = useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-1", "run-1", "run-active")
    useDesktopSessionStore.getState().applySessionUpdate({
      ...viewContainingInput("session-1", "input-1", 1),
      runs: [
        {
          id: "run-1",
          sessionId: "session-1",
          inputId: "input-1",
          status: "interrupted",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    const runtime = useDesktopSessionStore.getState().sessionRuntimes["session-1"]!
    expect(runtime.queuedPromptActions).toEqual({})
    expect(runtime.operations).toEqual({})
    expect(createQueuedPromptActions).toBeTypeOf("function")

    rejectPromote(new Error("response lost"))
    await expect(request).resolves.toBeUndefined()
  })

  it("does not surface a late interrupt failure after SSE confirms the targeted run", async () => {
    let rejectInterrupt!: (error: Error) => void
    const interrupt = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInterrupt = reject
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: {
        ...viewContainingInput("session-1", "input-1", 1),
        runs: [
          {
            id: "run-1",
            sessionId: "session-1",
            inputId: "input-1",
            status: "running",
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
      sessionRuntimes: { "session-1": createEmptySessionRuntime() },
    })

    const request = useDesktopSessionStore.getState().interrupt()
    useDesktopSessionStore.getState().applySessionUpdate({
      ...viewContainingInput("session-1", "input-1", 2),
      runs: [
        {
          id: "run-1",
          sessionId: "session-1",
          inputId: "input-1",
          status: "interrupted",
          metadata: {},
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })
    rejectInterrupt(new Error("response lost"))
    await expect(request).resolves.toBeUndefined()

    expect(useDesktopSessionStore.getState().sessionRuntimes["session-1"]!.operations).toEqual({})
  })

  it("sends a stop only once for a run while it is waiting for confirmation", async () => {
    let resolveInterrupt!: () => void
    const interrupt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInterrupt = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: viewWithActiveRun("session-1", "run-1"),
    })

    const request = useDesktopSessionStore.getState().interrupt()
    void useDesktopSessionStore.getState().interrupt()
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(Object.values(sessionRuntime("session-1").operations)).toHaveLength(1)

    resolveInterrupt()
    await request
    expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(true)
    await useDesktopSessionStore.getState().interrupt()
    expect(interrupt).toHaveBeenCalledTimes(1)
  })

  it("keeps stopping after the RPC succeeds until the targeted run is terminal", async () => {
    const interrupt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    const view = viewWithActiveRun("session-1", "run-1")
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: view })

    await useDesktopSessionStore.getState().interrupt()
    expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(true)
    useDesktopSessionStore.getState().applySessionUpdate({ ...view, cursor: 2 })
    expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(true)
    useDesktopSessionStore.getState().applySessionUpdate({
      ...view,
      cursor: 3,
      runs: [{ ...view.runs[0]!, status: "interrupted", updatedAt: 3 }],
    })
    expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(false)
  })

  it.each(["accepted", "rejected"] as const)(
    "keeps a new run's stop pending after the previous stop's late %s reply",
    async (result) => {
      let finishPrevious!: () => void
      let resolveNext!: () => void
      const interrupt = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              finishPrevious = () =>
                result === "accepted" ? resolve() : reject(new Error("old response lost"))
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveNext = resolve
            })
        )
      stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
      const oldView = viewWithActiveRun("session-1", "run-old")
      useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: oldView })
      const previous = useDesktopSessionStore.getState().interrupt()
      const nextView = viewWithActiveRun("session-1", "run-new", 2)
      useDesktopSessionStore.getState().applySessionUpdate({
        ...nextView,
        runs: [{ ...oldView.runs[0]!, status: "interrupted", updatedAt: 2 }, ...nextView.runs],
      })
      const next = useDesktopSessionStore.getState().interrupt()
      expect(interrupt.mock.calls.map(([input]) => input)).toEqual([
        { sessionId: "session-1", expectedRunId: "run-old" },
        { sessionId: "session-1", expectedRunId: "run-new" },
      ])

      useDesktopSessionStore.setState({
        activeSessionId: "session-other",
        sessionView: emptySessionView("session-other"),
      })
      finishPrevious()
      await previous
      expect(Object.values(sessionRuntime("session-1").operations)).toEqual([
        expect.objectContaining({ kind: "interrupt-run", target: "run-new", phase: "pending" }),
      ])
      expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-other")).toBe(
        false
      )
      resolveNext()
      await next
      expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(true)
    }
  )

  it("allows retrying a failed stop and clears its previous error", async () => {
    const interrupt = vi
      .fn()
      .mockRejectedValueOnce(new Error("stop unavailable"))
      .mockResolvedValueOnce(undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: viewWithActiveRun("session-1", "run-1"),
    })

    await useDesktopSessionStore.getState().interrupt()
    expect(selectSessionInterrupting(useDesktopSessionStore.getState(), "session-1")).toBe(false)
    expect(Object.values(sessionRuntime("session-1").operations)).toEqual([
      expect.objectContaining({ phase: "failed", error: "stop unavailable" }),
    ])
    await useDesktopSessionStore.getState().interrupt()
    expect(interrupt).toHaveBeenCalledTimes(2)
    expect(Object.values(sessionRuntime("session-1").operations)).toEqual([
      expect.objectContaining({ target: "run-1", phase: "pending" }),
    ])
    expect(Object.values(sessionRuntime("session-1").operations)[0]!.error).toBeUndefined()
  })

  it("keeps stop local when there is neither a verified Run nor a pending native request", async () => {
    const interrupt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    await useDesktopSessionStore.getState().interrupt()
    expect(interrupt).not.toHaveBeenCalled()
    expect(sessionRuntime("session-1").operations).toEqual({})
  })
})
function onlyPendingPromptSubmission(
  sessionId?: string
): DesktopSessionRuntime["pendingPromptSubmissions"][string] {
  const currentSessionId = sessionId ?? useDesktopSessionStore.getState().activeSessionId
  const submissions = Object.values(
    currentSessionId
      ? (
          useDesktopSessionStore.getState().sessionRuntimes[currentSessionId] ??
          createEmptySessionRuntime()
        ).pendingPromptSubmissions
      : {}
  )
  expect(submissions).toHaveLength(1)
  return submissions[0]!
}

function readyAttachment(draftId: string, assetId: string): DesktopAttachmentDraft {
  return {
    draftId,
    taskId: `task-${draftId}`,
    displayName: `${assetId}.png`,
    declaredMediaType: "image/png",
    mediaType: "image/png",
    sizeBytes: 100,
    status: "ready",
    bytesUploaded: 100,
    progress: 1,
    assetId,
  }
}

function inputAttachment(
  id: string,
  assetId: string,
  seq: number,
  displayName: string
): DesktopSessionView["inputs"][number]["attachments"][number] {
  return {
    id,
    sessionId: "session-1",
    inputId: "input-1",
    assetId,
    seq,
    intent: "auto",
    displayName,
    mediaType: displayName.endsWith(".png") ? "image/png" : "application/pdf",
    sizeBytes: 10,
    metadata: {},
    createdAt: 1,
  }
}

describe("prompt actions with an explicit ordinary session target", () => {
  beforeEach(() => {
    resetDesktopSessionStore()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends ordered context, skill, plugin and attachments to B while A keeps running", async () => {
    const received: SendDesktopPromptInput[] = []
    let resolveSend!: () => void
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt: (input: SendDesktopPromptInput) => {
      received.push(input)
      return new Promise<void>((resolve) => { resolveSend = resolve })
    } } } })
    const primary = emptySessionView("session-a", 5)
    primary.session.status = "running"
    primary.runs = [{ id: "run-a", sessionId: "session-a", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 }]
    const document = composerDocument([
      { type: "skill", name: "review", path: "D:/skills/review/SKILL.md" },
      { type: "capability", kind: "plugin", pluginId: "dev.quality", displayName: "Quality" },
      { type: "text", text: " review" },
    ])
    const primaryDocument = composerDocument([{ type: "text", text: "A draft" }])
    const attachment = readyAttachment("draft-b", "asset-b")
    useDesktopSessionStore.setState({
      activeSessionId: "session-a",
      sessionView: primary,
      composerDraftsByScope: {
        "session:session-a": { document: primaryDocument, attachments: [] },
        "session:session-b": { document, attachments: [attachment] },
      },
    })

    const request = sendOrdinaryFixtureMessage("", {
      target: { sessionId: "session-b", view: emptySessionView("session-b") },
      contextItems: [{ type: "text", text: "[main context]\n" }],
      document,
      attachments: [attachment],
    })

    await vi.waitFor(() => expect(received.length).toBeGreaterThan(0))
    expect(received).toEqual([{
      id: expect.any(String),
      sessionId: "session-b",
      items: [
        { type: "text", text: "[main context]\n" },
        { type: "skill", name: "review", path: "D:/skills/review/SKILL.md" },
        { type: "capability", kind: "plugin", pluginId: "dev.quality", displayName: "Quality" },
        { type: "text", text: " review" },
      ],
      attachments: [{ assetId: "asset-b", intent: "auto", displayName: "asset-b.png" }],
    }])
    expect(onlyPendingPromptSubmission("session-b")).toMatchObject({
      content: "[main context]\n$review@Quality review",
      items: received[0]!.items,
      phase: "submitting",
      placement: "transcript",
    })
    expect(sessionRuntime("session-a")).toEqual(createEmptySessionRuntime())
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request
    const state = useDesktopSessionStore.getState()
    expect(state.activeSessionId).toBe("session-a")
    expect(state.sessionView).toBe(primary)
    expect(state.composerDraftsByScope["session:session-a"]?.document).toEqual(primaryDocument)
    expect(state.composerDraftsByScope["session:session-b"]).toEqual({
      document: emptyComposerDocument,
      attachments: [],
    })
  })

  it("uses B's visible run to place its submission in the queue", async () => {
    let resolveSend!: () => void
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt: () =>
      new Promise<void>((resolve) => { resolveSend = resolve })
    } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-a", sessionView: emptySessionView("session-a") })
    const targetView = emptySessionView("session-b")
    targetView.session.status = "running"
    const request = sendOrdinaryFixtureMessage("queued B", {
      target: { sessionId: "session-b", view: targetView },
    })
    await vi.waitFor(() => expect(onlyPendingPromptSubmission("session-b")).toMatchObject({ placement: "queue" }))
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request
  })

  it("reuses B's failed structured input id with the same automatic context", async () => {
    const received: SendDesktopPromptInput[] = []
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { checkPromptAccepted: vi.fn().mockResolvedValue(false), sendPrompt: async (input: SendDesktopPromptInput) => {
      received.push(input)
      if (received.length === 1) throw new Error("offline")
    } } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-a" })
    const options = {
      target: { sessionId: "session-b", view: null },
      contextItems: [{ type: "text" as const, text: "context\n" }],
      document: composerDocument([{ type: "skill", name: "review", path: "D:/skills/review/SKILL.md" }]),
    }
    await expect(sendOrdinaryFixtureMessage("", options)).rejects.toThrow("暂时无法确认消息是否送达，请重试")
    expect(onlyPendingPromptSubmission("session-b")).toMatchObject({
      content: "context\n$review", phase: "failed",
      items: [{ type: "text", text: "context\n" }, { type: "skill", name: "review", path: "D:/skills/review/SKILL.md" }],
    })
    await sendOrdinaryFixtureMessage("", options)
    expect(received[1]).toEqual(received[0])
    expect(sessionRuntime("session-a")).toEqual(createEmptySessionRuntime())
    expect(sessionRuntime("session-b").pendingPromptSubmissions).toEqual({})
  })

  it("preserves B's later draft edit when its earlier context-backed send succeeds", async () => {
    let resolveSend!: () => void
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt: () =>
      new Promise<void>((resolve) => { resolveSend = resolve })
    } } })
    const document = composerDocument([{ type: "text", text: "old B draft" }])
    useDesktopSessionStore.setState({
      activeSessionId: "session-a",
      composerDraftsByScope: { "session:session-b": { document, attachments: [] } },
    })
    const request = sendOrdinaryFixtureMessage("", {
      target: { sessionId: "session-b", view: null }, document,
      contextItems: [{ type: "text", text: "context\n" }],
    })
    const nextDocument = composerDocument([{ type: "text", text: "new B draft" }])
    useDesktopSessionStore.getState().setComposerDraftDocument("session:session-b", nextDocument)
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:session-b"]?.document).toEqual(nextDocument)
    expect(sessionRuntime("session-a")).toEqual(createEmptySessionRuntime())
  })

  it("accepts B's auxiliary input confirmation before a lost response without retry or failure", async () => {
    const received: SendDesktopPromptInput[] = []
    let rejectSend!: (error: Error) => void
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt: (input: SendDesktopPromptInput) => {
      received.push(input)
      return new Promise<void>((_resolve, reject) => { rejectSend = reject })
    } } } })
    const primary = emptySessionView("session-a", 5)
    const document = composerDocument([{ type: "text", text: "B draft" }])
    useDesktopSessionStore.setState({
      activeSessionId: "session-a", sessionView: primary,
      composerDraftsByScope: { "session:session-b": { document, attachments: [] } },
    })
    const request = sendOrdinaryFixtureMessage("", {
      target: { sessionId: "session-b", view: null }, document,
    })
    await vi.waitFor(() => expect(received.length).toBeGreaterThan(0))
    const inputId = received[0]!.id
    useDesktopSessionStore.getState().applySessionUpdate(viewContainingInput("session-b", inputId, 1))
    expect(sessionRuntime("session-b").operations).toEqual({})
    expect(sessionRuntime("session-b").pendingPromptSubmissions[inputId]).toMatchObject({ phase: "accepted" })
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("response lost"))
    await expect(request).resolves.toBeUndefined()
    expect(received).toHaveLength(1)
    expect(sessionRuntime("session-b").pendingPromptSubmissions).toEqual({})
    expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:session-b"]?.document).toEqual(emptyComposerDocument)
  })

  it("reconciles an auxiliary snapshot without changing A's selection, navigation or draft", () => {
    const saved = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => { saved.set(key, value) },
      removeItem: (key: string) => { saved.delete(key) },
    })
    writePersistedActiveSessionId("session-a")
    const primary = emptySessionView("session-a", 5)
    const primaryDocument = composerDocument([{ type: "text", text: "A draft" }])
    useDesktopSessionStore.setState({
      activeSessionId: "session-a", sessionView: primary,
      selectedModel: "A-model", selectedProvider: "A-provider", selectedEffort: "high", selectedPermissionMode: "ask",
      composerDraftsByScope: { "session:session-a": { document: primaryDocument, attachments: [] } },
      sessionRuntimes: { "session-b": {
        ...createEmptySessionRuntime(),
        operations: { "input-b": { id: "input-b", kind: "send-prompt", sessionId: "session-b", phase: "pending", startedAt: 1 } },
      } },
    })
    const auxiliary = viewContainingInput("session-b", "input-b", 1)
    auxiliary.session.status = "archived"
    useDesktopSessionStore.getState().applySessionUpdate(auxiliary)
    expect(sessionRuntime("session-b").operations).toEqual({})
    const state = useDesktopSessionStore.getState()
    expect(state).toMatchObject({
      activeSessionId: "session-a", sessionView: primary,
      selectedModel: "A-model", selectedProvider: "A-provider", selectedEffort: "high", selectedPermissionMode: "ask",
    })
    expect(state.composerDraftsByScope["session:session-a"]?.document).toEqual(primaryDocument)
    expect(readPersistedActiveSessionId()).toBe("session-a")
    useDesktopSessionStore.getState().applySessionUpdate(emptySessionView("session-a", 4))
    expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
  })

  it("stops B's clicked run and ignores a late failure after B confirms it stopped", async () => {
    let rejectInterrupt!: (error: Error) => void
    const interrupt = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectInterrupt = reject }))
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    const primary = emptySessionView("session-a")
    primary.session.status = "running"
    primary.runs = [{ id: "run-a", sessionId: "session-a", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 }]
    const targetView = emptySessionView("session-b")
    targetView.runs = [{ id: "run-b", sessionId: "session-b", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 }]
    useDesktopSessionStore.setState({ activeSessionId: "session-a", sessionView: primary })
    const request = useDesktopSessionStore.getState().interrupt({ sessionId: "session-b", view: targetView })
    expect(interrupt).toHaveBeenCalledWith({ sessionId: "session-b", expectedRunId: "run-b" })
    expect(Object.values(sessionRuntime("session-b").operations)).toEqual([
      expect.objectContaining({ kind: "interrupt-run", target: "run-b", phase: "pending" }),
    ])
    useDesktopSessionStore.getState().applySessionUpdate({
      ...targetView, cursor: 1, runs: [{ ...targetView.runs[0]!, status: "interrupted" }],
    })
    rejectInterrupt(new Error("response lost"))
    await request
    expect(sessionRuntime("session-b").operations).toEqual({})
    expect(sessionRuntime("session-a")).toEqual(createEmptySessionRuntime())
    expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
  })

  it("approves B's permission once and reconciles its auxiliary approval", async () => {
    let rejectReply!: (error: Error) => void
    const replyPermission = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectReply = reject }))
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { replyPermission } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-a" })
    const target = { view: viewWithPermission("session-b", "permission-b") }
    const request = useDesktopSessionStore.getState().replyPermission("permission-b", "approved", "once", "yes", "session-b", target)
    await useDesktopSessionStore.getState().replyPermission("permission-b", "denied", "once", undefined, "session-b", target)
    expect(replyPermission).toHaveBeenCalledTimes(1)
    expect(replyPermission).toHaveBeenCalledWith({ permissionId: "permission-b", status: "approved", decision: "once", answer: "yes" })
    expect(sessionRuntime("session-b").operations["session-b:permission-b"]).toMatchObject({ phase: "pending", target: "permission-b" })
    const targetView = emptySessionView("session-b", 1)
    targetView.permissions = [{ id: "permission-b", sessionId: "session-b", toolName: "bash", payload: {}, status: "approved", createdAt: 1, updatedAt: 2 }]
    useDesktopSessionStore.getState().applySessionUpdate(targetView)
    rejectReply(new Error("response lost"))
    await request
    expect(sessionRuntime("session-b").operations).toEqual({})
    expect(sessionRuntime("session-a")).toEqual(createEmptySessionRuntime())
  })
})

describe("desktop session store prompt intent boundaries", () => {
  beforeEach(() => {
    resetDesktopSessionStore()
    useDesktopSessionStore.setState({
      activeSessionId: null,
      sessionView: null,
      newConversationRuntime: createEmptySessionRuntime(),
      sessionRuntimes: {},
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("keeps normal composer sends on sendPrompt after an interrupted run", async () => {
    const sendPrompt = vi.fn(async () => undefined)
    const editLatestPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { sendPrompt, editLatestPrompt } },
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: {
        cursor: 1,
        syncStatus: "connected",
        session: {
          id: "session-1",
          cwd: "D:\\repo",
          title: "test",
          model: "test-model",
          status: "idle",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
        inputs: [],
        messages: [],
        parts: [],
        runs: [
          {
            id: "interrupted-run",
            sessionId: "session-1",
            status: "interrupted",
            metadata: {},
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        tasks: [],
        permissions: [],
      },
    })

    await sendOrdinaryFixtureMessage("new request")

    expect(sendPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: "session-1",
      items: [{ type: "text", text: "new request" }],
      attachments: [],
    })
    expect(editLatestPrompt).not.toHaveBeenCalled()
  })

  it("does not let an old session request clear a newer session sending state", async () => {
    let resolveOld!: () => void
    let resolveNew!: () => void
    const sendPrompt = vi.fn(({ items }: { items: Array<{ type: string; text?: string }> }) => {
      return new Promise<void>((resolve) => {
        if (items[0]?.text === "old request") resolveOld = resolve
        else resolveNew = resolve
      })
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-old",
    })

    const oldRequest = sendOrdinaryFixtureMessage("old request")
    useDesktopSessionStore.setState({ activeSessionId: "session-new" })
    const newRequest = sendOrdinaryFixtureMessage("new request")

    await vi.waitFor(() => expect(resolveOld).toBeTypeOf("function"))
    resolveOld()
    await oldRequest
    expect(useDesktopSessionStore.getState().activeSessionId).toBe("session-new")
    expect(selectSessionSending(useDesktopSessionStore.getState(), "session-new")).toBe(true)

    await vi.waitFor(() => expect(resolveNew).toBeTypeOf("function"))
    resolveNew()
    await newRequest
    expect(selectSessionSending(useDesktopSessionStore.getState(), "session-new")).toBe(false)
  })

  it("keeps a successful submission visible until the session stream confirms it", async () => {
    let resolveSend!: () => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
    })

    const request = sendOrdinaryFixtureMessage("new request")

    await vi.waitFor(() => expect(onlyPendingPromptSubmission()).toMatchObject({
      sessionId: "session-1",
      items: [{ type: "text" as const, text: "new request" }],
      content: "new request",
      phase: "submitting",
      placement: "transcript",
    }))

    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request

    expect(onlyPendingPromptSubmission()).toMatchObject({
      sessionId: "session-1",
      items: [{ type: "text" as const, text: "new request" }],
      content: "new request",
      phase: "accepted",
      placement: "transcript",
    })
  })

  it("marks a submission as queued when another run is already active", async () => {
    let resolveSend!: () => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    const runningView = emptySessionView("session-1")
    runningView.session.status = "running"
    runningView.runs = [
      {
        id: "run-active",
        sessionId: "session-1",
        inputId: "input-active",
        status: "running",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: runningView,
    })

    const request = sendOrdinaryFixtureMessage("queued request")

    await vi.waitFor(() => expect(onlyPendingPromptSubmission()).toMatchObject({
      content: "queued request",
      phase: "submitting",
      placement: "queue",
    }))

    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await request
  })

  it("keeps multiple accepted submissions until each one is confirmed", async () => {
    const sendPrompt = vi.fn(async (input: { id: string; sessionId: string; content: string }) => {
      void input
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    await sendOrdinaryFixtureMessage("first request")
    await sendOrdinaryFixtureMessage("second request")

    const firstCall = sendPrompt.mock.calls[0]!
    const secondCall = sendPrompt.mock.calls[1]!
    expect(Object.values(sessionRuntime("session-1").pendingPromptSubmissions)).toHaveLength(2)
    expect(sessionRuntime("session-1").pendingPromptSubmissions[firstCall[0].id]).toMatchObject({
      placement: "transcript",
    })
    expect(sessionRuntime("session-1").pendingPromptSubmissions[secondCall[0].id]).toMatchObject({
      placement: "queue",
    })

    useDesktopSessionStore.getState().applySessionUpdate({
      ...emptySessionView("session-1", 1),
      inputs: [
        {
          id: firstCall[0].id,
          sessionId: "session-1",
          seq: 1,
          delivery: "queue",
          items: [{ type: "text" as const, text: "first request" }],
          content: "first request",
          attachments: [],
          metadata: {},
          createdAt: 1,
        },
      ],
    })

    expect(Object.keys(sessionRuntime("session-1").pendingPromptSubmissions)).toEqual([
      firstCall[0].id,
      secondCall[0].id,
    ])

    useDesktopSessionStore.getState().applySessionUpdate({
      ...emptySessionView("session-1", 2),
      messages: [{
        id: "message-first",
        sessionId: "session-1",
        seq: 1,
        role: "user",
        inputId: firstCall[0].id,
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      }],
    })

    expect(Object.keys(sessionRuntime("session-1").pendingPromptSubmissions)).toEqual([
      firstCall[0].id,
      secondCall[0].id,
    ])
    useDesktopSessionStore.getState().applySessionUpdate({
      ...emptySessionView("session-1", 3),
      messages: [{
        id: "message-first",
        sessionId: "session-1",
        seq: 1,
        role: "user",
        inputId: firstCall[0].id,
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      }],
      parts: [{
        id: "part-first",
        sessionId: "session-1",
        messageId: "message-first",
        seq: 1,
        type: "text",
        status: "completed",
        text: "first request",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      }],
    })

    expect(Object.keys(sessionRuntime("session-1").pendingPromptSubmissions)).toEqual([
      secondCall[0].id,
    ])
  })

  it("treats an SSE-confirmed submission as successful when the SDK response is lost", async () => {
    let rejectSend!: (error: Error) => void
    const sendPrompt = vi.fn((input: { id: string; sessionId: string; content: string }) => {
      void input
      return new Promise<void>((_resolve, reject) => {
        rejectSend = reject
      })
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = sendOrdinaryFixtureMessage("confirmed request")
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled())
    const inputId = sendPrompt.mock.calls[0]![0].id
    useDesktopSessionStore.getState().applySessionUpdate({
      ...emptySessionView("session-1", 1),
      inputs: [
        {
          id: inputId,
          sessionId: "session-1",
          seq: 1,
          delivery: "queue",
          items: [{ type: "text" as const, text: "confirmed request" }],
          content: "confirmed request",
          attachments: [],
          metadata: {},
          createdAt: 1,
        },
      ],
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-2",
      sessionView: emptySessionView("session-2", 1),
    })
    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"))
    rejectSend(new Error("response lost"))

    await expect(request).resolves.toBeUndefined()
    expect(sessionRuntime("session-1").pendingPromptSubmissions).toEqual({})
  })

  it("reuses the same input id when an uncertain send is retried", async () => {
    const sendPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { checkPromptAccepted: vi.fn().mockResolvedValue(false), sendPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
    })

    await expect(sendOrdinaryFixtureMessage("retry me")).rejects.toThrow(
      "暂时无法确认消息是否送达，请重试"
    )
    await sendOrdinaryFixtureMessage("retry me")

    expect(sendPrompt).toHaveBeenCalledTimes(2)
    expect(sendPrompt.mock.calls[1]?.[0].id).toBe(sendPrompt.mock.calls[0]?.[0].id)
    expect(onlyPendingPromptSubmission()).toMatchObject({
      content: "retry me",
      phase: "accepted",
    })
  })

  it("waits for the pending mode save before editing and resubmitting", async () => {
    const editLatestPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1", pendingModeChanges: { "session-1": true } })

    await useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")
    expect(editLatestPrompt).not.toHaveBeenCalled()
    expect(sessionRuntime("session-1").pendingPromptEdit).toBeNull()

    useDesktopSessionStore.setState({ pendingModeChanges: {} })
    await useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")
    expect(editLatestPrompt).toHaveBeenCalledTimes(1)
  })

  it("includes the selected source message when explicitly editing", async () => {
    const editLatestPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt } },
    })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })

    await useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")

    expect(editLatestPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: "session-1",
      sourceMessageId: "message-1",
      items: [{ type: "text", text: "replacement" }],
      attachments: [],
      recovery: "fixture-scope",
    })
  })

  it("preserves structured items when editing a task with a selected skill", async () => {
    const editLatestPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt } } })
    const view = emptySessionView("session-1", 1)
    const originalItems = [
      { type: "skill" as const, name: "archify", path: "D:/skills/archify/SKILL.md" },
      { type: "text" as const, text: "旧任务" },
    ]
    const editedDocument = composerDocument([
      { type: "skill", name: "archify", path: "D:/skills/archify/SKILL.md" },
      { type: "text", text: "新任务" },
    ])
    view.messages = [
      {
        id: "message-skill",
        sessionId: "session-1",
        seq: 1,
        role: "user",
        inputId: "input-skill",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    view.inputs = [
      {
        id: "input-skill",
        sessionId: "session-1",
        seq: 1,
        delivery: "queue",
        items: originalItems,
        content: "旧任务",
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ]
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: view })

    await useDesktopSessionStore.getState().editLatestMessage("message-skill", "", editedDocument)

    expect(editLatestPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMessageId: "message-skill",
        items: editedDocument.items,
      })
    )
  })

  it("preserves authoritative ordered attachment refs when editing a pure-attachment message", async () => {
    const editLatestPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt } } })
    const view = emptySessionView("session-1", 1)
    view.messages = [
      {
        id: "message-1",
        sessionId: "session-1",
        seq: 1,
        role: "user",
        inputId: "input-1",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    view.inputs = [
      {
        id: "input-1",
        sessionId: "session-1",
        seq: 1,
        delivery: "queue",
        items: [{ type: "text" as const, text: "" }],
        content: "",
        attachments: [
          inputAttachment("attachment-b", "asset-b", 0, "b.png"),
          inputAttachment("attachment-a", "asset-a", 1, "a.pdf"),
        ],
        metadata: {},
        createdAt: 1,
      },
    ]
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: view })

    await useDesktopSessionStore.getState().editLatestMessage("message-1", "")

    expect(editLatestPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: "session-1",
      sourceMessageId: "message-1",
      items: [],
      attachments: [
        { assetId: "asset-b", intent: "auto", displayName: "b.png" },
        { assetId: "asset-a", intent: "auto", displayName: "a.pdf" },
      ],
      recovery: "fixture-scope",
    })
  })

  it("reuses the same edit id when an uncertain edit is retried", async () => {
    const editLatestPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(undefined)
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt } },
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
    })

    await expect(
      useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")
    ).rejects.toThrow("response lost")
    await useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")

    expect(editLatestPrompt).toHaveBeenCalledTimes(2)
    expect(editLatestPrompt.mock.calls[1]?.[0].id).toBe(editLatestPrompt.mock.calls[0]?.[0].id)
    expect(sessionRuntime("session-1").pendingPromptEdit).toBeNull()
  })

  it("does not let an old edit settle a newer session send", async () => {
    let resolveEdit!: () => void
    let resolveSend!: () => void
    const editLatestPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveEdit = resolve
        })
    )
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { editLatestPrompt, sendPrompt } },
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
    })

    const editing = useDesktopSessionStore.getState().editLatestMessage("message-1", "replacement")
    await vi.waitFor(() => expect(resolveEdit).toBeTypeOf("function"))
    useDesktopSessionStore.setState({
      activeSessionId: "session-2",
    })
    const sending = sendOrdinaryFixtureMessage("new session request")

    resolveEdit()
    await editing
    expect(useDesktopSessionStore.getState().activeSessionId).toBe("session-2")
    expect(selectSessionSending(useDesktopSessionStore.getState(), "session-2")).toBe(true)

    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    resolveSend()
    await sending
    expect(selectSessionSending(useDesktopSessionStore.getState(), "session-2")).toBe(false)
  })

  it("binds stop to the active run visible at click time", async () => {
    const interrupt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { interrupt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: {
        ...emptySessionView("session-1"),
        runs: [
          {
            id: "run-at-click",
            sessionId: "session-1",
            status: "running",
            metadata: {},
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      },
    })

    await useDesktopSessionStore.getState().interrupt()

    expect(interrupt).toHaveBeenCalledWith({
      sessionId: "session-1",
      expectedRunId: "run-at-click",
    })
  })

  it("promotes and cancels the exact durable queued prompt", async () => {
    const promoteQueuedPrompt = vi.fn(async () => undefined)
    const cancelQueuedPrompt = vi.fn(async () => undefined)
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt, cancelQueuedPrompt } },
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
    })

    await useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")
    await useDesktopSessionStore.getState().cancelQueuedPrompt("input-other", "run-other")

    expect(promoteQueuedPrompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      inputId: "input-queued",
      queuedRunId: "run-queued",
      expectedActiveRunId: "run-active",
    })
    expect(cancelQueuedPrompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      inputId: "input-other",
      queuedRunId: "run-other",
    })
    expect(Object.values(sessionRuntime("session-1").queuedPromptActions)).toEqual([
      expect.objectContaining({ runId: "run-queued", phase: "acknowledged" }),
      expect.objectContaining({ runId: "run-other", phase: "acknowledged" }),
    ])
  })

  it("keeps a promoted run acknowledged until the session stream confirms it", async () => {
    let resolvePromote!: () => void
    const promoteQueuedPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePromote = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")

    expect(sessionRuntime("session-1").queuedPromptActions).toMatchObject({
      "session-1:run-queued": {
        sessionId: "session-1",
        runId: "run-queued",
        kind: "promote",
        phase: "pending",
      },
    })

    resolvePromote()
    await request

    expect(sessionRuntime("session-1").queuedPromptActions).toMatchObject({
      "session-1:run-queued": {
        sessionId: "session-1",
        runId: "run-queued",
        kind: "promote",
        phase: "acknowledged",
      },
    })
  })

  it("cleans an acknowledged queue action after its session loses the primary stream", async () => {
    let resolvePromote!: () => void
    const promoteQueuedPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePromote = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")
    useDesktopSessionStore.setState({ activeSessionId: "session-2" })
    resolvePromote()
    await request

    expect(sessionRuntime("session-1").queuedPromptActions).toEqual({})
    expect(sessionRuntime("session-1").operations).toEqual({})
  })

  it("does not report an action failure after SSE already confirmed it", async () => {
    let rejectPromote!: (error: Error) => void
    const promoteQueuedPrompt = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPromote = reject
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    const pendingView = emptySessionView("session-1", 1)
    pendingView.runs = [
      {
        id: "run-queued",
        sessionId: "session-1",
        inputId: "input-queued",
        status: "pending",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: pendingView,
    })

    const request = useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")
    useDesktopSessionStore.getState().applySessionUpdate({
      ...pendingView,
      cursor: 2,
      runs: [{ ...pendingView.runs[0], status: "interrupted", updatedAt: 2 }],
    })
    useDesktopSessionStore.setState({
      activeSessionId: "session-2",
      sessionView: emptySessionView("session-2", 1),
    })
    rejectPromote(new Error("response lost"))
    await request

    expect(sessionRuntime("session-1").queuedPromptActions).toEqual({})
  })

  it("keeps an action failure on its queued run with a readable message", async () => {
    const promoteQueuedPrompt = vi.fn(async () => {
      throw new Error("Active run changed")
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    await useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")

    expect(sessionRuntime("session-1").queuedPromptActions).toMatchObject({
      "session-1:run-queued": {
        phase: "failed",
        error: "当前回答已经切换，这条消息仍保留在待处理队列中。",
      },
    })
  })

  it("does not leak an old session action error into the newly opened session", async () => {
    let rejectPromote!: (error: Error) => void
    const promoteQueuedPrompt = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPromote = reject
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { promoteQueuedPrompt } } })
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionView: emptySessionView("session-1"),
    })

    const request = useDesktopSessionStore
      .getState()
      .promoteQueuedPrompt("input-queued", "run-queued", "run-active")
    useDesktopSessionStore.setState({ activeSessionId: "session-2" })
    rejectPromote(new Error("Active run changed"))
    await request

    expect(selectActiveSessionQueuedPromptActions(useDesktopSessionStore.getState())).toEqual({})
    expect(
      useDesktopSessionStore.getState().sessionRuntimes["session-1"]?.queuedPromptActions
    ).toMatchObject({
      "session-1:run-queued": { phase: "failed" },
    })
  })

  it("clears an acknowledged queue action when SSE reports the run terminal", () => {
    useDesktopSessionStore.setState({
      activeSessionId: "session-1",
      sessionRuntimes: {
        "session-1": {
          ...createEmptySessionRuntime(),
          queuedPromptActions: {
            "session-1:run-queued": {
              sessionId: "session-1",
              inputId: "input-queued",
              runId: "run-queued",
              kind: "promote",
              phase: "acknowledged",
            },
          },
        },
      },
      sessionView: null,
    })

    useDesktopSessionStore.getState().applySessionUpdate({
      cursor: 9,
      syncStatus: "connected",
      session: {
        id: "session-1",
        cwd: "D:\\repo",
        title: "test",
        model: "test-model",
        status: "running",
        metadata: {},
        createdAt: 1,
        updatedAt: 9,
      },
      inputs: [],
      messages: [],
      parts: [],
      runs: [
        {
          id: "run-queued",
          sessionId: "session-1",
          inputId: "input-queued",
          status: "interrupted",
          metadata: {},
          createdAt: 2,
          updatedAt: 9,
        },
      ],
      tasks: [],
      permissions: [],
    })

    expect(sessionRuntime("session-1").queuedPromptActions).toEqual({})
  })
})
