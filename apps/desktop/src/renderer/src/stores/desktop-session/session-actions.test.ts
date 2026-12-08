import { stubSessionOperationWindow } from "./store-test-fixtures"
import { connectSessionCreationFixture } from "./store-test-fixtures"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopSessionView } from "@shared/session-types"
import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import { beginOperation, createEmptySessionRuntime } from "./operation-state"
import {
  selectActiveSessionOpening,
  selectActiveSessionSending,
  selectNewConversationSending,
} from "./selectors"
import {
  projectDetails,
  refreshedBootstrap,
  resetDesktopSessionStore,
  sessionRuntime,
} from "./store-test-fixtures"
import { sessionEffort, sessionPermissionMode, sessionWorkMode } from "./helpers"
import { toast } from "@renderer/lib/toast"
import { useDesktopSessionStore } from "./store"
import { applyBootstrapData } from "./bootstrap-actions"
import type { DesktopSessionRuntime } from "./types"
import { composerDocument, emptyComposerDocument } from "./composer-document"

it("stages plan mode without changing the default approval setting", async () => {
  resetDesktopSessionStore()
  useDesktopSessionStore.setState({ selectedPermissionMode: "full_access", defaultPermissionMode: "full_access" })
  useDesktopSessionStore.getState().selectWorkMode("plan")
  expect(useDesktopSessionStore.getState()).toMatchObject({
    selectedWorkMode: "plan", selectedPermissionMode: "full_access", defaultPermissionMode: "full_access",
  })
  useDesktopSessionStore.getState().selectWorkMode("execute")
  expect(useDesktopSessionStore.getState()).toMatchObject({ selectedWorkMode: "execute", selectedPermissionMode: "full_access" })
})

it("keeps the old work mode and blocks sending until the backend confirms a mode change", async () => {
  resetDesktopSessionStore()
  const view = emptySessionView("modes")
  view.session.metadata = { runtime: { approvalMode: "full_access", workMode: "execute" } }
  let finish!: (session: DesktopSessionView["session"]) => void
  const sendPrompt = vi.fn()
  stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {
    updatePermissionMode: () => new Promise((resolve) => { finish = resolve }), sendPrompt,
  } } })
  try {
    useDesktopSessionStore.setState({ activeSessionId: "modes", sessionView: view, sessions: [view.session], selectedPermissionMode: "full_access" })
    const request = useDesktopSessionStore.getState().updateSessionWorkMode("modes", "plan")
    expect(useDesktopSessionStore.getState().selectedWorkMode).toBe("execute")
    await useDesktopSessionStore.getState().sendMessage("wait")
    expect(sendPrompt).not.toHaveBeenCalled()
    finish({ ...view.session, metadata: { runtime: { approvalMode: "full_access", workMode: "plan" } } })
    await request
    expect(useDesktopSessionStore.getState()).toMatchObject({ selectedPermissionMode: "full_access", selectedWorkMode: "plan" })
  } finally { vi.unstubAllGlobals() }
})

it.each([
  ["default", "ask", "execute"], ["plan", "ask", "plan"], ["full_auto", "auto_review", "execute"],
])("restores legacy %s through the shared runtime reader", (legacy, approval, work) => {
  const session = emptySessionView("legacy").session
  session.metadata = { runtime: { permissionMode: legacy } }
  expect(sessionPermissionMode(session)).toBe(approval)
  expect(sessionWorkMode(session)).toBe(work)
})

it("keeps the old mode after a failed save and reports it through toast", async () => {
  resetDesktopSessionStore()
  const view = emptySessionView("failed-mode")
  view.session.metadata = { runtime: { approvalMode: "auto_review", workMode: "execute" } }
  const notification = vi.spyOn(toast, "error")
  stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { updatePermissionMode: async () => { throw new Error("offline") } } } })
  try {
    useDesktopSessionStore.setState({ activeSessionId: view.session.id, sessionView: view, sessions: [view.session], selectedPermissionMode: "auto_review" })
    await expect(useDesktopSessionStore.getState().updateSessionWorkMode(view.session.id, "plan")).rejects.toThrow("offline")
    expect(useDesktopSessionStore.getState()).toMatchObject({ selectedWorkMode: "execute", selectedPermissionMode: "auto_review", pendingModeChanges: { "failed-mode": false } })
    expect(notification).toHaveBeenCalledWith("模式未能保存", "offline")
  } finally { notification.mockRestore(); vi.unstubAllGlobals() }
})

function emptySessionView(sessionId: string, cursor = 0): DesktopSessionView {
  return {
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
      updatedAt: 1,
    },
    inputs: [],
    messages: [],
    parts: [],
    runs: [],
    tasks: [],
    permissions: [],
  }
}

it.each(["model", "permission", "effort", "plugin"])("does not apply a late side %s setting once its target is invalidated", async (kind) => {
  resetDesktopSessionStore()
  let current = true
  let finish!: () => void
  const delayed = () => new Promise<DesktopSessionView["session"]>((resolve) => {
    finish = () => resolve({ ...emptySessionView("side").session, parentId: "main", storage: "memory" })
  })
  stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { updateModel: delayed, updatePermissionMode: delayed, updateEffort: delayed, updatePluginSelection: delayed } } })
  try {
    const main = emptySessionView("main")
    useDesktopSessionStore.setState({ activeSessionId: "main", sessionView: main, sessions: [main.session] })
    const actions = useDesktopSessionStore.getState()
    const isCurrent = () => current
    const request = kind === "model"
      ? actions.updateSessionModel("side", { id: "m", label: "M", provider: "test", providerName: "test" }, isCurrent)
      : kind === "permission" ? actions.updateSessionPermissionMode("side", "ask", isCurrent)
      : kind === "effort" ? actions.updateSessionEffort("side", "high", isCurrent)
      : actions.updateSessionPluginSelection("side", { pluginAutoSelectionEnabled: false }, isCurrent)
    current = false
    finish()
    await request
    expect(useDesktopSessionStore.getState().sessions.map((session) => session.id)).toEqual(["main"])
    expect(useDesktopSessionStore.getState().sessionView).toBe(main)
  } finally { vi.unstubAllGlobals() }
})

function resetNewConversationState(): void {
  useDesktopSessionStore.setState({
    projects: [],
    sessions: [],
    archivedSessions: [],
    workspaceMode: "outside_project",
    selectedProject: null,
    selectedModel: "test-model",
    selectedProvider: null,
    defaultModel: "test-model",
    defaultProvider: null,
    selectedPermissionMode: "ask",
    selectedWorkMode: "execute",
    pendingModeChanges: {},
    activeSessionId: null,
    sessionView: null,
    newConversationRuntime: {
      operations: {},
      pendingPromptSubmissions: {},
      pendingPromptEdit: null,
      queuedPromptActions: {},
    },
    sessionRuntimes: {},
  })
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

describe("desktop session actions", () => {
  it("restores the latest session model after restart even when an older session is pinned", () => {
    const older = emptySessionView("older").session
    older.model = "old-model"
    older.updatedAt = 10
    older.metadata = { runtime: { model: "old-model", provider: "old-provider" }, desktop: { pinnedAt: 100 } }
    const latest = emptySessionView("latest").session
    latest.model = "recent-model"
    latest.updatedAt = 20
    latest.metadata = { runtime: { model: "recent-model", provider: "recent-provider" } }
    const result = applyBootstrapData({
      ...refreshedBootstrap,
      sessions: [older, latest],
      models: [
        ...refreshedBootstrap.models,
        { id: "old-model", label: "Old", provider: "Old", providerName: "old-provider" },
        { id: "recent-model", label: "Recent", provider: "Recent", providerName: "recent-provider" },
      ],
    }, null, "outside_project", null, null)
    expect(result).toMatchObject({ selectedModel: "recent-model", selectedProvider: "recent-provider" })
  })

  it("starts a new conversation with the most recently used session model", async () => {
    const previous = emptySessionView("last-session")
    previous.session.model = "model-from-session"
    previous.session.metadata = { runtime: { model: "model-from-session", provider: "session-provider" } }
    const create = vi.fn(async () => emptySessionView("new-session").session)
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {
      unbindHostSession: vi.fn(async () => undefined),
      create,
      openTemporary: vi.fn(async (sessionId: string) => emptySessionView(sessionId)),
      sendPrompt: vi.fn(async () => undefined),
    } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({
      activeSessionId: previous.session.id,
      sessionView: previous,
      sessions: [previous.session],
      selectedModel: "model-from-session",
      selectedProvider: "session-provider",
      defaultModel: "settings-model",
      defaultProvider: "settings-provider",
    })
    await useDesktopSessionStore.getState().startNewConversation()
    connectSessionCreationFixture()
    await useDesktopSessionStore.getState().startSession("hello")
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: "model-from-session", provider: "session-provider",
    }))
  })

  beforeEach(() => {
    resetDesktopSessionStore()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends a pure-attachment first prompt and clears only its migrated snapshot", async () => {
    const session = emptySessionView("session-created").session
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
          sendPrompt,
        },
      },
    })
    resetNewConversationState()
    const attachment = readyAttachment("draft-first", "asset-first")
    useDesktopSessionStore.setState({
      composerDraftsByScope: {
        "new-conversation": { document: emptyComposerDocument, attachments: [attachment] },
      },
    })

    connectSessionCreationFixture()
    await useDesktopSessionStore.getState().startSession("", { attachments: [attachment] })

    expect(sendPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: session.id,
      items: [],
      attachments: [{ assetId: "asset-first", intent: "auto", displayName: "asset-first.png" }],
    })
    expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({
      [`session:${session.id}`]: { document: emptyComposerDocument, attachments: [] },
    })
    expect(useDesktopSessionStore.getState().sessions).toContainEqual(
      expect.objectContaining({ id: session.id, title: "asset-first.png" })
    )
  })

  it("starts a regular chat when the first prompt installs a skill and Windows computer actions are enabled", async () => {
    const session = emptySessionView("session-created").session
    const getSettings = vi.fn(async () => ({ enabled: true }))
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({ desktop: {
      computer: { getSettings },
      sessions: {
        create: vi.fn(async () => session),
        openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
        sendPrompt,
      },
    } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ newSessionModes: { workMode: "execute" } })
    connectSessionCreationFixture()
    const content = String.raw`安装 D:\Downloads\example.zip`

    await useDesktopSessionStore.getState().startSession(content)

    expect(getSettings).not.toHaveBeenCalled()
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({
      id: expect.any(String), sessionId: session.id,
      items: [{ type: "text", text: content }], attachments: [],
    })
  })

  it("starts a session with ordered structured items through the normal prompt API", async () => {
    const session = emptySessionView("session-skill").session
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
          sendPrompt,
        },
      },
    })
    resetNewConversationState()
    const document = composerDocument([
      { type: "text", text: "画" },
      { type: "skill", name: "archify", path: "D:/skills/archify/SKILL.md", displayName: "Archify" },
      { type: "text", text: "架构图" },
    ])

    connectSessionCreationFixture()
    await useDesktopSessionStore.getState().startSession("", { document })

    expect(sendPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: session.id,
      items: document.items,
      attachments: [],
    })
  })

  it("clears the migrated structured draft after it is submitted", async () => {
    const session = emptySessionView("session-slash").session
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
          sendPrompt: vi.fn(async () => undefined),
        },
      },
    })
    resetNewConversationState()
    const document = composerDocument([
      { type: "skill", name: "archify", path: "D:/skills/archify/SKILL.md", displayName: "Archify" },
      { type: "text", text: " AI新闻" },
    ])
    useDesktopSessionStore.setState({
      composerDraftsByScope: {
        "new-conversation": {
          document,
          attachments: [],
        },
      },
    })

    connectSessionCreationFixture()
    await useDesktopSessionStore.getState().startSession("", { document })

    expect(useDesktopSessionStore.getState().composerDraftsByScope[`session:${session.id}`]?.document).toEqual(
      emptyComposerDocument
    )
  })

  it("keeps the migrated first-prompt draft until acceptance", async () => {
    const session = emptySessionView("session-created").session
    let resolveSend!: () => void
    const sendPrompt = vi.fn(
      () => new Promise<void>((resolve) => (resolveSend = resolve))
    )
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
          sendPrompt,
        },
      },
    })
    resetNewConversationState()
    const attachment = readyAttachment("draft-first", "asset-first")
    useDesktopSessionStore.setState({
      composerDraftsByScope: {
        "new-conversation": {
          document: composerDocument([{ type: "text", text: "说明" }]),
          attachments: [attachment],
        },
      },
    })

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore
      .getState()
      .startSession("说明", { attachments: [attachment] })
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
    const draftWhileSending =
      useDesktopSessionStore.getState().composerDraftsByScope[`session:${session.id}`]
    resolveSend()
    await starting

    expect(draftWhileSending).toEqual({ document: composerDocument([{ type: "text", text: "说明" }]), attachments: [attachment] })
    expect(useDesktopSessionStore.getState().composerDraftsByScope[`session:${session.id}`]).toEqual({ document: emptyComposerDocument, attachments: [] })
  })

  it("keeps the new-conversation attachment draft when create fails", async () => {
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => {
            throw new Error("create failed")
          }),
        },
      },
    })
    resetNewConversationState()
    const attachment = readyAttachment("draft-first", "asset-first")
    const draft = {
      document: composerDocument([{ type: "text", text: "说明" }]),
      attachments: [attachment],
    }
    useDesktopSessionStore.setState({
      composerDraftsByScope: { "new-conversation": draft },
    })

    connectSessionCreationFixture()
    await expect(
      useDesktopSessionStore.getState().startSession("说明", { attachments: [attachment] })
    ).rejects.toMatchObject({ message: "创建结果待核对。", cause: { message: expect.stringContaining("create failed") } })

    expect(useDesktopSessionStore.getState().composerDraftsByScope["new-conversation"]).toEqual(
      draft
    )
  })

  it("moves the draft once to the created session when opening it fails", async () => {
    const session = emptySessionView("session-created").session
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => {
            throw new Error("open failed")
          }),
          sendPrompt,
        },
      },
    })
    resetNewConversationState()
    const attachment = readyAttachment("draft-first", "asset-first")
    useDesktopSessionStore.setState({
      composerDraftsByScope: {
        "new-conversation": {
          document: composerDocument([{ type: "text", text: "说明" }]),
          attachments: [attachment],
        },
      },
    })

    connectSessionCreationFixture()
    await expect(
      useDesktopSessionStore.getState().startSession("说明", { attachments: [attachment] })
    ).rejects.toThrow("open failed")

    expect(sendPrompt).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({
      [`session:${session.id}`]: {
        document: composerDocument([{ type: "text", text: "说明" }]),
        attachments: [attachment],
      },
    })
  })

  it("keeps the migrated text and ready cards when first-prompt sending fails", async () => {
    const session = emptySessionView("session-created").session
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => emptySessionView(session.id, 1)),
          sendPrompt: vi.fn(async () => {
            throw new Error("send failed")
          }),
        },
      },
    })
    resetNewConversationState()
    const attachment = readyAttachment("draft-first", "asset-first")
    useDesktopSessionStore.setState({
      composerDraftsByScope: {
        "new-conversation": {
          document: composerDocument([{ type: "text", text: "说明" }]),
          attachments: [attachment],
        },
      },
    })

    connectSessionCreationFixture()
    await expect(
      useDesktopSessionStore.getState().startSession("说明", { attachments: [attachment] })
    ).rejects.toMatchObject({ message: "发送结果待核对。", cause: { message: expect.stringContaining("send failed") } })

    expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({
      [`session:${session.id}`]: {
        document: composerDocument([{ type: "text", text: "说明" }]),
        attachments: [attachment],
      },
    })
  })

  it("does not let a late create steal the primary subscription", async () => {
    const sessionA = emptySessionView("session-a").session
    let resolveCreate!: (session: typeof sessionA) => void
    const create = vi.fn(
      () =>
        new Promise<typeof sessionA>((resolve) => {
          resolveCreate = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary,
          sendPrompt: vi.fn(async () => undefined),
        },
      },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("start A")
    const outcome = expect(starting).rejects.toThrow(/原会话选择/)
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await useDesktopSessionStore.getState().openSession("session-b")
    resolveCreate(sessionA)
    await outcome

    expect(useDesktopSessionStore.getState().activeSessionId).toBe("session-b")
    expect(openTemporary).toHaveBeenCalledTimes(1)
    expect(openTemporary).toHaveBeenCalledWith("session-b")
  })

  it("keeps the first optimistic prompt until the transcript projects its user content", async () => {
    const session = emptySessionView("session-created").session
    let resolvePrompt!: () => void
    const sendPrompt = vi.fn<
      (input: { id: string; sessionId: string; content: string }) => Promise<void>
    >(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve
        })
    )
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1)),
          sendPrompt,
        },
      },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("first prompt")
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
    const inputId = sendPrompt.mock.calls[0]![0].id

    expect(useDesktopSessionStore.getState().activeSessionId).toBe(session.id)
    expect(selectActiveSessionSending(useDesktopSessionStore.getState())).toBe(true)

    useDesktopSessionStore.getState().applySessionUpdate(emptySessionView(session.id, 2))

    expect(selectActiveSessionSending(useDesktopSessionStore.getState())).toBe(true)

    resolvePrompt()
    await starting

    expect(useDesktopSessionStore.getState().sessionRuntimes[session.id]).toMatchObject({
      pendingPromptSubmissions: {
        [inputId]: expect.objectContaining({ phase: "accepted" }),
      },
    })
    expect(selectActiveSessionSending(useDesktopSessionStore.getState())).toBe(false)

    const confirmed = emptySessionView(session.id, 3)
    confirmed.libraryID = "fixture-library"
    confirmed.inputs = [{ id: inputId }] as DesktopSessionView["inputs"]
    useDesktopSessionStore.getState().applySessionUpdate(confirmed)

    expect(
      useDesktopSessionStore.getState().sessionRuntimes[session.id]?.pendingPromptSubmissions
    ).toHaveProperty(inputId)

    confirmed.messages = [{
      id: "message-confirmed",
      sessionId: session.id,
      seq: 1,
      role: "user",
      inputId,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }]
    useDesktopSessionStore.getState().applySessionUpdate(confirmed)

    expect(
      useDesktopSessionStore.getState().sessionRuntimes[session.id]?.pendingPromptSubmissions
    ).toHaveProperty(inputId)
    confirmed.cursor = 4
    confirmed.parts = [{
      id: "part-confirmed",
      sessionId: session.id,
      messageId: "message-confirmed",
      seq: 1,
      type: "text",
      status: "completed",
      text: "first prompt",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }]
    useDesktopSessionStore.getState().applySessionUpdate(confirmed)

    expect(
      useDesktopSessionStore.getState().sessionRuntimes[session.id]?.pendingPromptSubmissions
    ).toEqual({})
  })

  it("keeps a new blank conversation writable when an older create resolves", async () => {
    const oldSession = emptySessionView("session-old").session
    const newSession = emptySessionView("session-new").session
    const createResolvers: Array<(session: typeof oldSession) => void> = []
    const create = vi.fn(
      () =>
        new Promise<typeof oldSession>((resolve) => {
          createResolvers.push(resolve)
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture, sessions: { create, openTemporary, sendPrompt, unbindHostSession: vi.fn(async () => undefined) } },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const oldStarting = useDesktopSessionStore.getState().startSession("old prompt")
    const oldOutcome = expect(oldStarting).rejects.toThrow(/原会话选择/)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    await useDesktopSessionStore.getState().startNewConversation()

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: null,
      newConversationRuntime: { operations: {} },
    })
    expect(selectNewConversationSending(useDesktopSessionStore.getState())).toBe(false)

    const newStarting = useDesktopSessionStore.getState().startSession("new prompt")
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    const newOperationId = Object.keys(
      useDesktopSessionStore.getState().newConversationRuntime.operations
    )[0]

    createResolvers[0]!(oldSession)
    await oldOutcome

    expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
    expect(selectNewConversationSending(useDesktopSessionStore.getState())).toBe(true)
    expect(newOperationId).toBeDefined()
    expect(openTemporary).not.toHaveBeenCalledWith(oldSession.id)
    expect(sendPrompt).not.toHaveBeenCalled()

    createResolvers[1]!(newSession)
    await newStarting
  })

  it("keeps the first prompt pending when a background creation completes", async () => {
    const session = emptySessionView("session-background").session
    let resolveCreate!: (created: DesktopSessionView["session"]) => void
    const create = vi.fn(
      () =>
        new Promise<DesktopSessionView["session"]>((resolve) => {
          resolveCreate = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary,
          sendPrompt: vi.fn(async () => undefined),
          unbindHostSession: vi.fn(async () => undefined),
        },
      },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("background prompt")
    const outcome = expect(starting).rejects.toThrow(/原会话选择/)
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await useDesktopSessionStore.getState().startNewConversation()
    resolveCreate(session)
    await outcome

    const backgroundRuntime = useDesktopSessionStore.getState().sessionRuntimes[session.id]
    expect(Object.values(backgroundRuntime?.pendingPromptSubmissions ?? {})).toContainEqual(
      expect.objectContaining({ sessionId: session.id, content: "background prompt", phase: "failed" })
    )
    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: null,
      newConversationRuntime: { operations: {} },
    })
    expect(selectNewConversationSending(useDesktopSessionStore.getState())).toBe(false)
  })

  it("does not let a pending create reclaim a conversation started from another session", async () => {
    const created = emptySessionView("session-created").session
    const source = emptySessionView("session-source").session
    source.metadata = { runtime: { approvalMode: "auto_review", workMode: "plan" } }
    let resolveCreate!: (session: typeof created) => void
    const create = vi.fn(
      () =>
        new Promise<typeof created>((resolve) => {
          resolveCreate = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary,
          sendPrompt: vi.fn(async () => undefined),
          unbindHostSession: vi.fn(async () => undefined),
        },
      },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("older prompt")
    const outcome = expect(starting).rejects.toThrow(/原会话选择/)
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await useDesktopSessionStore.getState().startConversationFrom(source)

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: null,
      newConversationRuntime: { operations: {} },
      selectedModel: source.model,
      newSessionModes: { permissionMode: "auto_review", workMode: "plan" },
    })
    expect(selectNewConversationSending(useDesktopSessionStore.getState())).toBe(false)

    resolveCreate(created)
    await outcome

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: null,
      sessionView: null,
    })
    expect(selectNewConversationSending(useDesktopSessionStore.getState())).toBe(false)
    expect(openTemporary).not.toHaveBeenCalledWith(created.id)
  })

  it("does not let an older open snapshot replace a newer SSE view", async () => {
    let resolveOpen!: (view: DesktopSessionView) => void
    const openTemporary = vi.fn(
      () =>
        new Promise<DesktopSessionView>((resolve) => {
          resolveOpen = resolve
        })
    )
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { openTemporary } } })
    resetNewConversationState()

    const opening = useDesktopSessionStore.getState().openSession("session-1")
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledWith("session-1"))
    useDesktopSessionStore.getState().applySessionUpdate(emptySessionView("session-1", 5))
    resolveOpen(emptySessionView("session-1", 2))
    await opening

    expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(5)
  })

  it("keeps the reopened session runtime scoped to the active session", async () => {
    const oldRuntime = {
      ...createEmptySessionRuntime(),
      pendingPromptSubmissions: {
        "input-old": {
          id: "input-old",
          sessionId: "session-old",
          items: [{ type: "text" as const, text: "old prompt" }],
          content: "old prompt",
          attachments: [],
          createdAt: 1,
          phase: "failed" as const,
          placement: "transcript" as const,
          error: "old error",
        },
      },
    }
    const reopenedRuntime = beginOperation(
      {
        ...createEmptySessionRuntime(),
        pendingPromptSubmissions: {
          "input-new": {
            id: "input-new",
            sessionId: "session-new",
            items: [{ type: "text" as const, text: "new prompt" }],
            content: "new prompt",
            attachments: [],
            createdAt: 2,
            phase: "submitting",
            placement: "queue",
          },
        },
        pendingPromptEdit: {
          id: "edit-new",
          sessionId: "session-new",
          sourceMessageId: "message-new",
          items: [{ type: "text" as const, text: "edited prompt" }],
          content: "edited prompt",
          attachments: [],
        },
        queuedPromptActions: {
          "session-new:run-new": {
            sessionId: "session-new",
            inputId: "input-queued",
            runId: "run-new",
            kind: "cancel",
            phase: "failed",
            error: "cancel error",
          },
        },
      },
      {
        id: "input-new",
        kind: "send-prompt",
        sessionId: "session-new",
        startedAt: 2,
      }
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({
      activeSessionId: "session-old",
      sessionView: emptySessionView("session-old", 1),
      sessionRuntimes: {
        "session-old": oldRuntime,
        "session-new": reopenedRuntime,
      },
    })

    await useDesktopSessionStore.getState().openSession("session-new")

    expect(useDesktopSessionStore.getState().activeSessionId).toBe("session-new")
    expect(selectActiveSessionSending(useDesktopSessionStore.getState())).toBe(true)
    expect(useDesktopSessionStore.getState().sessionRuntimes["session-new"]).toMatchObject({
      pendingPromptSubmissions: {
        "input-new": expect.objectContaining({ content: "new prompt", phase: "submitting" }),
      },
      pendingPromptEdit: expect.objectContaining({ id: "edit-new" }),
      queuedPromptActions: {
        "session-new:run-new": expect.objectContaining({ phase: "failed" }),
      },
    })
    expect(
      useDesktopSessionStore.getState().sessionRuntimes["session-new"]?.pendingPromptSubmissions
    ).not.toHaveProperty("input-old")
  })

  it("only lets the latest same-session open request apply its snapshot", async () => {
    const resolvers: Array<(view: DesktopSessionView) => void> = []
    const openTemporary = vi.fn(
      () =>
        new Promise<DesktopSessionView>((resolve) => {
          resolvers.push(resolve)
        })
    )
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { openTemporary } } })
    resetNewConversationState()

    const firstOpening = useDesktopSessionStore.getState().openSession("session-1")
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(1))
    const secondOpening = useDesktopSessionStore.getState().openSession("session-1")
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(2))

    resolvers[0]!(emptySessionView("session-1", 20))
    await firstOpening

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: "session-1",
      sessionView: null,
    })
    expect(selectActiveSessionOpening(useDesktopSessionStore.getState())).toBe(true)

    resolvers[1]!(emptySessionView("session-1", 2))
    await secondOpening

    expect(useDesktopSessionStore.getState().sessionView?.cursor).toBe(2)
  })

  it("does not let the first A open win after A/B/A navigation", async () => {
    const aResolvers: Array<(view: DesktopSessionView) => void> = []
    const openTemporary = vi.fn((sessionId: string) => {
      if (sessionId === "session-b") return Promise.resolve(emptySessionView(sessionId, 5))
      return new Promise<DesktopSessionView>((resolve) => {
        aResolvers.push(resolve)
      })
    })
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { openTemporary } } })
    resetNewConversationState()

    const firstA = useDesktopSessionStore.getState().openSession("session-a")
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(1))
    await useDesktopSessionStore.getState().openSession("session-b")
    const secondA = useDesktopSessionStore.getState().openSession("session-a")
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledTimes(3))

    aResolvers[0]!(emptySessionView("session-a", 30))
    await firstA
    aResolvers[1]!(emptySessionView("session-a", 3))
    await secondA

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: "session-a",
      sessionView: { cursor: 3, session: { id: "session-a" } },
    })
  })

  it("does not let a late fork steal the primary subscription", async () => {
    const source = emptySessionView("session-a").session
    const forked = { ...emptySessionView("session-fork").session, title: "forked" }
    let resolveFork!: (session: typeof forked) => void
    const fork = vi.fn(
      () =>
        new Promise<typeof forked>((resolve) => {
          resolveFork = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { fork, openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ sessions: [source], activeSessionId: source.id })

    const forking = useDesktopSessionStore.getState().forkSession(source.id)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce())
    await useDesktopSessionStore.getState().openSession("session-b")
    resolveFork(forked)
    await forking

    expect(openTemporary).toHaveBeenCalledTimes(1)
    expect(openTemporary).toHaveBeenCalledWith("session-b")
    expect(useDesktopSessionStore.getState().sessions).toContainEqual(expect.objectContaining(forked))
  })

  it("does not let a late fork steal the primary subscription after A/B/A navigation", async () => {
    const source = emptySessionView("session-a").session
    const forked = { ...emptySessionView("session-fork").session, title: "forked" }
    let resolveFork!: (session: typeof forked) => void
    const fork = vi.fn(
      () =>
        new Promise<typeof forked>((resolve) => {
          resolveFork = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId, 1))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { fork, openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ sessions: [source], activeSessionId: source.id })

    const forking = useDesktopSessionStore.getState().forkSession(source.id)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce())
    await useDesktopSessionStore.getState().openSession("session-b")
    await useDesktopSessionStore.getState().openSession(source.id)
    resolveFork(forked)
    await forking

    expect(openTemporary).toHaveBeenCalledTimes(2)
    expect(openTemporary).toHaveBeenNthCalledWith(1, "session-b")
    expect(openTemporary).toHaveBeenNthCalledWith(2, source.id)
    expect(useDesktopSessionStore.getState().activeSessionId).toBe(source.id)
    expect(useDesktopSessionStore.getState().sessions).toContainEqual(expect.objectContaining(forked))
  })

  it("invalidates a pending fork when archiving its current primary session", async () => {
    const source = emptySessionView("session-a").session
    const archived = { ...source, status: "archived" as const }
    const forked = emptySessionView("session-fork").session
    let resolveFork!: (session: typeof forked) => void
    let resolveArchive!: (session: typeof archived) => void
    const fork = vi.fn(
      () =>
        new Promise<typeof forked>((resolve) => {
          resolveFork = resolve
        })
    )
    const archive = vi.fn(
      () =>
        new Promise<typeof archived>((resolve) => {
          resolveArchive = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { fork, archive, openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ sessions: [source], activeSessionId: source.id })

    const forking = useDesktopSessionStore.getState().forkSession(source.id)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce())
    const archiving = useDesktopSessionStore.getState().archiveSession(source.id)
    await vi.waitFor(() => expect(archive).toHaveBeenCalledWith(source.id))
    resolveFork(forked)
    await forking
    resolveArchive(archived)
    await archiving

    expect(openTemporary).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
  })

  it("invalidates a pending fork when deleting its current primary session", async () => {
    const source = emptySessionView("session-a").session
    const forked = emptySessionView("session-fork").session
    let resolveFork!: (session: typeof forked) => void
    let resolveDelete!: (sessionIds: string[]) => void
    const fork = vi.fn(
      () =>
        new Promise<typeof forked>((resolve) => {
          resolveFork = resolve
        })
    )
    const remove = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveDelete = resolve
        })
    )
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { fork, delete: remove, openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ sessions: [source], activeSessionId: source.id })

    const forking = useDesktopSessionStore.getState().forkSession(source.id)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce())
    const deleting = useDesktopSessionStore.getState().deleteSession(source.id)
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(source.id))
    resolveFork(forked)
    await forking
    resolveDelete([source.id])
    await deleting

    expect(openTemporary).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
  })

  it("drops goal state for the sessions that deleteSession removed", async () => {
    const source = emptySessionView("session-a").session
    const other = emptySessionView("session-b").session
    const remove = vi.fn(async () => [source.id])
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { delete: remove, openTemporary } } })
    resetNewConversationState()
    const goalFor = (sessionId: string) => ({
      id: `g-${sessionId}`,
      sessionId,
      objective: "测试目标",
      objectiveVersion: 1,
      revision: 0,
      status: "active" as const,
      maxAutoTurns: 20,
      usage: { knownTokens: 0, incomplete: false, unknownAttempts: 0, partialAttempts: 0, inFlightAttempts: 0, runTimeMs: 0, seq: 0, updatedAt: 1 },
      autoTurnsUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    const composer = { mode: false, busy: false, error: null, maxAutoTurns: 20 }
    useDesktopSessionStore.setState({
      sessions: [source, other],
      activeSessionId: source.id,
      goalsBySession: { [source.id]: goalFor(source.id), [other.id]: goalFor(other.id) },
      goalComposersByScope: { [`session:${source.id}`]: composer, [`session:${other.id}`]: composer },
    })

    await useDesktopSessionStore.getState().deleteSession(source.id)

    const state = useDesktopSessionStore.getState()
    // 被删会话的目标状态要回收，其他会话的必须保留。
    expect(state.goalsBySession[source.id]).toBeUndefined()
    expect(state.goalsBySession[other.id]).toBeDefined()
    expect(state.goalComposersByScope[`session:${source.id}`]).toBeUndefined()
    expect(state.goalComposersByScope[`session:${other.id}`]).toBeDefined()
  })

  it("does not restore fork navigation ownership after a current-session archive fails", async () => {
    const source = emptySessionView("session-a").session
    const forked = emptySessionView("session-fork").session
    let resolveFork!: (session: typeof forked) => void
    const fork = vi.fn(
      () =>
        new Promise<typeof forked>((resolve) => {
          resolveFork = resolve
        })
    )
    const archive = vi.fn(async () => {
      throw new Error("archive failed")
    })
    const openTemporary = vi.fn(async (sessionId: string) => emptySessionView(sessionId))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { fork, archive, openTemporary } } })
    resetNewConversationState()
    useDesktopSessionStore.setState({ sessions: [source], activeSessionId: source.id })

    const forking = useDesktopSessionStore.getState().forkSession(source.id)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce())
    const archiving = useDesktopSessionStore.getState().archiveSession(source.id)
    await vi.waitFor(() => expect(archive).toHaveBeenCalledWith(source.id))
    resolveFork(forked)
    await forking
    await expect(archiving).rejects.toThrow("archive failed")

    expect(openTemporary).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().activeSessionId).toBe(source.id)
  })

  it("keeps the created session visible and records its first prompt failure", async () => {
    const session = emptySessionView("session-created").session
    let resolveCreate!: (value: typeof session) => void
    const create = vi.fn(
      () =>
        new Promise<typeof session>((resolve) => {
          resolveCreate = resolve
        })
    )
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary: vi.fn(async (sessionId: string) => emptySessionView(sessionId)),
          sendPrompt: vi.fn(async () => {
            throw new Error("first prompt failed")
          }),
        },
      },
    })
    resetNewConversationState()

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("first prompt")
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    resolveCreate(session)

    await expect(starting).rejects.toMatchObject({ message: "发送结果待核对。", cause: { message: expect.stringContaining("first prompt failed") } })

    const runtime = useDesktopSessionStore.getState().sessionRuntimes[session.id]
    expect(useDesktopSessionStore.getState().sessions).toContainEqual(expect.objectContaining({ id: session.id }))
    expect(Object.values(runtime?.operations ?? {})).toContainEqual(
      expect.objectContaining({ kind: "send-prompt", phase: "failed" })
    )
    expect(Object.values(runtime?.pendingPromptSubmissions ?? {})).toContainEqual(
      expect.objectContaining({ phase: "failed", error: "发送结果待核对。" })
    )
  })

  it("passes the previous context window when refreshing after a session model switch", async () => {
    const view = emptySessionView("session-model-switch")
    const previousSnapshot = {
      model: "old-model",
      contextWindow: 200_000,
      estimatedInputTokens: 90_000,
      percentFull: 0.45,
      estimator: "heuristic_v1" as const,
      buckets: [],
      tips: [],
      computedAt: new Date().toISOString(),
      source: "session_cache" as const,
    }
    const getContextUsage = vi.fn(async () => previousSnapshot)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          updateModel: vi.fn(async () => ({
            ...view.session,
            model: "small-model",
            metadata: { runtime: { model: "small-model", provider: "small-provider" } },
          })),
          getContextUsage,
        },
      },
    })
    useDesktopSessionStore.setState({
      activeSessionId: view.session.id,
      sessionView: view,
      sessions: [view.session],
      contextUsageSnapshot: previousSnapshot,
    })

    await useDesktopSessionStore.getState().updateSessionModel(view.session.id, {
      id: "small-model",
      label: "Small",
      provider: "Small",
      providerName: "small-provider",
    })
    await vi.waitFor(() => expect(getContextUsage).toHaveBeenCalledOnce())

    expect(getContextUsage).toHaveBeenCalledWith({
      cwd: view.session.cwd,
      sessionId: view.session.id,
      refresh: true,
      previousContextWindow: 200_000,
    })
  })

  it("chooses a new conversation model without changing global provider settings", async () => {
    const setDefaultModel = vi.fn()
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { setDefaultModel } } })
    resetNewConversationState()
    await useDesktopSessionStore.getState().selectModel({
      id: "chosen-model", label: "Chosen", provider: "Chosen", providerName: "chosen-provider",
    })
    expect(useDesktopSessionStore.getState()).toMatchObject({
      selectedModel: "chosen-model",
      selectedProvider: "chosen-provider",
      defaultModel: "test-model",
      defaultProvider: null,
    })
    expect(setDefaultModel).not.toHaveBeenCalled()
  })

  it("keeps the newer session model when update responses arrive out of order", async () => {
    const view = emptySessionView("session-model-race")
    const resolvers: Array<(value: typeof view.session) => void> = []
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {
      updateModel: () => new Promise<typeof view.session>((resolve) => resolvers.push(resolve)),
      getContextUsage: vi.fn(async () => null),
    } } })
    useDesktopSessionStore.setState({
      activeSessionId: view.session.id,
      sessionView: view,
      sessions: [view.session],
    })
    const select = (id: string) => useDesktopSessionStore.getState().updateSessionModel(view.session.id, {
      id, label: id, provider: "Provider", providerName: "provider",
    })
    const older = select("model-b")
    const newer = select("model-c")
    resolvers[1]!({ ...view.session, model: "model-c", metadata: { runtime: { model: "model-c", provider: "provider" } } })
    await newer
    resolvers[0]!({ ...view.session, model: "model-b", metadata: { runtime: { model: "model-b", provider: "provider" } } })
    await older
    expect(useDesktopSessionStore.getState().selectedModel).toBe("model-c")
  })

  it("does not let an older same-session usage refresh overwrite a newer response", async () => {
    const view = emptySessionView("session-usage-race")
    const resolvers: Array<(value: unknown) => void> = []
    const getContextUsage = vi.fn(
      () => new Promise<unknown>((resolve) => resolvers.push(resolve))
    )
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { getContextUsage } } })
    useDesktopSessionStore.setState({
      activeSessionId: view.session.id,
      sessionView: view,
      sessions: [view.session],
    })
    const snapshot = (model: string, tokens: number) => ({
      model,
      contextWindow: 100_000,
      estimatedInputTokens: tokens,
      percentFull: tokens / 100_000,
      estimator: "heuristic_v1" as const,
      buckets: [],
      tips: [],
      computedAt: new Date().toISOString(),
      source: "live_assembly" as const,
    })

    const older = useDesktopSessionStore.getState().refreshContextUsage({ refresh: true })
    const newer = useDesktopSessionStore.getState().refreshContextUsage({ refresh: true })
    await vi.waitFor(() => expect(getContextUsage).toHaveBeenCalledTimes(2))
    resolvers[1]!(snapshot("newer", 20))
    await newer
    resolvers[0]!(snapshot("older", 10))
    expect(await older).toBe(true)

    expect(useDesktopSessionStore.getState().contextUsageSnapshot?.model).toBe("newer")
  })

  it("keeps a manual context read pending until a newer background read reports its failure", async () => {
    const view = emptySessionView("session-usage-background-race")
    const requests: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
    const getContextUsage = vi.fn(
      () => new Promise<unknown>((resolve, reject) => requests.push({ resolve, reject }))
    )
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { getContextUsage } } })
    useDesktopSessionStore.setState({
      activeSessionId: view.session.id,
      sessionView: view,
      contextUsageSnapshot: null,
    })
    let settled = false
    const manual = useDesktopSessionStore.getState().refreshContextUsage({ refresh: true })
    void manual.then(() => {
      settled = true
    })
    const background = useDesktopSessionStore.getState().refreshContextUsage({ refresh: true })

    requests[0]!.resolve(null)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    requests[1]!.reject(new Error("offline"))
    expect(await background).toBe(false)
    expect(await manual).toBe(false)
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toBeNull()
  })

  it("discards an earlier session's context result without waiting for the new session", async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const getContextUsage = vi.fn(
      () => new Promise<unknown>((resolve) => resolvers.push(resolve))
    )
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { getContextUsage } } })
    const first = emptySessionView("usage-first")
    useDesktopSessionStore.setState({ activeSessionId: first.session.id, sessionView: first })
    const earlier = useDesktopSessionStore.getState().refreshContextUsage()

    const second = emptySessionView("usage-second")
    useDesktopSessionStore.setState({ activeSessionId: second.session.id, sessionView: second })
    const current = useDesktopSessionStore.getState().refreshContextUsage()
    resolvers[0]!(null)
    expect(await earlier).toBeUndefined()
    resolvers[1]!(null)
    expect(await current).toBe(false)
  })

  it("changes the new conversation's approval mode without writing global defaults", async () => {
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {} } })
    resetNewConversationState()
    await useDesktopSessionStore.getState().selectPermissionMode("ask")
    await useDesktopSessionStore.getState().selectPermissionMode("auto_review")
    expect(useDesktopSessionStore.getState()).toMatchObject({
      selectedPermissionMode: "auto_review",
      defaultPermissionMode: "ask",
    })
  })

  it("does not let an open-side project inspection overwrite a later checkout", async () => {
    const project = {
      id: "project-open-checkout",
      name: "Project Open Checkout",
      path: "D:\\code\\project-open-checkout",
      lastOpenedAt: 100,
      available: true,
    }
    const view = emptySessionView("session-open-checkout")
    view.session = {
      ...view.session,
      projectId: project.id,
      workspaceMode: "project",
      cwd: project.path,
    }
    const inspection = Promise.withResolvers<ReturnType<typeof projectDetails>>()
    const inspect = vi.fn(() => inspection.promise)
    const checkoutBranch = vi.fn(async () => projectDetails(project, "feature/new"))
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          openTemporary: vi.fn(async () => view),
        },
      },
    }, { inspect, checkoutBranch })
    useDesktopSessionStore.setState({
      projects: [project],
      selectedProject: project,
      workspaceMode: "project",
      projectOperations: {},
    })

    const opening = useDesktopSessionStore.getState().openSession(view.session.id)
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledExactlyOnceWith({ path: project.path }))
    await useDesktopSessionStore.getState().checkoutBranch("feature/new")
    expect(checkoutBranch).toHaveBeenCalledExactlyOnceWith({ path: project.path, branch: "feature/new" })
    inspection.resolve(projectDetails(project, "main"))
    await opening
    // The open action does not wait for inspection. Drain the resolved SDK reply before asserting.
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(useDesktopSessionStore.getState()).toMatchObject({
      selectedProject: project,
      branch: "feature/new",
      branches: ["feature/new"],
    })
  })

  it("does not let a late project chooser replace the project owned by an opened session", async () => {
    const projectA = {
      id: "project-late-chooser-a",
      name: "Project Late Chooser A",
      path: "D:\\code\\project-late-chooser-a",
      lastOpenedAt: 100,
      available: true,
    }
    const projectB = {
      id: "project-open-owner-b",
      name: "Project Open Owner B",
      path: "D:\\code\\project-open-owner-b",
      lastOpenedAt: 200,
      available: true,
    }
    const view = emptySessionView("session-project-owner-b")
    view.session = {
      ...view.session,
      projectId: projectB.id,
      workspaceMode: "project",
      cwd: projectB.path,
    }
    let resolveChoose!: (value: { path: string; git: boolean; branch: null; branches: string[] }) => void
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          chooseProject: vi.fn(
            () =>
              new Promise<Parameters<typeof resolveChoose>[0]>((resolve) => {
                resolveChoose = resolve
              })
          ),
          openTemporary: vi.fn(async () => view),
        },
      },
    }, { inspect: async () => projectDetails(projectB, "branch-b") })
    useDesktopSessionStore.setState({
      projects: [projectA, projectB],
      selectedProject: projectA,
      projectOperations: {},
      appOperations: {},
    })

    const choosing = useDesktopSessionStore.getState().chooseProject()
    await useDesktopSessionStore.getState().openSession(view.session.id)
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().branch).toBe("branch-b"))
    resolveChoose({ path: projectA.path, git: false, branch: null, branches: [] })
    await choosing

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: view.session.id,
      selectedProject: projectB,
      branch: "branch-b",
      branches: ["branch-b"],
    })
  })

  it("registers a local folder before creating its worktree session and binds the first submission", async () => {
    const project = {
      id: "registered-project",
      name: "repo",
      path: "D:/code/repo",
      lastOpenedAt: 100,
      available: true,
    }
    const view = emptySessionView("session-created")
    const session = {
      ...view.session,
      projectId: project.id,
      cwd: "D:/code/worktree",
      workspaceMode: "project" as const,
    }
    const inspect = vi.fn(async () => projectDetails(project, "main"))
    const create = vi.fn(async () => session)
    let resolvePrompt!: () => void
    let operationsWhenOpening: ReturnType<
      typeof useDesktopSessionStore.getState
    >["sessionRuntimes"][string]["operations"] = {}
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary: vi.fn(async () => {
            operationsWhenOpening = {
              ...useDesktopSessionStore.getState().sessionRuntimes[session.id]?.operations,
            }
            return { ...view, session }
          }),
          sendPrompt: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                resolvePrompt = resolve
              })
          ),
        },
      },
    }, { inspect })
    resetNewConversationState()
    useDesktopSessionStore.setState({
      workspaceMode: "project",
      selectedProject: { ...project, id: "local:repo", localOnly: true },
      projects: [],
    })

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("first prompt", { taskLocation: "worktree" })
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf("function"))

    expect(inspect).toHaveBeenNthCalledWith(1, { path: project.path })
    expect(inspect).toHaveBeenCalledBefore(create)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: project.id, cwd: project.path, taskLocation: "worktree" })
    )
    expect(useDesktopSessionStore.getState().selectedProject).toEqual(project)
    const runtime = useDesktopSessionStore.getState().sessionRuntimes[session.id]
    expect(Object.values(runtime?.pendingPromptSubmissions ?? {})).toContainEqual(
      expect.objectContaining({ items: [{ type: "text" as const, text: "first prompt" }],
      content: "first prompt", sessionId: session.id })
    )
    expect(Object.values(operationsWhenOpening)).toContainEqual(
      expect.objectContaining({ kind: "create-session", sessionId: session.id })
    )

    resolvePrompt()
    await starting
  })

  it("persists a session reasoning effort through sessions.updateEffort", async () => {
    const session = emptySessionView("session-1").session
    const updateEffort = vi.fn(async () => ({
      ...session,
      metadata: { runtime: { model: "m", effort: "max" } },
    }))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { updateEffort } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1" })

    await useDesktopSessionStore.getState().updateSessionEffort("session-1", "max")

    expect(updateEffort).toHaveBeenCalledWith({ sessionId: "session-1", effort: "max" })
    expect(useDesktopSessionStore.getState().selectedEffort).toBe("max")
  })

  it("applies saved plugin selection preferences to the active session view", async () => {
    const view = emptySessionView("session-1")
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {
      updatePluginSelection: async (input: { pluginAutoSelectionEnabled: boolean }) => ({
        ...view.session,
        metadata: { runtime: { pluginAutoSelectionEnabled: input.pluginAutoSelectionEnabled } },
      }),
    } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: view, sessions: [view.session] })

    await useDesktopSessionStore.getState().updateSessionPluginSelection("session-1", {
      pluginAutoSelectionEnabled: false,
    })

    expect(useDesktopSessionStore.getState().sessionView?.session.metadata).toEqual({
      runtime: { pluginAutoSelectionEnabled: false },
    })
    expect(useDesktopSessionStore.getState().sessions[0]?.metadata).toEqual({
      runtime: { pluginAutoSelectionEnabled: false },
    })
  })

  it("does not discard a pending model change when plugin selection is updated", async () => {
    const view = emptySessionView("session-1")
    let finishModel!: (value: DesktopSessionView["session"]) => void
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: {
      updateModel: () => new Promise((resolve) => { finishModel = resolve }),
      updatePluginSelection: async () => ({ ...view.session, metadata: { runtime: { pluginAutoSelectionEnabled: false } } }),
    } } })
    useDesktopSessionStore.setState({ activeSessionId: "session-1", sessionView: view, sessions: [view.session] })
    const changingModel = useDesktopSessionStore.getState().updateSessionModel("session-1", {
      id: "new-model", label: "New", providerName: "provider", provider: "Provider",
    })
    await useDesktopSessionStore.getState().updateSessionPluginSelection("session-1", { pluginAutoSelectionEnabled: false })
    finishModel({ ...view.session, model: "new-model", metadata: { runtime: { model: "new-model", pluginAutoSelectionEnabled: false } } })
    await changingModel
    expect(useDesktopSessionStore.getState().selectedModel).toBe("new-model")
  })

  it("reads the three effort states from session metadata", () => {
    const session = emptySessionView("session-effort").session
    expect(sessionEffort({ ...session, metadata: {} })).toBeNull()
    expect(sessionEffort({ ...session, metadata: { runtime: { effort: "" } } })).toBeNull()
    expect(sessionEffort({ ...session, metadata: { runtime: { effort: "high" } } })).toBe("high")
  })

  it("normalizes the selected effort and clears it for blank input", () => {
    useDesktopSessionStore.getState().selectEffort(" high ")
    expect(useDesktopSessionStore.getState().selectedEffort).toBe("high")

    useDesktopSessionStore.getState().selectEffort("   ")
    expect(useDesktopSessionStore.getState().selectedEffort).toBeNull()
  })

  it("syncs the selected effort from the applied session view", () => {
    const view = emptySessionView("session-effort-view")
    view.session.metadata = { runtime: { effort: "high" } }
    useDesktopSessionStore.setState({ activeSessionId: view.session.id })

    useDesktopSessionStore.getState().applySessionUpdate(view)

    expect(useDesktopSessionStore.getState().selectedEffort).toBe("high")
  })

  it("syncs the selected effort when opening a session", async () => {
    const session = {
      ...emptySessionView("session-effort-open").session,
      metadata: { runtime: { effort: "high" } },
    }
    const openTemporary = vi.fn(async () => ({ ...emptySessionView("session-effort-open", 1), session }))
    stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { openTemporary } } })

    await useDesktopSessionStore.getState().openSession("session-effort-open")

    expect(useDesktopSessionStore.getState().selectedEffort).toBe("high")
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

describe("desktop session store outside-project mode", () => {
  beforeEach(() => resetDesktopSessionStore())
  it("uses the daemon's managed directory when creating a session without a project id", async () => {
    const session = {
      id: "session-outside-project",
      workspaceMode: "outside_project" as const,
      cwd: "C:\\Users\\tester\\Documents\\Vykor\\2026-08-24\\x1",
      title: "",
      model: "deepseek-chat",
      status: "idle" as const,
      metadata: { desktop: { workspaceMode: "outside_project" } },
      createdAt: 1,
      updatedAt: 1,
    }
    const create = vi.fn(async () => session)
    const sendPrompt = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create,
          openTemporary: vi.fn(async () => ({
            cursor: 0,
            syncStatus: "connected" as const,
            session,
            inputs: [],
            messages: [],
            parts: [],
            runs: [],
            tasks: [],
            permissions: [],
          })),
          sendPrompt,
        },
      },
    })
    useDesktopSessionStore.setState({
      projects: [],
      sessions: [],
      archivedSessions: [],
      workspaceMode: "outside_project",
      selectedProject: null,
      selectedModel: "deepseek-chat",
      selectedProvider: "deepseek",
      defaultModel: "deepseek-chat",
      defaultProvider: "deepseek",
      selectedPermissionMode: "ask",
      selectedEffort: null,
      activeSessionId: null,
      sessionView: null,
    })

    connectSessionCreationFixture()
    await useDesktopSessionStore.getState().startSession("总结今天的安排")

    expect(create).toHaveBeenCalledWith({
      model: "deepseek-chat",
      provider: "deepseek",
    })
    expect(sendPrompt).toHaveBeenCalledWith({
      id: expect.any(String),
      sessionId: "session-outside-project",
      items: [{ type: "text", text: "总结今天的安排" }],
      attachments: [],
    })
    expect(useDesktopSessionStore.getState()).toMatchObject({
      workspaceMode: "outside_project",
      selectedProject: null,
      activeSessionId: "session-outside-project",
      sessions: [
        {
          id: "session-outside-project",
          workspaceMode: "outside_project",
        },
      ],
    })
  })

  it("marks the first prompt as failed when the new session rejects it", async () => {
    const session = {
      id: "session-first-prompt-fails",
      projectId: "auto-generated-workspace-project",
      workspaceMode: "outside_project" as const,
      cwd: "C:\\Users\\tester\\Documents\\Vykor\\2026-08-24\\x2",
      title: "",
      model: "deepseek-chat",
      status: "idle" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => session),
          openTemporary: vi.fn(async () => ({
            cursor: 0,
            syncStatus: "connected" as const,
            session,
            inputs: [],
            messages: [],
            parts: [],
            runs: [],
            tasks: [],
            permissions: [],
          })),
          sendPrompt: vi.fn(async () => {
            throw new Error("发送失败")
          }),
        },
      },
    })
    useDesktopSessionStore.setState({
      projects: [],
      sessions: [],
      archivedSessions: [],
      workspaceMode: "outside_project",
      selectedProject: null,
      selectedModel: "deepseek-chat",
      selectedProvider: "deepseek",
      defaultModel: "deepseek-chat",
      defaultProvider: "deepseek",
      selectedPermissionMode: "ask",
      selectedEffort: null,
      activeSessionId: null,
      sessionView: null,
    })

    connectSessionCreationFixture()
    await expect(useDesktopSessionStore.getState().startSession("第一条消息")).rejects.toMatchObject({
      message: "发送结果待核对。", cause: { message: expect.stringContaining("发送失败") },
    })

    expect(onlyPendingPromptSubmission()).toMatchObject({
      sessionId: session.id,
      items: [{ type: "text" as const, text: "第一条消息" }],
      content: "第一条消息",
      phase: "failed",
      error: "发送结果待核对。",
    })
  })

  it("reconciles local prompt state when reopening a session snapshot", async () => {
    const view = emptySessionView("session-reopen", 4)
    view.inputs = [
      {
        id: "input-confirmed",
        sessionId: "session-reopen",
        seq: 1,
        delivery: "queue",
        items: [{ type: "text" as const, text: "confirmed" }],
        content: "confirmed",
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ]
    view.messages = [{
      id: "message-confirmed",
      sessionId: "session-reopen",
      seq: 1,
      role: "user",
      inputId: "input-confirmed",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }]
    view.parts = [{
      id: "part-confirmed",
      sessionId: "session-reopen",
      messageId: "message-confirmed",
      seq: 1,
      type: "text",
      status: "completed",
      text: "confirmed",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }]
    view.runs = [
      {
        id: "run-finished",
        sessionId: "session-reopen",
        inputId: "input-confirmed",
        status: "interrupted",
        metadata: {},
        createdAt: 1,
        updatedAt: 2,
      },
    ]
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          openTemporary: vi.fn(async () => view),
        },
      },
    })
    useDesktopSessionStore.setState({
      activeSessionId: null,
      sessionView: null,
      sessionRuntimes: {
        "session-reopen": {
          ...createEmptySessionRuntime(),
          pendingPromptSubmissions: {
            "input-confirmed": {
              id: "input-confirmed",
              sessionId: "session-reopen",
              items: [{ type: "text" as const, text: "confirmed" }],
              content: "confirmed",
              attachments: [],
              createdAt: 1,
              phase: "accepted",
              placement: "transcript",
            },
          },
          queuedPromptActions: {
            "session-reopen:run-finished": {
              sessionId: "session-reopen",
              inputId: "input-confirmed",
              runId: "run-finished",
              kind: "promote",
              phase: "acknowledged",
            },
          },
        },
      },
    })

    await useDesktopSessionStore.getState().openSession("session-reopen")

    expect(sessionRuntime("session-reopen").pendingPromptSubmissions).toEqual({})
    expect(sessionRuntime("session-reopen").queuedPromptActions).toEqual({})
  })

  it("does not let a late new-session snapshot overwrite a session opened afterward", async () => {
    const sessionA = emptySessionView("session-a").session
    const viewA = { ...emptySessionView("session-a", 1), session: sessionA }
    const viewB = emptySessionView("session-b", 2)
    let resolveViewA!: (view: DesktopSessionView) => void
    const openTemporary = vi.fn((sessionId: string) =>
      sessionId === "session-a"
        ? new Promise<DesktopSessionView>((resolve) => {
            resolveViewA = resolve
          })
        : Promise.resolve(viewB)
    )
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          create: vi.fn(async () => sessionA),
          openTemporary,
          sendPrompt: vi.fn(async () => undefined),
        },
      },
    })
    useDesktopSessionStore.setState({
      projects: [],
      sessions: [],
      archivedSessions: [],
      workspaceMode: "outside_project",
      selectedProject: null,
      selectedModel: "test-model",
      selectedProvider: null,
      defaultModel: "test-model",
      defaultProvider: null,
      selectedPermissionMode: "ask",
      selectedEffort: null,
      activeSessionId: null,
      sessionView: null,
    })

    connectSessionCreationFixture()
    const starting = useDesktopSessionStore.getState().startSession("start A")
    const outcome = expect(starting).rejects.toThrow(/原会话选择/)
    await vi.waitFor(() => expect(openTemporary).toHaveBeenCalledWith("session-a"))
    await useDesktopSessionStore.getState().openSession("session-b")
    resolveViewA(viewA)
    await outcome

    expect(useDesktopSessionStore.getState()).toMatchObject({
      activeSessionId: "session-b",
      sessionView: { session: { id: "session-b" }, cursor: 2 },
    })
    expect(Object.values(sessionRuntime("session-a").pendingPromptSubmissions)).toContainEqual(
      expect.objectContaining({ sessionId: "session-a", content: "start A", phase: "failed" })
    )
  })

  it("keeps the internal xN workspace hidden after opening a session and starting a new one", async () => {
    const session = {
      id: "session-outside-project",
      projectId: "auto-generated-workspace-project",
      workspaceMode: "outside_project" as const,
      cwd: "C:\\Users\\tester\\Documents\\Vykor\\2026-08-24\\x1",
      title: "项目外会话",
      model: "deepseek-chat",
      status: "idle" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    const unbindHostSession = vi.fn(async () => undefined)
    stubSessionOperationWindow({
      desktop: { businessData: businessDataFixture,
        sessions: {
          unbindHostSession,
          openTemporary: vi.fn(async () => ({
            cursor: 0,
            syncStatus: "connected" as const,
            session,
            inputs: [],
            messages: [],
            parts: [],
            runs: [],
            tasks: [],
            permissions: [],
          })),
        },
      },
    })
    useDesktopSessionStore.setState({
      projects: [],
      sessions: [session],
      archivedSessions: [],
      workspaceMode: "project",
      selectedProject: {
        id: session.projectId,
        name: "x1",
        path: session.cwd,
        lastOpenedAt: 1,
        available: true,
      },
      defaultModel: "deepseek-chat",
      defaultProvider: "deepseek",
      defaultPermissionMode: "ask",
      activeSessionId: null,
      sessionView: null,
    })

    await useDesktopSessionStore.getState().openSession(session.id)

    expect(useDesktopSessionStore.getState()).toMatchObject({
      workspaceMode: "outside_project",
      selectedProject: null,
      activeSessionId: session.id,
    })

    await useDesktopSessionStore.getState().startNewConversation()

    expect(unbindHostSession).toHaveBeenCalledOnce()
    expect(useDesktopSessionStore.getState()).toMatchObject({
      workspaceMode: "outside_project",
      selectedProject: null,
      activeSessionId: null,
      sessionView: null,
    })
  })
})


it("reports unavailable context reads to the caller while retaining the last usable snapshot", async () => {
  resetDesktopSessionStore()
  const view = emptySessionView("context-read-feedback")
  const snapshot = {
    model: "test-model", contextWindow: 100_000, estimatedInputTokens: 20,
    percentFull: 0.0002, estimator: "heuristic_v1" as const, buckets: [], tips: [],
    computedAt: "2026-10-29T00:00:00.000Z", source: "session_cache" as const,
  }
  const getContextUsage = vi.fn().mockRejectedValue(new Error("unavailable"))
  stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { getContextUsage } } })
  useDesktopSessionStore.setState({ activeSessionId: view.session.id, sessionView: view, contextUsageSnapshot: null })
  try {
    expect(await useDesktopSessionStore.getState().refreshContextUsage()).toBe(false)
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toBeNull()
    getContextUsage.mockResolvedValue(snapshot)
    expect(await useDesktopSessionStore.getState().refreshContextUsage()).toBe(true)
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toEqual(snapshot)
    getContextUsage.mockResolvedValue(null)
    expect(await useDesktopSessionStore.getState().refreshContextUsage()).toBe(false)
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toEqual(snapshot)
    getContextUsage.mockRejectedValue(new Error("offline"))
    expect(await useDesktopSessionStore.getState().refreshContextUsage()).toBe(false)
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toEqual(snapshot)
  } finally {
    vi.unstubAllGlobals()
  }
})
