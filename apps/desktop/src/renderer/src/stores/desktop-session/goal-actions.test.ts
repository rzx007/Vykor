import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionGoal } from "@shared/session-types"
import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import { useDesktopSessionStore } from "./store"
import { emptyGoalComposer, forgetSessionGoals } from "./goal-actions"
import { emptySessionView, resetDesktopSessionStore } from "./store-test-fixtures"
import { composerDocument, selectComposerDocumentText } from "./composer-document"
import { sidebarQuery } from "./sidebar-query"
import {
  NEW_CONVERSATION_SCOPE,
  selectDraftAttachments,
  selectDraftDocument,
  sessionComposerScope,
} from "./composer-draft-state"

const goal = (sessionId = "s1", patch: Partial<SessionGoal> = {}): SessionGoal => ({
  id: "g1",
  sessionId,
  objective: "完成测试",
  objectiveVersion: 1,
  revision: 0,
  status: "active",
  maxAutoTurns: 0,
  autoTurnsUsed: 0,
  usage: { knownTokens: 0, incomplete: false, unknownAttempts: 0, partialAttempts: 0, inFlightAttempts: 0, runTimeMs: 0, seq: 0, updatedAt: 1 },
  createdAt: 1,
  updatedAt: 1,
  ...patch,
})
const attachment = (id = "a1"): DesktopAttachmentDraft => ({
  draftId: id,
  taskId: id,
  assetId: id,
  displayName: `${id}.png`,
  declaredMediaType: "image/png",
  mediaType: "image/png",
  sizeBytes: 1,
  status: "ready",
  bytesUploaded: 1,
  progress: 1,
})
const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

describe("goal actions", () => {
  const requests = {
    getGoal: vi.fn<() => Promise<SessionGoal | null>>(),
    create: vi.fn<(input: Record<string, unknown>) => Promise<ReturnType<typeof emptySessionView>["session"]>>(),
    createGoal: vi.fn<(input: Record<string, unknown>) => Promise<SessionGoal>>(),
    updateGoal: vi.fn<(input: Record<string, unknown>) => Promise<SessionGoal>>(),
    goalAction: vi.fn<(input: Record<string, unknown>) => Promise<SessionGoal>>(),
  }
  it("shows a friendly wait message for a resume race without automatically retrying", async () => {
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal("s1", { status: "paused" }) } })
    vi.mocked(requests.goalAction).mockRejectedValueOnce(
      new Error("Error invoking remote method 'session:goal:action': VykorApiError: 请先等待用户任务结束")
    )
    await useDesktopSessionStore.getState().applyGoalAction("s1", { action: "resume" })
    expect(useDesktopSessionStore.getState().goalComposersByScope[sessionComposerScope("s1")]?.error)
      .toBe("补充消息仍在排队或处理中，请等待处理结束后再继续目标。")
    expect(requests.goalAction).toHaveBeenCalledTimes(1)
  })
  it("follows a refresh requested during a slow GET with one fresh read", async () => {
    const first = deferred<SessionGoal>();
    vi.mocked(requests.getGoal).mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(goal("s1", { usage: { ...goal().usage, knownTokens: 13, seq: 2 } }));
    const reading = useDesktopSessionStore.getState().refreshGoal("s1");
    const newer = useDesktopSessionStore.getState().refreshGoal("s1");
    expect(requests.getGoal).toHaveBeenCalledTimes(1);
    first.resolve(goal("s1", { usage: { ...goal().usage, knownTokens: 10, seq: 1 } }));
    await Promise.all([reading, newer]);
    expect(requests.getGoal).toHaveBeenCalledTimes(2);
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.usage).toMatchObject({ knownTokens: 13, seq: 2 });
  });
  it("merges usage independently from an older Goal state", async () => {
    const current = goal("s1", { revision: 8, status: "cancelled", usage: { ...goal().usage, knownTokens: 10, seq: 10 } });
    useDesktopSessionStore.setState({ goalsBySession: { s1: current } });
    vi.mocked(requests.getGoal).mockResolvedValue(goal("s1", { revision: 7, status: "active", usage: { ...goal().usage, knownTokens: 11, seq: 11 } }));
    await useDesktopSessionStore.getState().refreshGoal("s1");
    expect(useDesktopSessionStore.getState().goalsBySession.s1).toMatchObject({ revision: 8, status: "cancelled", usage: { knownTokens: 11, seq: 11 } });
    vi.mocked(requests.getGoal).mockResolvedValue(goal("s1", { revision: 9, status: "cancelled", usage: { ...goal().usage, knownTokens: 8, seq: 8 } }));
    await useDesktopSessionStore.getState().refreshGoal("s1");
    expect(useDesktopSessionStore.getState().goalsBySession.s1).toMatchObject({ revision: 9, status: "cancelled", usage: { knownTokens: 11, seq: 11 } });
  });
  beforeEach(() => {
    resetDesktopSessionStore()
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture, sessions: {} },
    })
    requests.getGoal.mockReset().mockResolvedValue(null)
    requests.create.mockReset().mockResolvedValue(emptySessionView("s1").session)
    requests.createGoal.mockReset().mockResolvedValue(goal())
    requests.updateGoal.mockReset().mockResolvedValue(goal("s1", { revision: 1 }))
    requests.goalAction.mockReset().mockResolvedValue(goal("s1", { status: "paused", revision: 1 }))
    const connection = sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", connectionId: "fixture-connection" })
    vi.spyOn(connection.platform!.projects, "gitState").mockResolvedValue({
      git: false, branch: null, branches: [],
    })
    Object.assign(connection, {
      prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-recovery" }),
      writeAccess: async () => ({ libraryID: "library", operations: ["create", "create.reconcile", "goal.write"] }),
      create: async ({ recovery: _, sessionID: __, location: ___, ...input }) => ({ status: "created", session: await requests.create(input) }),
      reconcileCreation: async () => ({ status: "not_created" }),
      goal: () => requests.getGoal(),
      goalRequest: async () => null,
      createGoal: ({ sessionID, recovery: _, attachmentDraftIDs: __, ...input }) => requests.createGoal({ sessionId: sessionID, ...input }),
      updateGoal: ({ sessionID, goalID, recovery: _, attachmentDraftIDs: __, ...input }) =>
        requests.updateGoal({ sessionId: sessionID, goalId: goalID, ...input }),
      applyGoalAction: ({ sessionID, goalID, recovery: _, ...input }) =>
        requests.goalAction({ sessionId: sessionID, goalId: goalID, ...input }),
    } satisfies Partial<typeof connection>)
    useDesktopSessionStore.setState({
      selectedModel: "test", workspaceMode: "outside_project", activeSessionId: "s1",
      sessionReadAccess: { sessionID: "s1", connection, signal: connection.signal },
      openSession: vi.fn().mockResolvedValue(undefined),
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetDesktopSessionStore()
  })
  const draft = (scope: string, text: string, files: DesktopAttachmentDraft[] = []): void => {
    useDesktopSessionStore.setState((state) => ({
      composerDraftsByScope: {
        ...state.composerDraftsByScope,
        [scope]: { document: composerDocument([{ type: "text", text }]), attachments: files },
      },
    }))
  }

  it("keeps a prior goal without original scope pending instead of preparing it again", async () => {
    const scope = sessionComposerScope("s1")
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    draft(scope, "原目标")
    requests.createGoal.mockRejectedValueOnce(new Error("reply lost"))
    await useDesktopSessionStore.getState().submitGoal(scope)
    const composer = useDesktopSessionStore.getState().goalComposersByScope[scope]!
    useDesktopSessionStore.setState({ goalComposersByScope: { [scope]: {
      ...composer, request: { ...composer.request!, recovery: undefined, libraryID: undefined },
    } } })
    const prepare = vi.spyOn(sidebarQuery.connection!, "prepare")
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(prepare).not.toHaveBeenCalled()
    expect(requests.createGoal).toHaveBeenCalledOnce()
    expect(useDesktopSessionStore.getState().goalComposersByScope[scope]?.error).toContain("缺少原会话库")
  })

  it("registers a newly chosen local folder before creating a session for a goal", async () => {
    const path = "D:/code/repo"
    const project = { id: "project-id", path, name: "repo", available: true, lastOpenedAt: 0, createdAt: 0, updatedAt: 0 }
    const connection = sidebarQuery.connection!
    const inspectProject = vi.spyOn(connection.platform!.projects, "inspect")
      .mockResolvedValue({ project, git: false, branch: null, branches: [] })
    useDesktopSessionStore.setState({
      workspaceMode: "project",
      activeSessionId: null, sessionReadAccess: undefined,
      selectedProject: { ...project, id: `local:${path}`, localOnly: true },
    })
    useDesktopSessionStore.getState().setGoalMode(NEW_CONVERSATION_SCOPE, true)
    draft(NEW_CONVERSATION_SCOPE, "完成项目检查")
    await useDesktopSessionStore.getState().submitGoal(NEW_CONVERSATION_SCOPE)

    expect(inspectProject).toHaveBeenCalledExactlyOnceWith({ path }, { signal: connection.signal })
    expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id,
    }))
    expect(useDesktopSessionStore.getState().projects).toContainEqual(project)
  })

  it("does not create a new goal after leaving and reselecting its project during access lookup", async () => {
    const project = { id: "a", path: "D:/a", name: "A", available: true, lastOpenedAt: 0 }
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    const actions = useDesktopSessionStore.getState()
    await actions.selectProject(project)
    actions.setGoalMode(NEW_CONVERSATION_SCOPE, true)
    draft(NEW_CONVERSATION_SCOPE, "检查 A")
    const connection = sidebarQuery.connection!
    const access = await connection.writeAccess()
    const wait = deferred<typeof access>()
    const lookup = vi.spyOn(connection, "writeAccess").mockReturnValueOnce(wait.promise)
    const submitting = actions.submitGoal(NEW_CONVERSATION_SCOPE)
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled())
    await actions.selectProject({ ...project, id: "b", path: "D:/b" })
    await actions.selectProject(project)
    wait.resolve(access)
    await submitting
    expect(requests.create).not.toHaveBeenCalled()
    expect(requests.createGoal).not.toHaveBeenCalled()
    expect(selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), NEW_CONVERSATION_SCOPE))).toBe("检查 A")
  })

  it.each(["creation", "goal"])("requires the original project to recover a lost %s reply", async lost => {
    const a = { id: "a", path: "D:/a", name: "A", available: true, lastOpenedAt: 0 }
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    const actions = useDesktopSessionStore.getState()
    await actions.selectProject(a)
    actions.setGoalMode(NEW_CONVERSATION_SCOPE, true)
    draft(NEW_CONVERSATION_SCOPE, "检查 A")
    if (lost === "creation") requests.create.mockRejectedValueOnce(new Error("lost"))
    else requests.createGoal.mockRejectedValueOnce(new Error("lost"))
    await actions.submitGoal(NEW_CONVERSATION_SCOPE)
    const original = useDesktopSessionStore.getState().goalComposersByScope[NEW_CONVERSATION_SCOPE]!
    const reconcile = vi.spyOn(sidebarQuery.connection!, "reconcileCreation")
    await actions.selectProject({ ...a, id: "b", path: "D:/b" })
    draft(NEW_CONVERSATION_SCOPE, "检查 B")
    await actions.submitGoal(NEW_CONVERSATION_SCOPE)
    expect(requests.create).toHaveBeenCalledTimes(1)
    expect(requests.createGoal).toHaveBeenCalledTimes(lost === "creation" ? 0 : 1)
    expect(reconcile).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().goalComposersByScope[NEW_CONVERSATION_SCOPE]?.request).toEqual(original.request)
    await actions.selectProject(a)
    draft(NEW_CONVERSATION_SCOPE, "检查 A")
    await actions.submitGoal(NEW_CONVERSATION_SCOPE)
    expect(requests.createGoal.mock.lastCall?.[0]).toMatchObject({ objective: "检查 A", requestId: original.request!.id })
  })

  it("submits an optional positive total budget and keeps invalid input in the draft", async () => {
    const scope = sessionComposerScope("s1");
    useDesktopSessionStore.getState().setGoalMode(scope, true);
    draft(scope, "目标");
    useDesktopSessionStore.getState().setGoalTokenBudget(scope, "1e3");
    await useDesktopSessionStore.getState().submitGoal(scope);
    expect(requests.createGoal).not.toHaveBeenCalled();
    expect(useDesktopSessionStore.getState().goalComposersByScope[scope]?.tokenBudget).toBe("1e3");
    useDesktopSessionStore.getState().setGoalTokenBudget(scope, "50000");
    await useDesktopSessionStore.getState().submitGoal(scope);
    expect(requests.createGoal).toHaveBeenCalledWith(expect.objectContaining({ tokenBudget: 50000 }));
  });

  it("keeps new-goal text on exit, and restores ordinary text and files after editing", () => {
    const scope = sessionComposerScope("s1")
    draft(scope, "原草稿", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    draft(scope, "新目标", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, false)
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))
    ).toBe("新目标")
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toEqual([])
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))
    ).toBe("完成测试")
    useDesktopSessionStore.getState().setGoalMode(scope, false)
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))
    ).toBe("新目标")
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toHaveLength(1)
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.objective).toBe("完成测试")
    expect(requests.updateGoal).not.toHaveBeenCalled()
    expect(requests.goalAction).not.toHaveBeenCalled()
  })

  it("keeps the ordinary annotation package after creating a goal", async () => {
    const scope = sessionComposerScope("s1")
    const annotation = {
      id: "ordinary-annotation",
      pageUrl: "https://example.test",
      target: "提交",
      selector: "#submit",
      locatorKind: "unique-id" as const,
      tagName: "button",
      role: "button",
      name: "提交",
      comment: "留待普通消息发送",
    }
    draft(scope, "创建目标")
    useDesktopSessionStore.getState().putBrowserAnnotation(scope, annotation)
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(requests.createGoal).toHaveBeenCalledWith(
      expect.objectContaining({ items: [{ type: "text", text: "创建目标" }] })
    )
    expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]?.browserAnnotations).toEqual([
      annotation,
    ])
  })

  it("exits editing and restores ordinary text and files after cancelling the goal", async () => {
    const scope = sessionComposerScope("s1")
    draft(scope, "原聊天草稿", [attachment()])
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    draft(scope, "未保存的目标修改")
    vi.mocked(requests.goalAction).mockResolvedValue(goal("s1", { status: "cancelled", revision: 1 }))
    await useDesktopSessionStore.getState().applyGoalAction("s1", { action: "cancel" })
    const state = useDesktopSessionStore.getState()
    expect(state.goalComposersByScope[scope]).toMatchObject({ mode: false, editingGoal: undefined })
    expect(selectComposerDocumentText(selectDraftDocument(state, scope))).toBe("原聊天草稿")
    expect(selectDraftAttachments(state, scope)).toHaveLength(1)
    expect(state.goalsBySession.s1?.status).toBe("cancelled")
  })

  it.each(["paused", "blocked"] as const)("saves only objective content and keeps a %s goal stopped", async (status) => {
    const scope = sessionComposerScope("s1")
    draft(scope, "普通聊天草稿", [attachment()])
    const current = goal("s1", { status, revision: 3 })
    useDesktopSessionStore.setState({ goalsBySession: { s1: current } })
    useDesktopSessionStore.getState().setGoalAutoTurns(scope, 1001)
    useDesktopSessionStore.getState().setGoalTokenBudget(scope, "invalid creation budget")
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    draft(scope, "新的完整目标")
    vi.mocked(requests.updateGoal).mockResolvedValue({
      ...current, objective: "新的完整目标", objectiveVersion: 2, revision: 4,
    })

    await useDesktopSessionStore.getState().submitGoal(scope)

    expect(requests.updateGoal).toHaveBeenCalledExactlyOnceWith({
      sessionId: "s1", goalId: "g1", requestId: expect.any(String), expectedRevision: 3,
      objective: "新的完整目标", items: [{ type: "text", text: "新的完整目标" }], attachments: [],
    })
    expect(requests.goalAction).not.toHaveBeenCalled()
    const state = useDesktopSessionStore.getState()
    expect(state.goalsBySession.s1?.status).toBe(status)
    expect(state.goalComposersByScope[scope]).toMatchObject({ mode: false, editingGoal: undefined })
    expect(selectComposerDocumentText(selectDraftDocument(state, scope))).toBe("普通聊天草稿")
    expect(selectDraftAttachments(state, scope)).toHaveLength(1)
  })

  it("preserves editing text when cancelling the goal fails", async () => {
    const scope = sessionComposerScope("s1")
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    draft(scope, "保留这份编辑草稿")
    vi.mocked(requests.goalAction).mockRejectedValue(new Error("连接失败"))
    await useDesktopSessionStore.getState().applyGoalAction("s1", { action: "cancel" })
    expect(useDesktopSessionStore.getState().goalComposersByScope[scope].mode).toBe(true)
    expect(selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))).toBe("保留这份编辑草稿")
  })

  it("retries a failed new goal in its already-created session with the same request", async () => {
    const scope = NEW_CONVERSATION_SCOPE
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    draft(scope, "目标正文", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    vi.mocked(requests.createGoal).mockRejectedValueOnce(new Error("offline"))
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(useDesktopSessionStore.getState().goalComposersByScope[scope]).toMatchObject({
      mode: true,
      busy: false,
      error: "offline",
      createdSessionId: "s1",
    })
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toHaveLength(1)
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(requests.create).toHaveBeenCalledTimes(1)
    const calls = vi.mocked(requests.createGoal).mock.calls
    expect(calls[0]![0]).toEqual(calls[1]![0])
    expect(calls[1]![0]).toMatchObject({
      items: [{ type: "text", text: "目标正文" }],
      attachments: [{ assetId: "a1" }],
    })
    expect(selectDraftDocument(useDesktopSessionStore.getState(), scope).items).toEqual([])
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toEqual([])
  })

  it("shows the maintenance operation while preserving the goal draft", async () => {
    const scope = NEW_CONVERSATION_SCOPE
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    draft(scope, "目标正文", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    vi.mocked(requests.createGoal).mockRejectedValueOnce(
      new Error("VykorApiError: Daemon operation is blocked by maintenance: 压缩上下文")
    )
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(useDesktopSessionStore.getState().goalComposersByScope[scope]?.error).toBe(
      "正在压缩上下文，请稍后重试。"
    )
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))
    ).toBe("目标正文")
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toHaveLength(1)
  })

  it("preserves ordinary attachment upload results while goal editing uses a separate draft", async () => {
    const scope = sessionComposerScope("s1")
    draft(scope, "原草稿", [{ ...attachment(), status: "uploading", assetId: undefined }])
    useDesktopSessionStore.setState((state) => ({ composerDraftsByScope: {
      ...state.composerDraftsByScope, [scope]: { ...state.composerDraftsByScope[scope]!,
        attachmentPreparation: { pending: ["reading"], error: null },
      },
    } }))
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    useDesktopSessionStore.getState().applyAttachmentUploadEvent({
      type: "success",
      draftId: "a1",
      taskId: "a1",
      assetId: "uploaded",
      displayName: "a1.png",
      mediaType: "image/png",
      sizeBytes: 1,
    })
    expect(useDesktopSessionStore.getState().composerDraftsByScope[`goal-ordinary:${scope}`]?.attachmentPreparation?.pending).toEqual(["reading"])
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(requests.updateGoal).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [], objective: "完成测试", expectedRevision: 0 })
    )
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), scope))
    ).toBe("原草稿")
    expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]?.attachmentPreparation?.pending).toEqual(["reading"])
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), scope)).toEqual([
      expect.objectContaining({ status: "ready", assetId: "uploaded" }),
    ])
  })

  it("changes request identity when attachments change but reuses the new session", async () => {
    const scope = NEW_CONVERSATION_SCOPE
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    draft(scope, "目标正文", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    vi.mocked(requests.createGoal).mockRejectedValue(new Error("offline"))
    await useDesktopSessionStore.getState().submitGoal(scope)
    draft(scope, "目标正文", [attachment("a2")])
    await useDesktopSessionStore.getState().submitGoal(scope)
    const calls = vi.mocked(requests.createGoal).mock.calls
    expect(calls[0]![0].requestId).not.toBe(calls[1]![0].requestId)
    expect(requests.create).toHaveBeenCalledTimes(1)
  })

  it("settles a submission only in its original scope after navigation", async () => {
    const waiting = deferred<SessionGoal>()
    vi.mocked(requests.createGoal).mockReturnValue(waiting.promise)
    const scope = sessionComposerScope("s1")
    draft(scope, "目标正文", [attachment()])
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    const submit = useDesktopSessionStore.getState().submitGoal(scope)
    const nextScope = sessionComposerScope("s2")
    useDesktopSessionStore.setState({ activeSessionId: "s2" })
    draft(nextScope, "不要清空这个输入", [attachment("a2")])
    waiting.resolve(goal())
    await submit
    expect(
      selectComposerDocumentText(selectDraftDocument(useDesktopSessionStore.getState(), nextScope))
    ).toBe("不要清空这个输入")
    expect(selectDraftAttachments(useDesktopSessionStore.getState(), nextScope)).toHaveLength(1)
    expect(useDesktopSessionStore.getState().goalsBySession.s2).toBeUndefined()
  })

  it("does not allow a stale read to overwrite a successful action", async () => {
    const waiting = deferred<SessionGoal>()
    vi.mocked(requests.getGoal).mockReturnValue(waiting.promise)
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    const read = useDesktopSessionStore.getState().refreshGoal("s1")
    await useDesktopSessionStore.getState().applyGoalAction("s1", { action: "pause" })
    waiting.resolve(goal())
    await read
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.status).toBe("paused")
  })

  it("hides a cancelled banner while retaining its ledger and keeps a completed result", async () => {
    vi.mocked(requests.getGoal).mockResolvedValue(null)
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    vi.mocked(requests.goalAction).mockResolvedValueOnce(
      goal("s1", { status: "cancelled", revision: 1 })
    )

    await useDesktopSessionStore.getState().applyGoalAction("s1", { action: "cancel" })
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.status).toBe("cancelled")
    expect(useDesktopSessionStore.getState().goalComposersByScope[sessionComposerScope("s1")]?.dismissedGoalId).toBe("g1")
    await useDesktopSessionStore.getState().refreshGoal("s1")
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.status).toBe("cancelled")
    vi.mocked(requests.getGoal).mockResolvedValue(goal("s1", { status: "cancelled", revision: 1, usage: { ...goal().usage, knownTokens: 12, seq: 2 } }))
    await useDesktopSessionStore.getState().refreshGoal("s1")
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.usage.knownTokens).toBe(12)

    useDesktopSessionStore.setState({ goalsBySession: { s1: goal() } })
    vi.mocked(requests.getGoal).mockResolvedValue(goal("s1", { status: "completed", revision: 2 }))
    await useDesktopSessionStore.getState().refreshGoal("s1")
    expect(useDesktopSessionStore.getState().goalsBySession.s1?.status).toBe("completed")
  })

  it("ignores goal refresh when the desktop bridge is unavailable", async () => {
    vi.stubGlobal("window", {})

    await expect(useDesktopSessionStore.getState().refreshGoal("s1")).resolves.toBeUndefined()
  })

  it("replays the original action revision after a lost response and newer snapshot", async () => {
    useDesktopSessionStore.setState({ goalsBySession: { s1: goal("s1", { status: "paused" }) } })
    vi.mocked(requests.goalAction).mockRejectedValueOnce(new Error("lost response"))
    vi.mocked(requests.getGoal).mockResolvedValue(goal("s1", { revision: 1 }))
    await useDesktopSessionStore
      .getState()
      .applyGoalAction("s1", { action: "resume", additionalAutoTurns: 20 })
    await useDesktopSessionStore.getState().refreshGoal("s1")
    await useDesktopSessionStore
      .getState()
      .applyGoalAction("s1", { action: "resume", additionalAutoTurns: 20 })
    const calls = vi.mocked(requests.goalAction).mock.calls
    expect(calls[0]![0]).toEqual(calls[1]![0])
    expect(calls[1]![0].expectedRevision).toBe(0)
  })

  it("rejects a reference-only objective without creating a session", async () => {
    const scope = NEW_CONVERSATION_SCOPE
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    useDesktopSessionStore
      .getState()
      .setComposerDraftDocument(
        scope,
        composerDocument([{ type: "context", kind: "conversation", id: "s2", displayName: "历史" }])
      )
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    await useDesktopSessionStore.getState().submitGoal(scope)
    expect(requests.create).not.toHaveBeenCalled()
    expect(requests.createGoal).not.toHaveBeenCalled()
  })

  it("carries approval, plan mode and effort into a goal-created session", async () => {
    const scope = NEW_CONVERSATION_SCOPE
    useDesktopSessionStore.setState({ activeSessionId: null, sessionReadAccess: undefined })
    draft(scope, "目标正文")
    useDesktopSessionStore.getState().setGoalMode(scope, true)
    useDesktopSessionStore.getState().selectEffort("high")
    useDesktopSessionStore.getState().selectWorkMode("plan")
    await useDesktopSessionStore.getState().selectPermissionMode("full_access")

    await useDesktopSessionStore.getState().submitGoal(scope)

    expect(requests.create).toHaveBeenCalledWith({
      model: "test",
      permissionMode: "full_access",
      workMode: "plan",
      effort: "high",
    })
  })

  it("forgets goal state for deleted sessions, including goal-mode composer scopes", () => {
    const state = {
      goalsBySession: { a: null, b: null },
      goalComposersByScope: {
        "session:a": emptyGoalComposer,
        "goal-ordinary:session:a": emptyGoalComposer,
        "session:b": emptyGoalComposer,
      },
    }

    const next = forgetSessionGoals(state, new Set(["a"]))

    expect(next.goalsBySession).not.toHaveProperty("a")
    expect(next.goalsBySession).toHaveProperty("b")
    expect(next.goalComposersByScope).not.toHaveProperty("session:a")
    expect(next.goalComposersByScope).not.toHaveProperty("goal-ordinary:session:a")
    expect(next.goalComposersByScope).toHaveProperty("session:b")
  })
})
