import { sendOrdinaryFixtureMessage, stubOrdinaryPromptWindow, ordinaryFixtureReadAccess } from "../store-test-fixtures"
import { connectSessionCreationFixture } from "../store-test-fixtures"
import { businessDataSnapshot } from "@renderer/lib/__test__/business-data-fixture"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom
import { clearSubmittedDraft } from "../composer-draft-state"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pluginAppModelContexts } from "@renderer/components/desktop/shell/plugin-apps/plugin-app-model-context"
import { composerDocument } from "../composer-document"
import { createInitialRuntimeState } from "../initial-state"
import { ordinarySessionView as emptySessionView, resetDesktopSessionStore } from "../store-test-fixtures"
import { useDesktopSessionStore } from "../store"
import {
  markComposerSessionTransient,
  readComposerRecovery,
  saveComposerRecovery,
  decodeComposerRecovery,
  exportComposerRecovery,
} from "../composer-recovery"

describe("composer recovery", () => {
  it("retries a restored prompt with its original interactive UI choice", async () => {
    let enabled = true
    const sendPrompt = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined)
    stubOrdinaryPromptWindow({ desktop: {
      businessData: businessDataFixture,
      settings: { getInteractiveUiEnabled: async () => enabled },
      sessions: { sendPrompt, checkPromptAccepted: async () => false },
    } })
    const store = useDesktopSessionStore.getState
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("做成可筛选的表格")).rejects.toMatchObject({ message: "暂时无法确认消息是否送达，请重试。", cause: { message: "offline" } })
    const original = sendPrompt.mock.calls[0]![0]
    expect(original.interactiveUiEnabled).toBe(true)
    enabled = false
    useDesktopSessionStore.setState({ sessionRuntimes: (await readComposerRecovery()).sessionRuntimes })
    await store().retryPromptSubmission(original.id)
    expect(sendPrompt.mock.calls[1]![0]).toEqual(original)
  })

  it("uses ordinary chat to retry a recovered prompt from the prior automatic Computer path", async () => {
    const sendPrompt = vi.fn()
    const checkPromptAccepted = vi.fn().mockResolvedValue(false)
    stubOrdinaryPromptWindow({ desktop: {
      businessData: businessDataFixture,
      sessions: { sendPrompt, checkPromptAccepted },
    } })
    const recovered = decodeComposerRecovery({ version: 1, drafts: {}, submissions: [{
      id: "original-auto", libraryID: "fixture-library", sessionId: "s", computer: "auto", createdAt: 1,
      items: [{ type: "text", text: "打开计算器" }], attachments: [], placement: "transcript",
    }] })
    useDesktopSessionStore.setState({
      activeSessionId: "s", sessionView: emptySessionView("s"), sessionReadAccess: ordinaryFixtureReadAccess("s"), sessionRuntimes: recovered.sessionRuntimes,
    })
    await useDesktopSessionStore.getState().retryPromptSubmission("original-auto", "s", ordinaryFixtureReadAccess("s"))
    expect(checkPromptAccepted).toHaveBeenCalledExactlyOnceWith({ sessionId: "s", inputId: "original-auto" })
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "original-auto" }))
  })
  it("restores the original Input ID, delivery and target Run", () => {
    const original = {
      id: "submitted-follow-up", recovery: "opaque-sdk-record", sessionId: "saved", delivery: "steer", expectedActiveRunId: "old-run",
      items: [{ type: "text", text: "clarify" }], attachments: [], createdAt: 1, placement: "queue",
    }
    const decoded = decodeComposerRecovery({ version: 1, drafts: {}, submissions: [original] })
    const restored = decodeComposerRecovery(exportComposerRecovery(decoded))
    expect(restored.sessionRuntimes.saved?.pendingPromptSubmissions[original.id])
      .toMatchObject({ ...original, phase: "failed" })
  })

  it.each([false, true])("checks a legacy Computer submission before retrying through chat (accepted=%s)", async (accepted) => {
    const sendPrompt = vi.fn().mockResolvedValue(undefined)
    const checkPromptAccepted = vi.fn().mockResolvedValue(accepted)
    stubOrdinaryPromptWindow({ desktop: {
      businessData: businessDataFixture,
      sessions: { sendPrompt, checkPromptAccepted },
    } })
    const recovered = decodeComposerRecovery({ version: 1, drafts: {}, submissions: [{
      id: "original-computer", libraryID: "fixture-library", sessionId: "s", computer: true, createdAt: 1,
      items: [{ type: "text", text: "打开计算器" }], attachments: [], placement: "transcript",
    }] })
    useDesktopSessionStore.setState({
      activeSessionId: "s", sessionView: emptySessionView("s"), sessionReadAccess: ordinaryFixtureReadAccess("s"), sessionRuntimes: recovered.sessionRuntimes,
    })
    await useDesktopSessionStore.getState().retryPromptSubmission("original-computer", "s", ordinaryFixtureReadAccess("s"))
    expect(checkPromptAccepted).toHaveBeenCalledExactlyOnceWith({ sessionId: "s", inputId: "original-computer" })
    if (accepted) expect(sendPrompt).not.toHaveBeenCalled()
    else expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "original-computer" }))
  })

  it("does not revive a new session deleted while its initial snapshot is pending", async () => {
    let resolveOpen!: (view: ReturnType<typeof emptySessionView>) => void
    const sendPrompt = vi.fn()
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: {
      create: vi.fn(async () => emptySessionView("deleted-first").session),
      openTemporary: vi.fn(() => new Promise(resolve => { resolveOpen = resolve })), sendPrompt,
    } } })
    useDesktopSessionStore.setState({ activeSessionId: null, sessionView: null, workspaceMode: "outside_project", selectedModel: "model" })
    connectSessionCreationFixture()
    const request = useDesktopSessionStore.getState().startSession("do not send")
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf("function"))
    // A confirmed deletion clears these records before the old snapshot returns.
    useDesktopSessionStore.setState({ activeSessionId: null, sessionView: null, sessions: [], sessionRuntimes: {}, composerDraftsByScope: {} })
    resolveOpen(emptySessionView("deleted-first"))
    expect(await request).toBeNull()
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().sessionRuntimes["deleted-first"]).toBeUndefined()
  })

  it.each([false, true])("preserves first prompt identity when the subscription settles the open (switched=%s)", async (switched) => {
    const sessionId = "computer-first"
    const sendPrompt = vi.fn().mockResolvedValue(undefined)
    let resolveOpen!: (view: ReturnType<typeof emptySessionView>) => void
    const openTemporary = vi.fn((id: string) => Promise.resolve(emptySessionView(id, 5)))
      .mockImplementationOnce(() => new Promise(resolve => { resolveOpen = resolve }))
    stubOrdinaryPromptWindow({ desktop: {
      businessData: businessDataFixture,
      sessions: { create: vi.fn(async () => emptySessionView(sessionId).session), openTemporary, sendPrompt },
    } })
    useDesktopSessionStore.setState({
      activeSessionId: null, sessionView: null, workspaceMode: "outside_project", selectedModel: "model",
    })

    const store = useDesktopSessionStore.getState
    connectSessionCreationFixture()
    const starting = store().startSession("打开记事本")
    const outcome = switched ? expect(starting).rejects.toThrow(/已切换聊天/) : starting
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledWith(sessionId))
    store().applySessionUpdate(emptySessionView(sessionId, 5))
    if (switched) {
      await store().openSession("other")
      await store().openSession(sessionId)
    }
    resolveOpen(emptySessionView(sessionId, 2))

    await outcome
    if (switched) {
      expect(sendPrompt).not.toHaveBeenCalled()
      expect(Object.values(store().sessionRuntimes[sessionId]?.pendingPromptSubmissions ?? {})).toContainEqual(
        expect.objectContaining({ sessionId, content: "打开记事本", phase: "failed" })
      )
    } else expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId }))
    expect(store().sessionView?.cursor).toBe(5)
  })
  it.each(["ordinary", "first"])(
    "does not send the %s prompt if its identity cannot be saved",
    async (kind) => {
      const sendPrompt = vi.fn()
      stubOrdinaryPromptWindow({
        desktop: { businessData: businessDataFixture,
          sessions: {
            sendPrompt,
            create: vi.fn(async () => emptySessionView("created").session),
            openTemporary: vi.fn(async () => emptySessionView("created")),
          },
        },
      })
      useDesktopSessionStore.setState({
        activeSessionId: kind === "first" ? null : "s",
        sessionView: kind === "first" ? null : emptySessionView("s"),
        workspaceMode: "outside_project",
        selectedModel: "model",
      })
      const scope = kind === "first" ? "new-conversation" : "session:s"
      useDesktopSessionStore.getState().setComposerDraftText(scope, "retained")
      vi.spyOn(businessDataFixture, "write").mockImplementation(async () => {
        throw new DOMException("quota", "QuotaExceededError")
      })
      if (kind === "first") connectSessionCreationFixture()
      const action =
        kind === "first"
          ? useDesktopSessionStore.getState().startSession("retained")
          : sendOrdinaryFixtureMessage("retained")
      await expect(action).rejects.toThrow(/保存/)
      expect(sendPrompt).not.toHaveBeenCalled()
      expect(
        useDesktopSessionStore.getState().composerDraftsByScope[scope]?.document.items
      ).toEqual([{ type: "text", text: "retained" }])
    }
  )

  it("does not retry an unaccepted input while storage is unavailable", async () => {
    const sendPrompt = vi.fn().mockRejectedValueOnce(new Error("offline"))
    const checkPromptAccepted = vi.fn().mockResolvedValue(false)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt, checkPromptAccepted } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toMatchObject({ message: "暂时无法确认消息是否送达，请重试。", cause: { message: "offline" } })
    const id = sendPrompt.mock.calls[0]![0].id
    vi.spyOn(businessDataFixture, "write").mockImplementation(async () => {
      throw new Error("quota")
    })
    await expect(useDesktopSessionStore.getState().retryPromptSubmission(id)).rejects.toThrow(
      /保存/
    )
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })

  it("keeps removed contexts out of ordinary sends but retains the exact payload for explicit retry", async () => {
    const sendPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined)
    const checkPromptAccepted = vi.fn().mockResolvedValue(false)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt, checkPromptAccepted } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    pluginAppModelContexts.put({ id: "ctx", source: { sessionId: "s", appId: "app" } } as never)
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toThrow()
    const original = sendPrompt.mock.calls[0]![0]
    pluginAppModelContexts.remove("ctx")
    await sendOrdinaryFixtureMessage("hello")
    expect(sendPrompt.mock.calls[1]![0].pluginAppContextIds).toBeUndefined()
    expect(sendPrompt.mock.calls[1]![0].id).not.toBe(original.id)
    await useDesktopSessionStore.getState().retryPromptSubmission(original.id)
    expect(sendPrompt.mock.calls[2]![0]).toEqual(original)
  })

  it("restores the actual empty draft without resurrecting dismissed submissions", async () => {
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { sendPrompt: vi.fn().mockRejectedValue(new Error("offline")) } },
    })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    useDesktopSessionStore.getState().setComposerDraftText("session:s", "obsolete")
    await expect(sendOrdinaryFixtureMessage("obsolete")).rejects.toThrow()
    const id = Object.keys(
      useDesktopSessionStore.getState().sessionRuntimes.s!.pendingPromptSubmissions
    )[0]!
    useDesktopSessionStore.getState().dismissPromptSubmission(id)
    useDesktopSessionStore.getState().setComposerDraftText("session:s", "")
    await saveComposerRecovery(useDesktopSessionStore.getState())
    const recovered = await readComposerRecovery()
    expect(recovered.composerDraftsByScope["session:s"]?.document.items ?? []).toEqual([])
    expect(recovered.sessionRuntimes.s?.pendingPromptSubmissions[id]).toMatchObject({
      id,
      dismissed: true,
    })
  })

  it("stores submission text once and derives display content when reading", async () => {
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { sendPrompt: vi.fn().mockRejectedValue(new Error("offline")) } },
    })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("one copy")).rejects.toThrow()
    await saveComposerRecovery(useDesktopSessionStore.getState())
    const saved = businessDataSnapshot({ kind: "composer" })
      .submissions[0]
    expect(saved.content).toBeUndefined()
    expect(saved.draftDocument).toBeUndefined()
    expect(
      Object.values((await readComposerRecovery()).sessionRuntimes.s!.pendingPromptSubmissions)[0]?.content
    ).toBe("one copy")
  })

  it("does not remove a newly added card that happens to reuse the same uploaded asset", async () => {
    const attachment = {
      draftId: "new-card",
      taskId: "t",
      assetId: "same-asset",
      displayName: "a.txt",
      declaredMediaType: "text/plain",
      mediaType: "text/plain",
      sizeBytes: 1,
      bytesUploaded: 1,
      progress: 1,
      status: "ready" as const,
    }
    const result = clearSubmittedDraft(
      {
        composerDraftsByScope: {
          "session:s": {
            document: composerDocument([{ type: "text", text: "new draft" }]),
            attachments: [attachment],
          },
        },
      },
      {
        id: "input",
        sessionId: "s",
        content: "old",
        items: [{ type: "text", text: "old" }],
        createdAt: 1,
        phase: "failed",
        placement: "transcript",
        draftAttachmentIds: ["old-card"],
        attachments: [
          {
            assetId: "same-asset",
            displayName: "a.txt",
            intent: "auto",
            mediaType: "text/plain",
            sizeBytes: 1,
          },
        ],
      }
    )
    expect(result.composerDraftsByScope["session:s"]?.attachments).toEqual([attachment])
  })
  it.each([false, true, "another-submitted"] as const)("clears only the original expired card after confirmed recovery (assetChanged=%s)", async assetChanged => {
    const original = { draftId: "original-card", taskId: "task", displayName: "a.txt", declaredMediaType: "text/plain",
      mediaType: "text/plain", sizeBytes: 1, bytesUploaded: 1, progress: 1, status: "ready" as const, assetId: "canonical-asset" }
    await saveComposerRecovery({ composerDraftsByScope: { "session:s": {
      document: composerDocument([{ type: "text", text: "original" }]), attachments: [original],
    } }, ...createInitialRuntimeState() })
    const restored = (await readComposerRecovery()).composerDraftsByScope["session:s"]!
    expect(restored.attachments[0]).toMatchObject({ status: "failed", error: { code: "attachment_source_expired" } })
    const oldCard = { ...restored.attachments[0]!, ...(assetChanged ? { assetId: assetChanged === true ? "replacement-asset" : "other-submitted-asset" } : {}) }
    const newer = { ...original, draftId: "new-card" }
    const editedDocument = composerDocument([{ type: "text", text: "new draft" }])
    const pending = { id: "input", sessionId: "s", content: "original", items: [{ type: "text" as const, text: "original" }],
      createdAt: 1, phase: "failed" as const, placement: "transcript" as const, draftAttachmentIds: ["original-card"],
      attachments: [{ assetId: "canonical-asset", displayName: "a.txt", intent: "auto" as const, mediaType: "text/plain", sizeBytes: 1 }] }
    if (assetChanged === "another-submitted") {
      pending.draftAttachmentIds.push("second-card")
      pending.attachments.push({ ...pending.attachments[0]!, assetId: "other-submitted-asset" })
    }
    const before = JSON.stringify(pending)
    const result = clearSubmittedDraft({ composerDraftsByScope: { "session:s": {
      document: editedDocument, attachments: [oldCard, newer],
    } } }, pending)
    expect(result.composerDraftsByScope["session:s"]!.attachments).toEqual(assetChanged ? [oldCard, newer] : [newer])
    expect(result.composerDraftsByScope["session:s"]!.document).toEqual(editedDocument)
    expect(JSON.stringify(pending)).toBe(before)
  })
  beforeEach(() => {
    localStorage.clear()
    resetDesktopSessionStore()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    for (const entry of pluginAppModelContexts.snapshot()) pluginAppModelContexts.remove(entry.id)
  })

  it("reports an explicit status-refresh failure without sending a message", async () => {
    const sendPrompt = vi.fn()
    stubOrdinaryPromptWindow({
      desktop: { businessData: businessDataFixture, sessions: { sendPrompt, openTemporary: vi.fn().mockRejectedValue(new Error("offline")) } },
    })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    connectSessionCreationFixture()
    await expect(
      useDesktopSessionStore.getState().resyncActiveSessionSnapshot({ throwOnError: true })
    ).rejects.toThrow("offline")
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  it("writes the original send identity before invoking the SDK", async () => {
    const sendPrompt = vi.fn(async (input: { id: string }) => {
      expect(
        businessDataSnapshot({ kind: "composer" }).submissions[0].id
      ).toBe(input.id)
    })
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await sendOrdinaryFixtureMessage("hello")
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })

  it("does not persist temporary side-chat drafts", async () => {
    markComposerSessionTransient("ephemeral")
    const value = {
      document: composerDocument([{ type: "text", text: "temporary" }]),
      attachments: [],
    }
    await saveComposerRecovery({
      composerDraftsByScope: {
        "session:ephemeral": value,
        "linked-chat:source": value,
        "session:durable": value,
      },
      ...createInitialRuntimeState(),
    })
    expect(Object.keys((await readComposerRecovery()).composerDraftsByScope)).toEqual(["session:durable"])
  })

  it("keeps the same id on concurrent retries and does not submit while acceptance cannot be checked", async () => {
    const sendPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined)
    let release!: (accepted: boolean) => void
    const checkPromptAccepted = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt, checkPromptAccepted } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toThrow()
    const id = sendPrompt.mock.calls[0]![0].id
    const retry = useDesktopSessionStore.getState().retryPromptSubmission(id)
    const secondRetry = useDesktopSessionStore.getState().retryPromptSubmission(id)
    await vi.waitFor(() => expect(checkPromptAccepted).toHaveBeenCalledTimes(1))
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    release(false)
    await Promise.all([retry, secondRetry])
    expect(sendPrompt).toHaveBeenCalledTimes(2)
    expect(sendPrompt.mock.calls[1]![0].id).toBe(id)
  })

  it("preserves the identity even after closing the failure notice", async () => {
    const sendPrompt = vi.fn().mockRejectedValue(new Error("offline"))
    const checkPromptAccepted = vi.fn().mockRejectedValue(new Error("still offline"))
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt, checkPromptAccepted } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toThrow()
    const id = sendPrompt.mock.calls[0]![0].id
    useDesktopSessionStore.getState().dismissPromptSubmission(id)
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toMatchObject({
      message: "连接尚未恢复，请稍后重试。", cause: { message: "still offline" },
    })
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    expect(
      useDesktopSessionStore.getState().sessionRuntimes.s!.pendingPromptSubmissions[id]
    ).toMatchObject({ id, phase: "failed", dismissed: false })
  })

  it("clears recovered text when an authoritative snapshot confirms the original input", async () => {
    const sendPrompt = vi.fn().mockRejectedValue(new Error("response lost"))
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    useDesktopSessionStore.getState().setComposerDraftText("session:s", "hello")
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toThrow()
    const id = sendPrompt.mock.calls[0]![0].id
    const state = useDesktopSessionStore.getState()
    await saveComposerRecovery(state)
    useDesktopSessionStore.setState(await readComposerRecovery())
    const view = emptySessionView("s", 10)
    view.inputs = [
      {
        id,
        sessionId: "s",
        seq: 1,
        items: [{ type: "text", text: "hello" }],
        content: "hello",
        delivery: "queue",
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ]
    useDesktopSessionStore.getState().applySessionUpdate(view)
    expect(
      useDesktopSessionStore.getState().composerDraftsByScope["session:s"]?.document.items
    ).toEqual([])
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })

  it("restores structured drafts and marks all prior credential assets for reselection", async () => {
    const document = composerDocument([
      { type: "text", text: "尚未发送" },
      { type: "mention", name: "file", path: "D:/file" },
    ])
    const asset = {
      draftId: "a",
      taskId: "t",
      displayName: "a.txt",
      declaredMediaType: "text/plain",
      sizeBytes: 4,
      bytesUploaded: 4,
      progress: 1,
      status: "ready" as const,
      assetId: "asset",
      mediaType: "text/plain",
    }
    await saveComposerRecovery({
      composerDraftsByScope: {
        "session:s": {
          document,
          attachments: [asset, { ...asset, draftId: "b", status: "uploading", assetId: undefined }],
        },
      },
      ...createInitialRuntimeState(),
    })
    const restored = (await readComposerRecovery()).composerDraftsByScope["session:s"]!
    expect(restored.document).toEqual(document)
    expect(restored.attachments[0]).toMatchObject({ assetId: "asset", status: "failed", error: { retryable: false } })
    expect(restored.attachments[1]).toMatchObject({ status: "failed", error: { retryable: false } })
  })

  it("restores an in-flight send as uncertain with its original id and never sends automatically", async () => {
    const sendPrompt = vi.fn()
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    const submission = {
      id: "same-id",
      sessionId: "s",
      content: "hello",
      items: [{ type: "text" as const, text: "hello" }],
      attachments: [],
      createdAt: 1,
      phase: "submitting" as const,
      placement: "transcript" as const,
    }
    const runtime = createInitialRuntimeState()
    await saveComposerRecovery({
      composerDraftsByScope: {},
      ...runtime,
      sessionRuntimes: {
        s: {
          ...runtime.newConversationRuntime,
          pendingPromptSubmissions: { "same-id": submission },
        },
      },
    })
    expect(
      (await readComposerRecovery()).sessionRuntimes.s?.pendingPromptSubmissions["same-id"]
    ).toMatchObject({ id: "same-id", phase: "failed" })
    expect(sendPrompt).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("ignores malformed records without losing other drafts", async () => {
    localStorage.setItem(
      "vykor.desktop.composer-recovery.v1",
      JSON.stringify({
        version: 1,
        drafts: {
          good: {
            document: { version: 1, items: [{ type: "text", text: "saved" }] },
            attachments: [],
          },
          bad: { document: {} },
        },
        submissions: [],
      })
    )
    expect(Object.keys(decodeComposerRecovery(JSON.parse(localStorage.getItem("vykor.desktop.composer-recovery.v1")!)).composerDraftsByScope)).toEqual(["good"])
  })

  it("blocks a second identical send while the first is pending", async () => {
    let finish!: () => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    const first = sendOrdinaryFixtureMessage("hello")
    let secondFinished = false
    const second = sendOrdinaryFixtureMessage("hello")
      .then(() => {
        secondFinished = true
      })
    await Promise.resolve()
    expect(secondFinished).toBe(false)
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1))
    finish()
    await Promise.all([first, second])
    vi.unstubAllGlobals()
  })

  it("checks acceptance before retrying and keeps a newer draft intact", async () => {
    const sendPrompt = vi.fn().mockRejectedValueOnce(new Error("response lost"))
    const checkPromptAccepted = vi.fn().mockResolvedValue(true)
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt, checkPromptAccepted } } })
    useDesktopSessionStore.setState({ activeSessionId: "s", sessionView: emptySessionView("s") })
    await expect(sendOrdinaryFixtureMessage("hello")).rejects.toThrow()
    const id = Object.keys(
      useDesktopSessionStore.getState().sessionRuntimes.s!.pendingPromptSubmissions
    )[0]!
    useDesktopSessionStore.getState().setComposerDraftText("session:s", "newer draft")
    await useDesktopSessionStore.getState().retryPromptSubmission(id)
    expect(checkPromptAccepted).toHaveBeenCalledWith({ sessionId: "s", inputId: id })
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    expect(
      useDesktopSessionStore.getState().composerDraftsByScope["session:s"]?.document.items
    ).toEqual([{ type: "text", text: "newer draft" }])
    vi.unstubAllGlobals()
  })
})
