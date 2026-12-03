import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  preferences: {} as Record<string, unknown>,
  shown: [] as Record<string, unknown>[],
  activate: undefined as ((details: Electron.ActivationArguments) => void) | undefined,
}))
vi.mock("electron", () => ({
  Notification: class {
    static handleActivation(callback: typeof state.activate) {
      state.activate = callback
    }
    constructor(private options: Record<string, unknown>) {}
    show() {
      state.shown.push(this.options)
    }
  },
}))
vi.mock("../../settings/desktop-preferences", () => ({
  getDesktopPreferences: () => state.preferences,
  patchDesktopPreferences: (patch: Record<string, unknown>) =>
    Object.assign(state.preferences, patch),
}))

let actions: typeof import("../notification-actions")
let calls: { sessionId: string; input: unknown }[]
let approvals: { id: string; input: unknown }[]
let pending: {
  id: string
  sessionId: string
  runId: string
  toolName: string
  status: string
  payload: Record<string, unknown>
}[]
let navigations: string[]
let admit: (sessionId: string, input: unknown) => Promise<unknown>
let approve: (id: string, input: unknown) => Promise<{ status: string }>
let goal: {
  id: string
  sessionId: string
  objectiveVersion: number
  revision: number
  status: string
  wait?: { kind: string; questionId: string; objectiveVersion: number }
} | null
let goalCalls: { sessionId: string; goalId: string; input: unknown }[]
let resume: () => unknown
let currentLibrary: string
let lifetime: AbortController
let scopedClient: import("@rzx/client").VykorClient

function notice(options: import("../../../../shared/ipc-channels").TrayNotificationOptions, body: string,
  access = { client: scopedClient, signal: lifetime.signal, libraryID: "library-A" }) {
  return actions.notificationInteractionOptions({ libraryID: "library-A", ...options }, body, access)
}

beforeEach(async () => {
  vi.resetModules()
  vi.spyOn(process, "platform", "get").mockReturnValue("win32")
  state.preferences = {}
  state.shown = []
  state.activate = undefined
  calls = []
  approvals = []
  navigations = []
  goal = null
  goalCalls = []
  resume = () => ({ ...goal, status: "active", wait: undefined })
  pending = [{ id: "p1", sessionId: "original", runId: "run-1", toolName: "Shell", status: "pending", payload: {} }]
  admit = async (sessionId, input) => {
    calls.push({ sessionId, input })
    return {}
  }
  approve = async (id, input) => {
    approvals.push({ id, input })
    return { status: "approved" }
  }
  actions = await import("../notification-actions")
  currentLibrary = "library-A"
  lifetime = new AbortController()
  scopedClient = {
    sessions: { getState: async () => ({ session: { id: "original", status: "idle" }, permissions: pending,
      runs: [{ id: "run-1", sessionId: "original", status: "running", metadata: {} }] }) },
    session: {
      library: async () => currentLibrary,
      goal: async () => goal,
      applyGoalAction: async ({ sessionID, goalID, libraryID: _library, ...input }: Record<string, unknown>) => {
        goalCalls.push({ sessionId: sessionID as string, goalId: goalID as string, input })
        return resume()
      },
      prepare: async (input: Record<string, unknown>) => ({ ...input, recovery: "prepared-record" }),
      reconcilePrompt: async () => ({ status: "not_admitted" }),
      prompt: async ({ sessionID, inputID, libraryID: _library, ...input }: Record<string, unknown>) =>
        admit(sessionID as string, { id: inputID, ...input }),
      replyPermission: async ({ requestID, ...input }: Record<string, unknown>) => approve(requestID as string, input),
    },
  } as unknown as typeof scopedClient
  actions.initializeNotificationActions(
    async () => scopedClient,
    (id) => navigations.push(id)
  )
})

function activation(
  options: Electron.NotificationConstructorOptions,
  type: "click" | "reply" | "action",
  extra = {}
) {
  return {
    type,
    arguments: `type=${type}&tag=${options.id}`,
    ...extra,
  } as Electron.ActivationArguments
}

describe("native notification actions", () => {
  it("ignores an old library reply when Main changed clients during notification navigation", async () => {
    const native = (await notice({ title: "Vykor", body: "", sessionId: "original" }, "完成"))!
    let release!: (library: string) => void
    const held = new Promise<string>(resolve => { release = resolve })
    const original = { session: { library: () => held } } as never
    let current = original
    const getClient = vi.fn(async () => current)
    actions.initializeNotificationActions(getClient, id => navigations.push(id))
    const navigation = actions.handleNotificationActivation(activation(native, "click"))
    await vi.waitFor(() => expect(getClient).toHaveBeenCalledOnce())
    current = { session: { library: async () => "library-B" } } as never
    release("library-A")
    await navigation
    expect(navigations).toEqual([])
  })

  it("retains both original grants when notifications finish validation out of order", async () => {
    let release!: (library: string) => void
    const held = new Promise<string>(resolve => { release = resolve })
    vi.spyOn(scopedClient.session, "library").mockResolvedValueOnce("library-A").mockReturnValueOnce(held)
      .mockResolvedValue("library-A")
    const first = notice({ title: "Vykor", body: "", sessionId: "original" }, "完成")!
    const second = notice({ title: "Vykor", body: "", sessionId: "original" }, "完成")!
    const ready = await first
    release("library-A")
    const later = await second
    await actions.handleNotificationActivation(activation(ready, "reply", { reply: "第一条" }))
    await actions.handleNotificationActivation(activation(later, "reply", { reply: "第二条" }))
    expect(calls).toHaveLength(2)
  })

  it("keeps an uncertain original reply when the retry text changes", async () => {
    const native = (await notice({ title: "Vykor", body: "", sessionId: "original" }, "完成"))!
    admit = async (sessionId, input) => {
      calls.push({ sessionId, input })
      throw new Error("reply lost after admission")
    }
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "原回复" }))
    const saved = structuredClone(state.preferences)
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "编辑后的回复" }))
    expect(calls).toHaveLength(1)
    expect(state.preferences).toEqual(saved)
    expect(state.shown.at(-1)?.body).toContain("先用原文字核对")
  })

  it("offers approval for an ordinary request on a Computer Run", async () => {
    vi.spyOn(scopedClient.sessions, "getState").mockResolvedValue({
      session: { id: "original", status: "idle" }, permissions: pending,
      runs: [{ id: "run-1", sessionId: "original", status: "running", metadata: { hostPrivate: true } }],
    } as never)
    const native = (await notice({ title: "Vykor", body: "", sessionId: "original", permissionId: "p1" }, "审批"))!
    expect(native.toastXml).toContain('content="允许本次"')
    await actions.handleNotificationActivation(activation(native, "action", { actionIndex: 0 }))
    expect(approvals).toMatchObject([{ id: "p1", input: { runID: "run-1", decision: "once" } }])
  })

  it("leaves private Computer approval to the window host", async () => {
    vi.spyOn(scopedClient.sessions, "getState").mockResolvedValue({
      session: { id: "original", status: "idle" },
      permissions: pending.map(request => ({ ...request, toolName: "Computer", payload: { computerApproval: true } })),
      runs: [{ id: "run-1", sessionId: "original", status: "running", metadata: { hostPrivate: true } }],
    } as never)
    const native = (await notice({ title: "Vykor", body: "", sessionId: "original", permissionId: "p1" }, "审批"))!
    expect(native.toastXml).not.toContain('content="允许本次"')
    expect(native.toastXml).not.toContain('id="reply"')
    await actions.handleNotificationActivation(activation(native, "action", { actionIndex: 0 }))
    expect(approvals).toEqual([])
  })

  it("does not borrow Main's client after the original ordinary grant is revoked", async () => {
    const lifetime = new AbortController()
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original", libraryID: "library-A" }, "完成",
      { client: scopedClient, signal: lifetime.signal, libraryID: "library-A" }
    ))!
    lifetime.abort()
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "继续" }))
    expect(calls).toEqual([])
  })

  it("does not reply into a replacement library with the same session ID", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original", libraryID: "library-A" }, "完成"
    ))!
    currentLibrary = "library-B"
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "继续" }))
    expect(calls).toEqual([])
  })

  it("answers the exact goal question through resume instead of admitting an ordinary prompt", async () => {
    goal = {
      id: "goal-1",
      sessionId: "original",
      objectiveVersion: 2,
      revision: 7,
      status: "waiting_user",
      wait: { kind: "user", questionId: "q1", objectiveVersion: 2 },
    }
    const native = (await notice(
      {
        title: "Vykor",
        body: "",
        sessionId: "original",
        eventStatus: "needs_input",
        attentionId: "goal:goal-1:question:q1",
      },
      "需要回答"
    ))!
    expect(native.toastXml).toContain('id="reply"')
    expect(state.preferences.notificationTargets).toMatchObject([
      { kind: "goal", goalId: "goal-1", objectiveVersion: 2, questionId: "q1" },
    ])
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "选择 A" }))
    expect(calls).toEqual([])
    expect(goalCalls).toEqual([
      {
        sessionId: "original",
        goalId: "goal-1",
        input: {
          requestId: expect.any(String),
          expectedRevision: 7,
          action: "resume",
          questionId: "q1",
          objectiveVersion: 2,
          response: "选择 A",
        },
      },
    ])
    expect(state.shown.at(-1)?.body).toContain("回复已发送")
  })

  it.each(["goal", "version", "question"])(
    "does not submit a goal answer after its %s changes",
    async (changed) => {
      goal = {
        id: "goal-1",
        sessionId: "original",
        objectiveVersion: 2,
        revision: 7,
        status: "waiting_user",
        wait: { kind: "user", questionId: "q1", objectiveVersion: 2 },
      }
      const native = (await notice(
        {
          title: "Vykor",
          body: "",
          sessionId: "original",
          eventStatus: "needs_input",
          attentionId: "goal:goal-1:question:q1",
        },
        "需要回答"
      ))!
      if (changed === "goal") goal.id = "goal-2"
      else if (changed === "version") goal.objectiveVersion = 3
      else goal.wait!.questionId = "q2"
      await actions.handleNotificationActivation(activation(native, "reply", { reply: "旧回答" }))
      expect(goalCalls).toEqual([])
      expect(calls).toEqual([])
      expect(state.shown.at(-1)?.body).toContain("过期")
    }
  )

  it.each(["paused", "new-question"])(
    "only opens a %s goal stop without answering another question",
    async (stop) => {
      goal = {
        id: "goal-1",
        sessionId: "original",
        objectiveVersion: 2,
        revision: 7,
        status: stop === "paused" ? "paused" : "waiting_user",
        wait: { kind: "user", questionId: "new-question", objectiveVersion: 2 },
      }
      const native = (await notice(
        {
          title: "Vykor",
          body: "",
          sessionId: "original",
          eventStatus: "needs_input",
          attentionId: "goal:goal-1:question:old-question",
        },
        "需要处理"
      ))!
      expect(native.toastXml).not.toContain('id="reply"')
      await actions.handleNotificationActivation(
        activation(native, "reply", { reply: "不能错误发送" })
      )
      expect(goalCalls).toEqual([])
      expect(calls).toEqual([])
    }
  )

  it("does not report a goal reply sent when the server still waits without accepting a resume", async () => {
    goal = {
      id: "goal-1",
      sessionId: "original",
      objectiveVersion: 2,
      revision: 7,
      status: "waiting_user",
      wait: { kind: "user", questionId: "q1", objectiveVersion: 2 },
    }
    resume = () => goal
    const native = (await notice(
      {
        title: "Vykor",
        body: "",
        sessionId: "original",
        eventStatus: "needs_input",
        attentionId: "goal:goal-1:question:q1",
      },
      "需要回答"
    ))!
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "保留回答" }))
    expect(state.shown.at(-1)?.body).toContain("回复结果尚未确认")
    expect(state.shown.at(-1)?.toastXml).toContain('defaultInput="保留回答"')
    expect(calls).toEqual([])
  })

  it("replays a failed goal answer with the same request ID and revision after the goal becomes active", async () => {
    goal = {
      id: "goal-1",
      sessionId: "original",
      objectiveVersion: 2,
      revision: 7,
      status: "waiting_user",
      wait: { kind: "user", questionId: "q1", objectiveVersion: 2 },
    }
    const native = (await notice(
      {
        title: "Vykor",
        body: "",
        sessionId: "original",
        eventStatus: "needs_input",
        attentionId: "goal:goal-1:question:q1",
      },
      "需要回答"
    ))!
    resume = () => {
      throw new Error("response lost after acceptance")
    }
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "选择 A" }))
    goal = { ...goal, status: "active", revision: 9, wait: undefined }
    resume = () => goal
    await actions.handleNotificationActivation(activation(native, "reply", { reply: "选择 A" }))
    expect(goalCalls).toHaveLength(2)
    expect(goalCalls[1]!.input).toEqual(goalCalls[0]!.input)
    expect(state.shown.at(-1)?.body).toContain("回复已发送")
    expect(calls).toEqual([])
  })

  it("restores the original target after a process restart and ignores unknown targets", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original" },
      "完成"
    ))!
    expect(native.toastXml).toContain("type=action&amp;action=2")
    const preferences = structuredClone(state.preferences)
    await vi.resetModules()
    actions = await import("../notification-actions")
    actions.initializeNotificationActions(
      async () => scopedClient,
      (id) => navigations.push(id)
    )
    state.preferences = preferences
    await actions.handleNotificationActivation(activation(native, "click"))
    await actions.handleNotificationActivation({
      type: "action",
      arguments: "tag=unknown",
      actionIndex: 0,
    })
    expect(navigations).toEqual(["original"])
  })

  it("sends a reply to its original chat once even when both callbacks arrive", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original" },
      "完成"
    ))!
    const reply = activation(native, "reply", { reply: "继续处理" })
    await Promise.all([
      actions.handleNotificationActivation(reply),
      actions.handleNotificationActivation(reply),
    ])
    await actions.handleNotificationActivation(reply)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      sessionId: "original",
      input: {
        items: [{ type: "text", text: "继续处理" }],
        delivery: "queue",
      },
    })
  })

  it("keeps a failed reply and uses the same input ID when the user retries", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original" },
      "完成"
    ))!
    const prepare = vi.spyOn(scopedClient.session, "prepare")
    const ids: unknown[] = []
    admit = async (_session, input) => {
      ids.push((input as { id: string }).id)
      throw new Error("network")
    }
    await actions.handleNotificationActivation(
      activation(native, "reply", { reply: "保留这条回复" })
    )
    expect(state.shown.at(-1)?.toastXml).toContain('defaultInput="保留这条回复"')
    admit = async (_session, input) => {
      ids.push((input as { id: string }).id)
      return {}
    }
    await actions.handleNotificationActivation(
      activation(native, "reply", { reply: "保留这条回复" })
    )
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
    expect(prepare).toHaveBeenCalledOnce()
    expect(JSON.stringify(state.preferences)).not.toContain("保留这条回复")
  })

  it("offers only one-time approval and refusal, bound to the original request", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original", permissionId: "p1" },
      "需要批准"
    ))!
    expect(native.toastXml).toContain('content="允许本次"')
    expect(native.toastXml).toContain('content="拒绝"')
    await actions.handleNotificationActivation(activation(native, "action", { actionIndex: 0 }))
    expect(approvals).toEqual([
      { id: "p1", input: { sessionID: "original", runID: "run-1", status: "approved", decision: "once" } },
    ])
    expect(calls).toEqual([])
  })

  it("opens the original chat for protected Computer approvals without approving from a toast", async () => {
    pending[0]!.toolName = "Computer"
    pending[0]!.payload.computerApproval = true
    const notification = (await notice(
      { title: "Vykor", body: "", sessionId: "original", permissionId: "p1" },
      "需要批准"
    ))!
    expect(notification.toastXml).not.toContain('content="允许本次"')
    expect(notification.toastXml).not.toContain('content="拒绝"')
    await actions.handleNotificationActivation(activation(notification, "action", { actionIndex: 0 }))
    await actions.handleNotificationActivation(activation(notification, "click"))
    expect(approvals).toEqual([])
    expect(navigations).toEqual(["original"])
  })

  it("refuses through the permission endpoint and ignores a malformed action", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original", permissionId: "p1" },
      "需要批准"
    ))!
    await actions.handleNotificationActivation(activation(native, "action"))
    expect(approvals).toEqual([])
    approve = async (id, input) => {
      approvals.push({ id, input })
      return { status: "denied" }
    }
    await actions.handleNotificationActivation(activation(native, "action", { actionIndex: 1 }))
    expect(approvals).toEqual([
      { id: "p1", input: { sessionID: "original", runID: "run-1", status: "denied", decision: "once" } },
    ])
  })

  it("retains a reply even if connecting to the background fails", async () => {
    const native = (await notice(
      { title: "Vykor", body: "", sessionId: "original" },
      "完成"
    ))!
    vi.spyOn(scopedClient.sessions, "getState").mockRejectedValue(new Error("offline"))
    await actions.handleNotificationActivation(
      activation(native, "reply", { reply: "后台恢复后继续" })
    )
    expect(state.shown.at(-1)?.toastXml).toContain('defaultInput="后台恢复后继续"')
    expect(JSON.stringify(state.preferences)).toContain("后台恢复后继续")
  })

  it("does not approve AskUser, missing, or expired requests and checks the returned status", async () => {
    pending[0]!.toolName = "AskUser"
    const question = (await notice(
      { title: "Vykor", body: "", sessionId: "original", permissionId: "p1" },
      "需要回答"
    ))!
    expect(question.toastXml).not.toContain('content="允许本次"')
    await actions.handleNotificationActivation(activation(question, "action", { actionIndex: 0 }))
    expect(approvals).toEqual([])

    pending[0]!.toolName = "Shell"
    const approval = (await notice(
      { title: "Vykor", body: "", sessionId: "original", permissionId: "p1" },
      "需要批准"
    ))!
    approve = async () => ({ status: "expired" })
    await actions.handleNotificationActivation(activation(approval, "action", { actionIndex: 0 }))
    expect(state.shown.at(-1)?.body).toContain("过期")
    pending = []
    await actions.handleNotificationActivation(activation(approval, "action", { actionIndex: 1 }))
    expect(approvals).toEqual([])
  })
})
