import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  emptySessionView,
  resetDesktopSessionStore,
  stubOrdinaryPromptWindow,
  stubSessionOperationWindow,
} from "@renderer/stores/desktop-session/store-test-fixtures"
import { createEmptySessionRuntime } from "@renderer/stores/desktop-session/operation-state"
import { selectComposerDocumentText } from "@renderer/stores/desktop-session/composer-document"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { DesktopSessionActivity } from "@shared/activity-types"
import type { DesktopComputerInteractionEvent } from "@shared/computer-types"
import { ComputerInteractionProvider } from "../../tools/computer/computer-interaction"
import type { DesktopPermissionRequest, DesktopSessionInput, DesktopSessionPart, DesktopSessionRecord, DesktopSessionRun } from "@shared/session-types"
import type { Composer } from "../composer/composer"

// Keep the actual page/queue relationship; omit unrelated native surfaces and the rich editor.
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
type ObservationProps = Pick<ComponentProps<typeof Composer>, "observationEnabled" | "conversations" | "conversationActivities" | "skills">
const { readComposer } = vi.hoisted(() => ({ readComposer: vi.fn<(props: ObservationProps) => void>() }))
vi.mock("../composer/composer", () => ({
  Composer: ({ draft, observationEnabled, conversations, conversationActivities, skills }: ComponentProps<typeof Composer>) => {
    readComposer({ observationEnabled, conversations, conversationActivities, skills })
    return <textarea aria-label="正文草稿" value={selectComposerDocumentText(draft)} readOnly />
  },
}))
vi.mock("../transcript/transcript", () => ({ ConversationTranscript: () => null }))
vi.mock("../transcript/conversation-find", () => ({ ConversationFind: () => null }))
vi.mock("../transcript/conversation-preview-rail", () => ({ ConversationPreviewRail: () => null }))
vi.mock("../transcript/conversation-transcript-skeleton", () => ({
  ConversationTranscriptSkeletonOverlay: () => null,
}))
vi.mock("../transcript/conversation-scroller", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return {
    ConversationScroller: Box,
    ConversationScrollerProvider: Box,
    ConversationScrollerViewport: Box,
    ConversationScrollerContent: Box,
    ConversationScrollerButton: () => null,
  }
})
vi.mock("@renderer/components/desktop/open-with", () => ({ OpenWithSplitButton: () => null }))
vi.mock("@renderer/components/desktop/tools/side-chat/side-chat-selection-actions", () => ({
  SideChatSelectionActions: () => null,
}))
vi.mock("../session/project-info-popover", () => ({ ProjectInfoButton: () => null }))
vi.mock("../session/session-summary-popover", () => ({ SessionSummaryPopover: () => null }))
vi.mock("../session/session-more-menu", () => ({ SessionMoreMenu: () => null }))
vi.mock("../session/session-action-dialogs", () => ({
  useSessionActionDialogs: () => ({ dialogs: null }),
}))
vi.mock("../shared/use-show-reasoning", () => ({ useShowReasoning: () => false }))
import { ConversationPane } from "../conversation-page"

let root: Root, host: HTMLDivElement
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  resetDesktopSessionStore()
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetDesktopSessionStore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("refreshes the same chat's composer skills after a successful install result", async () => {
  const view = emptySessionView("chat")
  const signal = new AbortController().signal
  const composerCatalog = vi.fn<SidebarConnection["composerCatalog"]>()
    .mockResolvedValueOnce({ commands: [], plugins: [] })
    .mockResolvedValueOnce({ commands: [{ kind: "template", name: "/example", skillName: "example", path: "D:/repo/example/SKILL.md" }], plugins: [] })
  const connection = { signal, composerCatalog } as unknown as SidebarConnection
  vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue(connection)
  useDesktopSessionStore.setState({
    activeSessionId: "chat", sessions: [view.session], loadStatus: "ready", sessionView: view,
    sessionReadAccess: { sessionID: "chat", connection, signal },
    refreshGoal: vi.fn(async () => {}), refreshContextUsage: vi.fn(async () => {}),
  })
  await act(async () => root.render(
    <ConversationPane panelOpen canOpenReview={false} onTogglePanel={vi.fn()} onOpenFile={vi.fn()}
      onOpenReview={vi.fn()} onOpenTerminal={vi.fn()} onOpenAgents={vi.fn()} />
  ))
  expect(composerCatalog).toHaveBeenCalledOnce()
  expect(readComposer.mock.lastCall?.[0].skills).toEqual([])

  const installPart: DesktopSessionPart = {
    id: "install-tool", sessionId: "chat", messageId: "reply", seq: 1,
    type: "tool", toolName: "InstallSkill", status: "running", createdAt: 1, updatedAt: 1, metadata: {},
  }
  await act(async () => useDesktopSessionStore.setState({ sessionView: { ...view, parts: [installPart] } }))
  expect(composerCatalog).toHaveBeenCalledOnce()
  await act(async () => useDesktopSessionStore.setState({
    sessionView: { ...view, parts: [{ ...installPart, status: "completed", updatedAt: 2 }] },
  }))
  expect(composerCatalog).toHaveBeenCalledTimes(2)
  expect(readComposer.mock.lastCall?.[0].skills).toMatchObject([{ name: "example" }])
})

it("keeps the selected approval when the main chat receives a new queue and replies only to its visible card", async () => {
  const view = emptySessionView("chat")
  const request = (id: string): DesktopPermissionRequest => ({
    id, sessionId: "chat", runId: "active", toolName: "Shell", status: "pending",
    payload: { input: { command: `pnpm test ${id}` } }, createdAt: 1, updatedAt: 1,
  })
  const first = request("first")
  const query = "武汉 实时天气 今天 2026年 当前气温"
  const second = { ...request("second"), toolName: "WebSearch", payload: { input: { query } } }
  const third = request("third")
  const fourth = request("fourth")
  const reply = vi.fn().mockResolvedValue(undefined)
  stubSessionOperationWindow({ desktop: { businessData: businessDataFixture, sessions: { replyPermission: reply } } })
  useDesktopSessionStore.setState({
    activeSessionId: "chat", sessions: [view.session],
    sessionView: { ...view, permissions: [first, second, third] },
    refreshGoal: vi.fn(async () => {}),
  })
  await act(async () => root.render(
    <ConversationPane panelOpen canOpenReview={false} onTogglePanel={vi.fn()} onOpenFile={vi.fn()}
      onOpenReview={vi.fn()} onOpenTerminal={vi.fn()} onOpenAgents={vi.fn()} />
  ))
  const region = () => host.querySelector<HTMLElement>('[aria-label="待处理的授权请求"]')!
  const allowButtons = () => [...region().querySelectorAll<HTMLButtonElement>("button")]
    .filter((button) => button.textContent === "允许本次" && !button.closest("[hidden], [inert], [aria-hidden=true]"))
  expect(allowButtons()).toHaveLength(1)
  expect(region().textContent).toContain("1 / 3")
  await act(async () => region().querySelector<HTMLButtonElement>('button[aria-label="下一个请求"]')!.click())
  expect(region().textContent).toContain("2 / 3")
  const content = region().querySelector<HTMLElement>('[aria-label="请求内容"]')!
  expect(content.querySelector("pre")?.textContent).toBe(JSON.stringify(second.payload, null, 2))
  expect(content.contains(allowButtons()[0]!)).toBe(false)
  await act(async () => useDesktopSessionStore.getState().applySessionUpdate({
    ...view, cursor: 1, permissions: [fourth, first, second, third],
  }))
  expect(region().textContent).toContain("3 / 4")
  expect(reply).not.toHaveBeenCalled()
  await act(async () => allowButtons()[0]!.click())
  expect(reply.mock.calls).toEqual([[{ permissionId: "second", status: "approved", decision: "once" }]])
  await act(async () => useDesktopSessionStore.getState().applySessionUpdate({
    ...view, cursor: 2, permissions: [fourth, first, third],
  }))
  expect(region().textContent).toContain("3 / 3")
  await act(async () => allowButtons()[0]!.click())
  expect(reply).toHaveBeenLastCalledWith({ permissionId: "third", status: "approved", decision: "once" })
})

it("passes observation candidates and live activity for a saved root chat only outside Goal mode", async () => {
  const view = emptySessionView("chat")
  const target = emptySessionView("target").session
  const activity: DesktopSessionActivity = {
    session: target, executionState: "needs_input", attentionState: "read", activitySeq: 1, updatedAt: 1,
  }
  useDesktopSessionStore.setState((state) => ({
    activeSessionId: "chat",
    sessions: [view.session, target],
    loadStatus: "idle",
    sessionView: view,
    activity: { ...state.activity, sessions: { target: activity } },
    refreshGoal: vi.fn(async () => {}),
  }))
  await act(async () => root.render(
    <ConversationPane panelOpen canOpenReview={false} onTogglePanel={vi.fn()} onOpenFile={vi.fn()}
      onOpenReview={vi.fn()} onOpenTerminal={vi.fn()} onOpenAgents={vi.fn()} />
  ))
  const lastProps = () => readComposer.mock.lastCall?.[0]
  expect(lastProps()).toMatchObject({
    observationEnabled: true, conversations: [view.session, target], conversationActivities: { target: activity },
  })
  await act(async () => useDesktopSessionStore.getState().setGoalMode("session:chat", true))
  expect(lastProps()?.observationEnabled).toBe(false)
  await act(async () => useDesktopSessionStore.getState().setGoalMode("session:chat", false))
  const excludedSources: Partial<DesktopSessionRecord>[] = [
    { storage: "memory" }, { parentId: "parent" }, { metadata: { source: "channel" } }, { status: "closing" },
  ]
  for (const changes of excludedSources) {
    await act(async () => useDesktopSessionStore.setState({ sessionView: { ...view, session: { ...view.session, ...changes } } }))
    expect(lastProps()?.observationEnabled).toBe(false)
  }
})

it("reconciles sending, accepted and queued snapshots into one queue without remounting or clearing the composer", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  const view = emptySessionView("chat")
  const active = {
    id: "active",
    sessionId: "chat",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as DesktopSessionRun
  const input = {
    id: "next",
    sessionId: "chat",
    seq: 2,
    delivery: "queue",
    content: "如 nestjs",
    items: [],
    attachments: [],
    createdAt: 2,
    metadata: {},
  } as DesktopSessionInput
  const queued = {
    ...active,
    id: "queued",
    inputId: input.id,
    status: "pending",
    createdAt: 2,
  } as DesktopSessionRun
  const send = vi.fn()
  useDesktopSessionStore.setState({
    activeSessionId: "chat",
    sessions: [view.session],
    loadStatus: "idle",
    sessionView: { ...view, runs: [active] },
    refreshGoal: vi.fn(async () => {}),
    sendMessage: send,
  })
  useDesktopSessionStore.getState().setComposerDraftText("session:chat", "正文草稿不能丢")
  await act(async () =>
    root.render(
      <ConversationPane
        panelOpen
        canOpenReview={false}
        onTogglePanel={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenReview={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenAgents={vi.fn()}
      />
    )
  )
  const composer = host.querySelector<HTMLTextAreaElement>('[aria-label="正文草稿"]')!
  for (const [index, phase] of [
    "submitting",
    "accepted",
    "accepted",
    "accepted",
    "accepted",
  ].entries()) {
    const authoritative = index >= 3
    await act(async () =>
      useDesktopSessionStore.setState({
        sessionView: {
          ...view,
          cursor: index + 1,
          runs: authoritative ? [active, queued] : [active],
          inputs: authoritative ? [input] : [],
        },
        sessionRuntimes: {
          chat: {
            ...createEmptySessionRuntime(),
            pendingPromptSubmissions: {
              next: {
                id: input.id,
                sessionId: "chat",
                content: input.content,
                items: [],
                attachments: [],
                createdAt: 2,
                phase: phase as "submitting" | "accepted",
                placement: "queue",
              },
            },
          },
        },
      })
    )
    expect(host.querySelectorAll('[aria-label="待处理消息"]')).toHaveLength(1)
    expect(host.querySelectorAll('[data-slot="item"]')).toHaveLength(1)
    expect(host.querySelector('[aria-label="正文草稿"]')).toBe(composer)
    expect(composer.value).toBe("正文草稿不能丢")
  }
  await act(async () =>
    useDesktopSessionStore.setState({
      sessionView: { ...view, runs: [active] },
      sessionRuntimes: { chat: createEmptySessionRuntime() },
    })
  )
  expect(host.querySelector('[aria-label="待处理消息"]')).toBeNull()
  expect(host.querySelector('[aria-label="正文草稿"]')).toBe(composer)
  const other = emptySessionView("other")
  await act(async () => {
    useDesktopSessionStore.getState().setComposerDraftText("session:other", "另一份草稿")
    useDesktopSessionStore.setState({
      activeSessionId: "other",
      sessions: [view.session, other.session],
      sessionView: other,
    })
  })
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="正文草稿"]')!.value).toBe(
    "另一份草稿"
  )
  await act(async () =>
    useDesktopSessionStore.setState({ activeSessionId: "chat", sessionView: view })
  )
  expect(host.querySelectorAll('[aria-label="正文草稿"]')).toHaveLength(1)
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="正文草稿"]')!.value).toBe(
    "正文草稿不能丢"
  )
  expect(send).not.toHaveBeenCalled()
  expect(
    errors.mock.calls.filter((args) => args.some((value) => String(value).includes("same key")))
  ).toHaveLength(0)
})

it.each(["stop", "remove"] as const)(
  "%s clears a cancelled queue entry before the send reply arrives without resending or losing a new draft",
  async (action) => {
    const view = { ...emptySessionView(`cancel-${action}`), libraryID: "fixture-library" }
    const sessionId = view.session.id
    const active: DesktopSessionRun = {
      id: "active",
      sessionId,
      status: "running",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    let finishSend!: () => void
    let failSend!: (error: Error) => void
    let finishCancel!: () => void
    const sendReply = new Promise<void>((resolve, reject) => {
      finishSend = resolve
      failSend = reject
    })
    const cancelReply = new Promise<void>((resolve) => {
      finishCancel = resolve
    })
    const sendPrompt = vi.fn(() => sendReply)
    const interrupt = vi.fn(() => cancelReply)
    const cancelQueuedPrompt = vi.fn(() => cancelReply)
    const sessions = {
      sendPrompt, interrupt, cancelQueuedPrompt,
      openTemporary: async () => ({ ...view, runs: [active] }),
    }
    stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions } })
    useDesktopSessionStore.setState({
      sessions: [view.session],
      loadStatus: "idle",
      refreshGoal: vi.fn(async () => {}),
      refreshContextUsage: vi.fn(async () => {}),
      resyncActiveSessionSnapshot: vi.fn(async () => {}),
    })
    await useDesktopSessionStore.getState().openSession(sessionId)
    let sending!: Promise<void>
    await act(async () => {
      sending = useDesktopSessionStore.getState().sendMessage("已排队正文")
      void sending.catch(() => undefined)
    })
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1))
    const pending = Object.values(
      useDesktopSessionStore.getState().sessionRuntimes[sessionId]!.pendingPromptSubmissions
    )[0]!
    const input: DesktopSessionInput = {
      id: pending.id,
      sessionId,
      seq: 2,
      delivery: "queue",
      content: pending.content,
      items: pending.items,
      attachments: [],
      metadata: {},
      createdAt: 2,
    }
    const queued: DesktopSessionRun = {
      ...active,
      id: "queued",
      inputId: input.id,
      status: "pending",
      createdAt: 2,
    }
    await act(async () => {
      useDesktopSessionStore
        .getState()
        .setComposerDraftText(`session:${sessionId}`, "继续编辑的新草稿")
      useDesktopSessionStore
        .getState()
        .applySessionUpdate({ ...view, cursor: 1, inputs: [input], runs: [active, queued] })
      root.render(
        <ConversationPane
          panelOpen
          canOpenReview={false}
          onTogglePanel={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenReview={vi.fn()}
          onOpenTerminal={vi.fn()}
          onOpenAgents={vi.fn()}
        />
      )
    })
    const composer = host.querySelector<HTMLTextAreaElement>('[aria-label="正文草稿"]')!
    expect(host.querySelectorAll('[data-slot="item"]')).toHaveLength(1)
    try {
      await act(async () => {
        if (action === "stop") {
          composer.focus()
          composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
        } else host.querySelector<HTMLButtonElement>('[aria-label="删除待处理消息"]')!.click()
      })
      expect(interrupt).toHaveBeenCalledTimes(action === "stop" ? 1 : 0)
      if (action === "stop") expect(interrupt).toHaveBeenCalledWith({ sessionId, expectedRunId: active.id })
      expect(cancelQueuedPrompt).toHaveBeenCalledTimes(action === "remove" ? 1 : 0)
      const ended = {
        ...view,
        cursor: 2,
        inputs: [input],
        runs: [
          action === "stop" ? { ...active, status: "interrupted" as const } : active,
          { ...queued, status: "interrupted" as const },
        ],
      }
      await act(async () => useDesktopSessionStore.getState().applySessionUpdate(ended))
      expect(host.querySelector('[aria-label="待处理消息"]')).toBeNull()
      // Repeated snapshots and an obsolete retry callback must not re-admit the cancelled input.
      await act(async () => {
        useDesktopSessionStore.getState().applySessionUpdate(ended)
        await useDesktopSessionStore.getState().retryPromptSubmission(input.id)
      })
      expect(sendPrompt).toHaveBeenCalledTimes(1)
      expect(host.querySelector('[aria-label="正文草稿"]')).toBe(composer)
      expect(composer.value).toBe("继续编辑的新草稿")
    } finally {
      await act(async () => {
        finishCancel()
        if (action === "stop") finishSend()
        else failSend(new Error("late send response lost"))
        await sending
      })
    }
    expect(
      useDesktopSessionStore.getState().sessionRuntimes[sessionId]!.pendingPromptSubmissions
    ).toEqual({})
    expect(host.querySelector('[aria-label="待处理消息"]')).toBeNull()
    expect(composer.value).toBe("继续编辑的新草稿")
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  }
)

it("stacks the current chat's app authorization with tool requests and follows revocation", async () => {
  const view = emptySessionView("chat")
  const permission: DesktopPermissionRequest = {
    id: "shell-request", sessionId: "chat", toolName: "Shell", status: "pending",
    payload: { input: { command: "pnpm test" } }, createdAt: 1, updatedAt: 1,
  }
  let receive!: (event: DesktopComputerInteractionEvent) => void
  const reply = vi.fn()
  vi.stubGlobal("desktop", {
    businessData: businessDataFixture,
    computer: {
      onInteraction: (listener: typeof receive) => { receive = listener; return () => {} },
      reply,
    },
  })
  useDesktopSessionStore.setState({
    activeSessionId: "chat", sessions: [view.session],
    sessionView: { ...view, permissions: [permission] }, refreshGoal: vi.fn(async () => {}),
  })
  await act(async () => root.render(
    <ComputerInteractionProvider>
      <ConversationPane panelOpen canOpenReview={false} onTogglePanel={vi.fn()} onOpenFile={vi.fn()}
        onOpenReview={vi.fn()} onOpenTerminal={vi.fn()} onOpenAgents={vi.fn()} />
    </ComputerInteractionProvider>
  ))
  const region = () => host.querySelector<HTMLElement>('[aria-label="待处理的授权请求"]')!
  const next = () => region().querySelector<HTMLButtonElement>('button[aria-label="下一个请求"]')
  const prompt = { kind: "authorize", id: "app-request", sessionId: "other", appName: "计算器" } as const
  await act(async () => receive({ type: "prompt", prompt }))
  expect(next()).toBeNull()
  await act(async () => receive({ type: "prompt", prompt: { ...prompt, sessionId: "chat" } }))
  expect(next()).not.toBeNull()
  await act(async () => next()!.click())
  expect(region().textContent).toContain("计算器")
  await act(async () => receive({ type: "dismissed", id: prompt.id }))
  expect(next()).toBeNull()
  expect(region().textContent).not.toContain("计算器")
  expect(region().textContent).toContain("允许本次")
  expect(reply).not.toHaveBeenCalled()
  await act(async () => useDesktopSessionStore.setState({ activeSessionId: "other" }))
  expect(region()).toBeNull()
})
