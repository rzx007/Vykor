// @vitest-environment jsdom
import { act, StrictMode, useRef, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { attachDesktopSessionEvents } from "@renderer/stores/desktop-session/store"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import {
  emptySessionView,
  resetDesktopSessionStore,
  sidebarFixture,
} from "@renderer/stores/desktop-session/store-test-fixtures"
import { composerDocument } from "@renderer/stores/desktop-session/composer-document"
import { selectDraftText } from "@renderer/stores/desktop-session/composer-draft-state"
import { ConversationPane } from "../../../conversation-page"
import { MainLayoutContext } from "../../../layout/main-layout/main-layout-context"
import { ImageViewerProvider } from "../../../image-viewer/image-viewer-provider"
import {
  businessDataFixture,
  resetBusinessDataFixture,
} from "@renderer/lib/__test__/business-data-fixture"
import type {
  DesktopAuxSessionUpdate,
  DesktopComposerCatalog,
  DesktopSessionUpdate,
  DesktopSessionView,
  SendDesktopPromptInput,
} from "@shared/session-types"
import { SideChatPanel, appendSideChatQuote, sideChatTargets, canUseSideChatImageScope, destroySideChat } from "../side-chat-panel"
import { SideChatSelectionActions } from "../side-chat-selection-actions"
import { UtilityPanel } from "../../../layout/main-layout/utility-panel/utility-panel"
import {
  readUtilityPanelRuntimeState,
  writeUtilityPanelRuntimeState,
} from "../../../layout/main-layout/utility-panel/utility-panel-repository"
import { defaultUtilityPanelRuntimeState } from "../../../layout/main-layout/utility-panel/use-utility-panel-runtime"
import {
  useUtilityPanelController,
  type UtilityPanelController,
} from "../../../layout/main-layout/utility-panel/use-utility-panel-controller"
import { getNearestEditorFromDOMNode, PASTE_COMMAND } from "lexical"

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}))

vi.hoisted(() => {
  // The native terminal's import probes Canvas; no terminal is used in these tests.
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext
})

let root: Root
let container: HTMLDivElement
let listeners: Set<(update: DesktopAuxSessionUpdate) => void>
let deliveryId = 0
const sideView = (source = "main", cursor = 0): DesktopSessionView => ({
  ...emptySessionView(`side-${source}`, cursor),
  session: { ...emptySessionView(`side-${source}`).session, parentId: source, storage: "memory" },
})
const fork = vi.fn(async ({ sessionId }: { sessionId: string }) => sideView(sessionId).session)
const openAux = vi.fn(async ({ sessionId }: { sessionId: string; subscriptionId: string }) =>
  sideView(sessionId.replace("side-", ""))
)
const sendPrompt = vi.fn(async (_input: unknown): Promise<void> => undefined)
const interrupt = vi.fn(async (_input: unknown) => undefined)
const replyPermission = vi.fn(async (_input: unknown) => undefined)
const closeAux = vi.fn(async (_input: unknown) => undefined)
const acknowledgeUpdate = vi.fn(async () => ({ accepted: true }))
const requestUpdateResync = vi.fn(async () => ({ accepted: true }))
const deleteSession = vi.fn(async (sessionId: string) => [sessionId])
const getComposerCatalog = vi.fn(async (_cwd: string, _sessionId?: string): Promise<DesktopComposerCatalog> => ({ commands: [], plugins: [] }))
const getContextUsage = vi.fn(async () => null)
const callbacks = {
  onOpenFile: () => {},
  canOpenReview: false,
  onOpenReview: () => {},
  onOpenTerminal: () => {},
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0)
  )
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
  Range.prototype.getBoundingClientRect = () => ({
    x: 20,
    y: 40,
    top: 40,
    left: 20,
    bottom: 60,
    right: 80,
    width: 60,
    height: 20,
    toJSON() {},
  })
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  // jsdom 不计算布局，为实际虚拟列表提供可见视口。
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640)
  HTMLElement.prototype.scrollTo = () => {}
  HTMLElement.prototype.getAnimations = () => []
  localStorage.clear()
  sideChatTargets.clear()
  listeners = new Set()
  deliveryId = 0
  vi.clearAllMocks()
  getComposerCatalog.mockReset().mockResolvedValue({ commands: [], plugins: [] })
  fork.mockReset().mockImplementation(async ({ sessionId }) => sideView(sessionId).session)
  openAux.mockReset().mockImplementation(async ({ sessionId }) => sideView(sessionId.replace("side-", "")))
  sendPrompt.mockReset().mockImplementation(async () => undefined)
  replyPermission.mockReset().mockImplementation(async () => undefined)
  acknowledgeUpdate.mockReset().mockResolvedValue({ accepted: true })
  requestUpdateResync.mockReset().mockResolvedValue({ accepted: true })
  deleteSession.mockReset().mockImplementation(async (sessionId) => [sessionId])
  window.scrollBy = () => {}
  writeUtilityPanelRuntimeState("session:side-chat-close", {
    ...defaultUtilityPanelRuntimeState(),
    tabs: [{ id: "side-chat-tab", tool: "side-chat", title: "侧边聊天" }],
    activeTabId: "side-chat-tab",
  })
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: {
      sessions: {
        fork,
        openAux,
        closeAux,
        acknowledgeUpdate,
        requestUpdateResync,
        delete: deleteSession,
        sendPrompt,
        checkPromptAccepted: vi.fn().mockResolvedValue(false),
        interrupt,
        replyPermission,
        onAuxUpdated: (callback: (update: DesktopAuxSessionUpdate) => void) => {
          listeners.add(callback)
          return () => listeners.delete(callback)
        },
        getComposerCatalog,
        getContextUsage,
      },
      clipboard: { writeText: async () => {} },
      settings: { snapshot: async () => ({ showReasoning: false }), onUpdated: () => () => {} },
      workspace: { listOpeners: async () => [] },
    },
  })
  resetDesktopSessionStore()
  const main = emptySessionView("main")
  useDesktopSessionStore.setState({
    activeSessionId: "main",
    sessionView: main,
    sessions: [main.session],
    loadStatus: "ready",
  })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  window.getSelection()?.removeAllRanges()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function mount(sourceId = "main", active = true) {
  await act(async () =>
    root.render(<SideChatPanel key={sourceId} sourceId={sourceId} active={active} {...callbacks} />)
  )
}
it.each(["主会话", "侧栏会话"])("%s loads the composer directory with one request and shows a load failure", async (surface) => {
  const cwd = useDesktopSessionStore.getState().sessionView!.session.cwd
  getComposerCatalog.mockRejectedValueOnce(new Error("catalog failed"))
  await act(async () => root.render(
    <StrictMode>
      <MainLayoutContext.Provider value={{ conversationWorkspace: null, startNewConversation() {}, openSideChat() {} }}>
        {surface === "主会话" ? (
          <ConversationPane {...callbacks} panelOpen onTogglePanel={vi.fn()} onOpenAgents={vi.fn()} />
        ) : (
          <SideChatPanel sourceId="main" active {...callbacks} />
        )}
      </MainLayoutContext.Provider>
    </StrictMode>
  ))
  expect(getComposerCatalog.mock.calls).toEqual(surface === "主会话" ? [[cwd, "main"]] : [[cwd]])
  expect(container.textContent).toContain("命令或插件列表暂时无法加载，请稍后重试。")
})

it("loads initial usage and the catalog in one request when opening a saved conversation", async () => {
  useDesktopSessionStore.setState({ activeSessionId: null, sessionView: null })
  const contextUsage = {
    model: "test-model", contextWindow: 100_000, estimatedInputTokens: 25,
    percentFull: 0.025, estimator: "heuristic_v1" as const, buckets: [], tips: [],
    computedAt: "2026-11-01T00:00:00.000Z", source: "live_assembly" as const,
  }
  getComposerCatalog.mockResolvedValueOnce({ commands: [], plugins: [], contextUsage })
  const sessions = sidebarFixture(undefined, id => emptySessionView(id))
  Object.assign(window.desktop.sessions, sessions)
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  try {
    await act(async () => root.render(
      <MainLayoutContext.Provider value={{ conversationWorkspace: null, startNewConversation() {}, openSideChat() {} }}>
        <ConversationPane {...callbacks} panelOpen onTogglePanel={vi.fn()} onOpenAgents={vi.fn()} />
      </MainLayoutContext.Provider>
    ))
    await act(async () => useDesktopSessionStore.getState().openSession("main"))
    await act(() => vi.dynamicImportSettled())

    expect(getComposerCatalog.mock.calls).toEqual([[emptySessionView("main").session.cwd, "main"]])
    expect(getContextUsage).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().contextUsageSnapshot).toEqual(contextUsage)
  } finally {
    await act(async () => {
      detach()
      sidebarQuery.disconnect("cleanup")
    })
  }
})

it("rejects stale image feedback after the side-chat region unmounts or its target disappears", async () => {
  expect(canUseSideChatImageScope("main", "linked-chat:main")).toBe(false)
  await mount()
  expect(canUseSideChatImageScope("main", "linked-chat:main")).toBe(true)
  await act(async () => root.render(<div />))
  expect(canUseSideChatImageScope("main", "linked-chat:main")).toBe(false)
  sideChatTargets.set("main", "side-main")
  await mount()
  expect(canUseSideChatImageScope("main", "session:side-main")).toBe(true)
  sideChatTargets.delete("main")
  expect(canUseSideChatImageScope("main", "session:side-main")).toBe(false)
  sideChatTargets.set("main", "side-main")
  expect(canUseSideChatImageScope("main", "session:side-main")).toBe(true)
  const closing = destroySideChat("main")
  expect(canUseSideChatImageScope("main", "session:side-main")).toBe(false)
  await act(async () => closing)
  expect(canUseSideChatImageScope("main", "session:side-main")).toBe(false)
})
async function mountUtilitySideChat(open = true) {
  const scopeId = "session:side-chat-close"
  if (!readUtilityPanelRuntimeState(scopeId)) {
    writeUtilityPanelRuntimeState(scopeId, {
      ...defaultUtilityPanelRuntimeState(),
      tabs: [{ id: "side-chat-tab", tool: "side-chat", title: "侧边聊天" }],
      activeTabId: "side-chat-tab",
    })
  }
  await act(async () => root.render(<UtilityPanel
    scopeId={scopeId} open={open} maximized={false} onToggleMaximized={() => {}}
    onClose={() => {}} fileOpenRequest={null} reviewOpenRequest={null}
    terminalOpenRequest={null} toolOpenRequest={null} {...callbacks}
  />))
}
async function closeSideChatTab() {
  await act(async () => container.querySelector<HTMLButtonElement>('.utility-tab-strip button[aria-label="关闭标签"]')!.click())
}
async function confirmSideChatClose() {
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent === "关闭并销毁")!.click())
}

it.each(["deleted", "still present"] as const)(
  "requires a fresh auxiliary snapshot before reopening an image tab when the side chat is %s",
  async (source) => {
    const scope = "session:main"
    sideChatTargets.set("main", "side-main")
    useDesktopSessionStore.setState({
      daemonStatus: { phase: "ready", message: "connected", updatedAt: 1 },
    })
    writeUtilityPanelRuntimeState(scope, {
      ...defaultUtilityPanelRuntimeState(),
      tabs: [
        { id: "side-chat-tab", tool: "side-chat", title: "侧边聊天" },
        { id: "agents-tab", tool: "agents", title: "子智能体" },
      ],
      activeTabId: "side-chat-tab",
    })
    const snapshot = sideView("main", 1)
    const imageView: DesktopSessionView = {
      ...snapshot,
      session: {
        ...snapshot.session,
        metadata: { ...snapshot.session.metadata, fork: { sourceSessionId: "main" } },
      },
      messages: [
        {
          id: "image-message", sessionId: "side-main", seq: 1, role: "assistant",
          createdAt: 1, updatedAt: 1, metadata: {},
        },
      ],
      parts: [
        {
          id: "image-part", sessionId: "side-main", messageId: "image-message", seq: 1,
          type: "attachment", status: "completed", assetId: "side-image-asset", intent: "tool_resource",
          displayName: "side-image.png", mediaType: "image/png", sizeBytes: 3,
          createdAt: 1, updatedAt: 1,
          metadata: { source: "image_generation", toolUseId: "image-call", hostImageGeneration: true },
        },
      ],
    }
    const readPreview = vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mediaType: "image/png",
    }))
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:side-chat-image" }
      static revokeObjectURL = revokeObjectURL
    })
    resetBusinessDataFixture()
    Object.assign(window.desktop, {
      attachments: { readPreview },
      businessData: businessDataFixture,
    })
    openAux.mockResolvedValueOnce(imageView)
    const controllerOptions = {
      activeSessionId: "main",
      selectedProjectId: null,
      sessionIds: ["main"],
      defaultLayout: { conversation: 50, utility: 50 },
      collapsedLayout: { conversation: 100, utility: 0 },
      conversationPanelRef: { current: null },
      utilityPanelRef: { current: null },
      workspaceGroupRef: { current: null },
      groupElementRef: { current: null },
      onCollapseSidebar() {},
    }
    function Workspace() {
      const controller = useUtilityPanelController(controllerOptions)
      return (
        <ImageViewerProvider onOpenImage={controller.openImage} scopeId={scope}>
          <UtilityPanel
            scopeId={scope}
            open
            maximized={false}
            onToggleMaximized={controller.toggleMaximized}
            onClose={controller.collapse}
            fileOpenRequest={null}
            reviewOpenRequest={null}
            terminalOpenRequest={null}
            toolOpenRequest={null}
            imageOpenRequest={controller.imageOpenRequest}
            {...callbacks}
          />
        </ImageViewerProvider>
      )
    }
    const viewer = () => Boolean(container.querySelector('[aria-label="图片查看与批注"]'))
    async function click(selector: string) {
      const button = container.querySelector<HTMLButtonElement>(selector)
      expect(button).not.toBeNull()
      await act(async () => button!.click())
    }
    await act(async () => {
      await import("../../../image-viewer/image-viewer")
      root.render(<Workspace />)
    })
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label="查看图片 side-image.png"]')).not.toBeNull()
    )
    await click('[aria-label="查看图片 side-image.png"]')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await vi.dynamicImportSettled()
    })
    await vi.waitFor(() => expect(viewer()).toBe(true))
    expect(readPreview).toHaveBeenCalledExactlyOnceWith({ assetId: "side-image-asset" })

    await click('.utility-tab-strip button[title="子智能体"]')
    const subscriptionId = openAux.mock.calls[0]![0].subscriptionId
    expect(closeAux).toHaveBeenCalledWith({ subscriptionId })
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:side-chat-image")
    expect(viewer()).toBe(false)

    let resolveSnapshot!: (next: DesktopSessionView) => void
    let rejectSnapshot!: (error: Error) => void
    openAux.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveSnapshot = resolve
      rejectSnapshot = reject
    }))
    await click('.utility-tab-strip button[title="side-image.png"]')
    expect(openAux).toHaveBeenCalledTimes(2)
    expect(readPreview).toHaveBeenCalledTimes(1)
    expect(viewer()).toBe(false)
    await emit(imageView, subscriptionId)
    expect(readPreview).toHaveBeenCalledTimes(1)
    expect(viewer()).toBe(false)

    if (source === "deleted") {
      await act(async () => rejectSnapshot(new Error("Session not found: side-main")))
      expect(readPreview).toHaveBeenCalledTimes(1)
      expect(viewer()).toBe(false)
    } else {
      await act(async () => resolveSnapshot(imageView))
      await vi.waitFor(() => expect(viewer()).toBe(true))
      expect(readPreview).toHaveBeenCalledTimes(2)
    }
  }
)

async function submit() {
  expect(container.querySelector("form"), "ordinary shared composer must be present").not.toBeNull()
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  )
}
function draft(source: string, text: string) {
  useDesktopSessionStore.getState().setComposerDraftText(`linked-chat:${source}`, text)
}
function selections(scope: string): string[] {
  return (
    useDesktopSessionStore
      .getState()
      .composerDraftsByScope[scope]?.textSelections?.map((item) => item.text) ?? []
  )
}
async function emit(
  view: DesktopSessionView,
  subscriptionId = openAux.mock.calls.at(-1)![0].subscriptionId
) {
  const update: DesktopSessionUpdate = {
    kind: "snapshot",
    subscriptionId,
    generation: 1,
    deliveryId: `delivery-${++deliveryId}`,
    view,
  }
  await act(async () =>
    listeners.forEach((listener) => listener({ subscriptionId, update }))
  )
}

it("opening and quoting uses the side draft without creating a session or changing the main draft", async () => {
  useDesktopSessionStore.getState().setComposerDraftText("session:main", "main draft")
  draft("main", "side draft")
  appendSideChatQuote("main", "selected text")
  await mount()
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("side draft")
  expect(container.querySelector("form")?.textContent).toContain("1 个已选文本片段")
  expect(selections("linked-chat:main")).toEqual(["selected text"])
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("main draft")
  expect(fork).not.toHaveBeenCalled()
  expect(sendPrompt).not.toHaveBeenCalled()
})

it.each([
  ["full_access", "execute", "steer"],
  ["ask", "execute", undefined],
  ["auto_review", "plan", undefined],
] as const)("sends the side chat default for %s / %s", async (permissionMode, workMode, delivery) => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  view.session.metadata = { runtime: { approvalMode: permissionMode, workMode } }
  view.runs = [{
    id: "side-run", sessionId: view.session.id, status: "running",
    createdAt: 1, updatedAt: 1, metadata: {},
  }]
  openAux.mockResolvedValueOnce(view)
  const store = useDesktopSessionStore.getState()
  store.setComposerDraftText("session:main", "main draft")
  store.setComposerDraftText("session:side-main", "side follow-up")
  await mount()
  expect(container.querySelector('[aria-label="本条消息的发送方式"]')).toBeNull()
  expect(container.querySelector('[aria-label="停止生成"]')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
  const request = sendPrompt.mock.calls[0]?.[0] as SendDesktopPromptInput
  expect(request.sessionId).toBe(view.session.id)
  expect(request.delivery).toBe(delivery)
  expect(request.expectedActiveRunId).toBe(delivery === "steer" ? "side-run" : undefined)
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("main draft")
})

it("uses the side chat's updated permission mode for the next follow-up after admission", async () => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  view.session.metadata = { runtime: { approvalMode: "ask", workMode: "plan" } }
  view.runs = [{
    id: "side-run", sessionId: view.session.id, status: "running",
    createdAt: 1, updatedAt: 1, metadata: {},
  }]
  openAux.mockResolvedValueOnce(view)
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "queued follow-up")
  await mount()
  expect(container.querySelector('[aria-label="本条消息的发送方式"]')).toBeNull()
  await submit()
  const sent = sendPrompt.mock.calls[0]?.[0] as SendDesktopPromptInput
  expect(sent.sessionId).toBe("side-main")
  expect(sent.delivery).toBeUndefined()
  expect(sent.expectedActiveRunId).toBeUndefined()
  await emit({
    ...view, cursor: 1,
    session: { ...view.session, metadata: { runtime: { approvalMode: "full_access", workMode: "plan" } } },
    inputs: [{
      id: sent.id, sessionId: "side-main", seq: 1, delivery: "queue", items: sent.items,
      content: "queued follow-up", attachments: [], createdAt: 1, metadata: {},
    }],
  })
  await act(async () => useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "new follow-up"))
  expect(container.querySelector('[aria-label="本条消息的发送方式"]')).toBeNull()
  await submit()
  expect(sendPrompt).toHaveBeenCalledTimes(2)
  expect(sendPrompt.mock.calls[1]?.[0]).toMatchObject({
    sessionId: "side-main", delivery: "steer", expectedActiveRunId: "side-run",
  })
})

it.each(["applied", "failed"] as const)("keeps a full-access follow-up visible until the side Run reports it %s", async (outcome) => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  const run = { id: "side-run", sessionId: view.session.id, status: "running" as const,
    createdAt: 1, updatedAt: 1, metadata: {} }
  view.session.metadata = { runtime: { approvalMode: outcome === "applied" ? "ask" : "full_access" } }
  view.runs = [run]
  openAux.mockResolvedValueOnce(view)
  const reply = Promise.withResolvers<void>()
  sendPrompt.mockReturnValueOnce(reply.promise)
  const text = "direct side follow-up"
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", text)
  await mount()
  if (outcome === "applied") {
    // The mode change's reply can update the session record before its stream snapshot arrives.
    await act(async () => useDesktopSessionStore.setState(state => ({
      sessions: [...state.sessions.filter(session => session.id !== view.session.id), {
        ...view.session, metadata: { runtime: { approvalMode: "full_access" } },
      }],
    })))
  }
  expect(container.querySelector('[aria-label="本条消息的发送方式"]')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
  const request = sendPrompt.mock.calls[0]![0] as SendDesktopPromptInput
  const message = () => container.querySelector(`[data-message-id="${request.id}"]`)
  const queue = () => container.querySelector('[aria-label="待处理消息"]')
  const input = { id: request.id, sessionId: view.session.id, seq: 1, delivery: "steer" as const,
    items: request.items, content: text, attachments: [], createdAt: 2, metadata: { steerTargetRunId: run.id } }
  expect(message()?.textContent).toContain(text)
  expect(queue()).toBeNull()

  await act(async () => reply.resolve())
  expect(message()?.textContent).toContain(text)
  await emit({ ...view, cursor: 1, inputs: [input] })
  expect(message()?.textContent).toContain("等候进入当前回复")
  expect(queue()).toBeNull()

  if (outcome === "applied") {
    await emit({ ...view, cursor: 2, inputs: [input],
      runs: [{ ...run, metadata: { appliedInputState: { revision: 1, inputIds: [input.id] } } }],
      messages: [{ id: "applied-user", sessionId: view.session.id, seq: 2, role: "user", inputId: input.id, runId: run.id,
        metadata: {}, createdAt: 2, updatedAt: 2 }],
      parts: [{ id: "applied-text", sessionId: view.session.id, messageId: "applied-user", seq: 1, type: "text",
        status: "completed", text, metadata: {}, createdAt: 2, updatedAt: 2 }],
    })
    expect(container.querySelectorAll(`[data-message-id="${request.id}"]`)).toHaveLength(1)
    expect(message()?.textContent).toContain(text)
    expect(message()?.textContent).not.toContain("等候进入当前回复")
    expect(queue()).toBeNull()
  } else {
    await emit({ ...view, cursor: 2, inputs: [input], runs: [{ ...run, status: "interrupted" }] })
    expect(message()).toBeNull()
    expect(queue()?.textContent).toContain("这条补充未进入当前回复")
    const restore = [...queue()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "恢复到草稿")!
    await act(async () => restore.click())
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe(text)
    expect(queue()).toBeNull()
  }
})

it("moves the next queued side message into the transcript before its run starts", async () => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  const input = { id: "queued-side-input", sessionId: view.session.id, seq: 1, delivery: "queue" as const,
    content: "side message ready to start", items: [{ type: "text" as const, text: "side message ready to start" }],
    attachments: [], createdAt: 2, metadata: {} }
  const activeRun = { id: "active", sessionId: view.session.id, status: "running" as const,
    createdAt: 1, updatedAt: 1, metadata: {} }
  const nextRun = { ...activeRun, id: "next", status: "pending" as const, inputId: input.id, createdAt: 2 }
  view.inputs = [input]
  view.runs = [activeRun, nextRun]
  openAux.mockResolvedValueOnce(view)
  await mount()
  const messages = () => container.querySelectorAll(`[data-message-id="${input.id}"]`)
  const queue = () => container.querySelector('[aria-label="待处理消息"]')
  expect(queue()?.textContent).toContain(input.content)
  expect(messages()).toHaveLength(0)

  const ended = { ...activeRun, status: "completed" as const }
  await emit({ ...view, cursor: 1, runs: [ended, nextRun] })
  expect(queue()).toBeNull()
  expect(messages()).toHaveLength(1)
  expect(messages()[0]?.textContent).toContain(input.content)

  await emit({ ...view, cursor: 2, runs: [ended, { ...nextRun, status: "running" }],
    messages: [{ id: "side-user", sessionId: view.session.id, inputId: input.id, runId: nextRun.id,
      seq: 2, role: "user", metadata: {}, createdAt: 2, updatedAt: 2 }],
    parts: [{ id: "side-text", sessionId: view.session.id, messageId: "side-user", seq: 1,
      type: "text", status: "completed", text: input.content, metadata: {}, createdAt: 2, updatedAt: 2 }],
  })
  expect(messages()).toHaveLength(1)
  expect(messages()[0]?.textContent).toContain(input.content)
  expect(sendPrompt).not.toHaveBeenCalled()
})

it("stops only the focused chat on Escape when both chats are running and keeps both drafts", async () => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  view.runs = [{ id: "side-active", sessionId: view.session.id, status: "running", createdAt: 1, updatedAt: 1, metadata: {} }]
  const main = emptySessionView("main")
  main.runs = [{ ...view.runs[0]!, id: "main-active", sessionId: main.session.id }]
  openAux.mockResolvedValueOnce(view)
  useDesktopSessionStore.setState({ sessionView: main })
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "side draft")
  useDesktopSessionStore.getState().setComposerDraftText("session:main", "main draft")
  await act(async () => root.render(
    <MainLayoutContext.Provider value={{
      conversationWorkspace: null, startNewConversation() {}, openSideChat() {},
    }}>
      <ConversationPane {...callbacks} panelOpen onTogglePanel={vi.fn()} onOpenAgents={vi.fn()} />
      <SideChatPanel sourceId="main" active {...callbacks} />
    </MainLayoutContext.Provider>
  ))
  const side = container.querySelector('[aria-label="侧边聊天"]')!
  const editor = side.querySelector<HTMLElement>("#side-chat-composer-main")!
  const escape = (target: HTMLElement, init: KeyboardEventInit = {}) => act(async () => {
    target.focus()
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }))
  })
  await escape(document.body)
  await escape(editor, { isComposing: true })
  await escape(editor, { repeat: true })
  expect(interrupt).not.toHaveBeenCalled()

  const context = side.querySelector<HTMLButtonElement>('[aria-label="添加上下文"]')!
  await act(async () => context.click())
  expect(side.querySelector('[role="listbox"][aria-label="添加上下文"]')).not.toBeNull()
  await escape(editor)
  expect(interrupt).not.toHaveBeenCalled()
  expect(side.querySelector('[role="listbox"][aria-label="添加上下文"]')).toBeNull()

  await escape(editor)
  expect(interrupt).toHaveBeenCalledExactlyOnceWith({ sessionId: "side-main", expectedRunId: "side-active" })
  await escape(container.querySelector<HTMLElement>("#message-composer")!)
  expect(interrupt).toHaveBeenCalledTimes(2)
  expect(interrupt).toHaveBeenLastCalledWith({ sessionId: "main", expectedRunId: "main-active" })
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("side draft")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("main draft")
})

it("keeps queued side messages visible once while a stopped promotion settles", async () => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  const sessionId = view.session.id
  const active = { id: "active", sessionId, status: "running" as const,
    createdAt: 1, updatedAt: 1, metadata: {} }
  const queued = (id: string, seq: number) => ({
    id, sessionId, seq, delivery: "queue" as const, content: id,
    items: [{ type: "text" as const, text: id }], attachments: [], createdAt: seq, metadata: {},
  })
  const first = queued("first queued message", 2)
  const second = queued("second queued message", 3)
  const firstRun = { ...active, id: "first", status: "pending" as const, inputId: first.id, createdAt: 2 }
  const secondRun = { ...firstRun, id: "second", inputId: second.id, createdAt: 3 }
  view.inputs = [first, second]
  view.runs = [active, firstRun, secondRun]
  openAux.mockResolvedValueOnce(view)
  const reply = Promise.withResolvers<void>()
  const promoteQueuedPrompt = vi.fn(() => reply.promise)
  Object.assign(window.desktop.sessions, { promoteQueuedPrompt })
  await mount()
  const queue = () => container.querySelector('[aria-label="待处理消息"]')!
  const transcriptMessages = () =>
    container.querySelectorAll(`[data-message-id="${first.id}"], [data-message-id="${second.id}"]`)
  const promote = Array.from(queue().querySelectorAll("button"))
    .find((button) => button.textContent?.trim() === "补充到当前回复")!
  await act(async () => promote.click())
  expect(promoteQueuedPrompt).toHaveBeenCalledWith({
    sessionId, inputId: first.id, queuedRunId: firstRun.id, expectedActiveRunId: active.id,
  })

  const stopped = { ...active, status: "interrupted" as const }
  await emit({ ...view, cursor: 1, runs: [stopped, firstRun, secondRun] })
  expect(queue().textContent).toContain(first.content)
  expect(queue().textContent).toContain(second.content)
  expect(transcriptMessages()).toHaveLength(0)

  const failed = { ...firstRun, status: "interrupted" as const, metadata: {
    promotion: { kind: "failed", queuedRunId: firstRun.id, inputId: first.id, activeRunId: active.id },
  } }
  await emit({ ...view, cursor: 2, runs: [stopped, failed, secondRun] })
  await act(async () => reply.reject(new Error("promotion interrupted")))
  expect(queue().textContent).toContain(first.content)
  expect(queue().textContent).not.toContain(second.content)
  expect(transcriptMessages()).toHaveLength(1)
  expect(transcriptMessages()[0]?.textContent).toContain(second.content)

  const restore = Array.from(queue().querySelectorAll("button"))
    .find((button) => button.textContent?.trim() === "恢复到草稿")!
  await act(async () => restore.click())
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe(first.content)
  expect(transcriptMessages()).toHaveLength(1)
})

it("routes queue promotion and cancellation only to the side view", async () => {
  sideChatTargets.set("main", "side-main")
  const view = sideView()
  view.inputs = [{
    id: "queued-input", sessionId: "side-main", seq: 1, delivery: "queue",
    content: "queued for side", items: [{ type: "text", text: "queued for side" }],
    attachments: [], createdAt: 1, metadata: {},
  }]
  view.runs = [{
    id: "side-run", sessionId: "side-main", status: "running", createdAt: 1, updatedAt: 1, metadata: {},
  }, {
    id: "side-queued", sessionId: "side-main", inputId: "queued-input",
    status: "pending", createdAt: 2, updatedAt: 2, metadata: {},
  }]
  openAux.mockResolvedValueOnce(view)
  let finishPromotion!: () => void
  const promote = vi.fn(() => new Promise<void>(resolve => { finishPromotion = resolve }))
  const cancel = vi.fn(async () => {})
  Object.assign(window.desktop.sessions, { promoteQueuedPrompt: promote, cancelQueuedPrompt: cancel })
  await mount()
  const button = Array.from(container.querySelectorAll("button"))
    .find(candidate => candidate.textContent?.trim() === "补充到当前回复")!
  await act(async () => button.click())
  expect(promote).toHaveBeenCalledWith({
    sessionId: "side-main", inputId: "queued-input", queuedRunId: "side-queued", expectedActiveRunId: "side-run",
  })
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="删除待处理消息"]')!.click())
  expect(cancel).toHaveBeenCalledWith({ sessionId: "side-main", inputId: "queued-input", queuedRunId: "side-queued" })
  await act(async () => finishPromotion())
  expect(useDesktopSessionStore.getState().sessionRuntimes["side-main"]?.queuedPromptActions["side-main:side-queued"])
    .toMatchObject({ kind: "cancel", phase: "acknowledged" })
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
})

it("sends an annotation-only side draft and consumes only that scope's package", async () => {
  sideChatTargets.set("main", "side-main")
  const state = useDesktopSessionStore.getState()
  const annotation = {
    id: "side-annotation",
    pageUrl: "https://example.test",
    target: "提交",
    selector: "#submit",
    locatorKind: "unique-id" as const,
    tagName: "button",
    role: "button",
    name: "提交",
    comment: "调整侧聊按钮间距",
  }
  const mainAnnotation = { ...annotation, id: "main-annotation", comment: "保留主聊天意见" }
  state.putBrowserAnnotation("session:side-main", annotation)
  state.putBrowserAnnotation("session:main", mainAnnotation)
  await mount()
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("")
  expect(container.textContent).toContain("1 条批注")
  expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')?.disabled).toBe(false)
  await submit()
  expect(sendPrompt).toHaveBeenCalledOnce()
  const request = sendPrompt.mock.calls[0]![0] as SendDesktopPromptInput
  expect(request.sessionId).toBe("side-main")
  const text = request.items
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("")
  expect(text).toContain("调整侧聊按钮间距")
  expect(text).not.toContain("保留主聊天意见")
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["session:side-main"]?.browserAnnotations
  ).toEqual([])
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["session:main"]?.browserAnnotations
  ).toEqual([mainAnnotation])
})

it("ignores previous durable target associations stored in localStorage", async () => {
  localStorage.setItem("vykor.desktop.linked-chat-targets", JSON.stringify({ main: "legacy-fork" }))
  await mount()
  expect(openAux).not.toHaveBeenCalled()
  expect(fork).not.toHaveBeenCalled()
})

it("requires confirmation before destroying a side tab and cancellation preserves its records and draft", async () => {
  sideChatTargets.set("main", "side-main")
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "keep draft")
  await mountUtilitySideChat()
  await closeSideChatTab()
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
  expect(document.body.textContent).toContain("无法恢复")
  expect(deleteSession).not.toHaveBeenCalled()
  await act(async () => document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click())
  expect(sideChatTargets.get("main")).toBe("side-main")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("keep draft")
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
})

it("destroys only the temporary session after confirmation and removes its drafts and runtime cache", async () => {
  sideChatTargets.set("main", "side-main")
  useDesktopSessionStore.getState().setComposerDraftText("session:main", "primary draft")
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "temporary draft")
  await mountUtilitySideChat()
  expect(useDesktopSessionStore.getState().sessionRuntimes["side-main"]).toBeDefined()
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(deleteSession).toHaveBeenCalledExactlyOnceWith("side-main")
  expect(sideChatTargets.has("main")).toBe(false)
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("")
  expect(useDesktopSessionStore.getState().sessionRuntimes["side-main"]).toBeUndefined()
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("primary draft")
})

it("discards a prefork draft on confirmed tab close without creating or deleting a session", async () => {
  draft("main", "not sent")
  appendSideChatQuote("main", "quote")
  await mountUtilitySideChat()
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(fork).not.toHaveBeenCalled()
  expect(deleteSession).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("")
  expect(selections("linked-chat:main")).toEqual([])
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
})

it("keeps the tab, target and draft when deletion fails, allowing a retry", async () => {
  sideChatTargets.set("main", "side-main")
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "keep draft")
  deleteSession.mockRejectedValueOnce(new Error("delete offline"))
  await mountUtilitySideChat()
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(document.body.textContent).toContain("delete offline")
  expect(sideChatTargets.get("main")).toBe("side-main")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("keep draft")
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
  await confirmSideChatClose()
  expect(sideChatTargets.has("main")).toBe(false)
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
})

it("does not destroy a temporary chat when the utility panel is hidden or the component unmounts", async () => {
  sideChatTargets.set("main", "side-main")
  await mountUtilitySideChat()
  await mountUtilitySideChat(false)
  await act(async () => root.render(null))
  expect(deleteSession).not.toHaveBeenCalled()
  expect(sideChatTargets.get("main")).toBe("side-main")
})

it("waits for a pending first creation before destroying it and never sends the captured prompt", async () => {
  let finish!: (value: ReturnType<typeof sideView>["session"]) => void
  fork.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  draft("main", "do not send")
  await mountUtilitySideChat()
  await submit()
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
  await act(async () => finish(sideView().session))
  expect(deleteSession).toHaveBeenCalledExactlyOnceWith("side-main")
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(sideChatTargets.has("main")).toBe(false)
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
})

it("does not restore or send to a destroyed target when its initial model setting finishes late", async () => {
  const original = { id: "test-model", label: "Original", provider: "Test", providerName: "test" }
  const alternate = { ...original, id: "alternate", label: "Alternate" }
  useDesktopSessionStore.setState({ models: [original, alternate] })
  let finish!: () => void
  const updateModel = vi.fn(() => new Promise<ReturnType<typeof sideView>["session"]>((resolve) => {
    finish = () => resolve({ ...sideView().session, model: "alternate" })
  }))
  Object.assign(window.desktop.sessions, { updateModel })
  draft("main", "do not send")
  await mountUtilitySideChat()
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Original")!.click())
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((item) => item.textContent === "Alternate")!.click())
  await submit()
  expect(updateModel).toHaveBeenCalledTimes(1)
  await closeSideChatTab()
  await confirmSideChatClose()
  await act(async () => finish())
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(useDesktopSessionStore.getState().sessions.map((session) => session.id)).toEqual(["main"])
  expect(useDesktopSessionStore.getState().sessionRuntimes["side-main"]).toBeUndefined()
  expect(sideChatTargets.has("main")).toBe(false)
})

it("allows confirmed close when the service has already lost the temporary session", async () => {
  sideChatTargets.set("main", "side-main")
  await mountUtilitySideChat()
  deleteSession.mockRejectedValueOnce(new Error("Session not found: side-main"))
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(sideChatTargets.has("main")).toBe(false)
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
})

it.each([
  { id: "main" },
  { parentId: "other-main" },
  { storage: "sqlite" as const },
])("refuses to delete a target with mismatched identity, source or storage: %s", async (patch) => {
  sideChatTargets.set("main", "side-main")
  await mountUtilitySideChat()
  openAux.mockResolvedValueOnce({ ...sideView(), session: { ...sideView().session, ...patch } })
  await closeSideChatTab()
  await confirmSideChatClose()
  expect(deleteSession).not.toHaveBeenCalled()
  expect(sideChatTargets.get("main")).toBe("side-main")
  expect(document.body.textContent).toContain("来源不匹配")
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
})

it("does not close or delete the new source when switching main chats while deletion is pending", async () => {
  sideChatTargets.set("main", "side-main")
  sideChatTargets.set("other", "side-other")
  let finish!: (ids: string[]) => void
  deleteSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await mountUtilitySideChat()
  await closeSideChatTab()
  await confirmSideChatClose()
  await act(async () => useDesktopSessionStore.setState({ activeSessionId: "other", sessionView: emptySessionView("other") }))
  await act(async () => finish(["side-main"]))
  expect(deleteSession).toHaveBeenCalledExactlyOnceWith("side-main")
  expect(sideChatTargets.get("other")).toBe("side-other")
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})

it("does not close a returned source tab after leaving and returning while deletion is pending", async () => {
  sideChatTargets.set("main", "side-main")
  let finish!: (ids: string[]) => void
  deleteSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await mountUtilitySideChat()
  await closeSideChatTab()
  await confirmSideChatClose()
  await act(async () =>
    useDesktopSessionStore.setState({
      activeSessionId: "other",
      sessionView: emptySessionView("other"),
    })
  )
  await act(async () =>
    useDesktopSessionStore.setState({
      activeSessionId: "main",
      sessionView: emptySessionView("main"),
    })
  )
  await act(async () => finish(["side-main"]))
  expect(deleteSession).toHaveBeenCalledExactlyOnceWith("side-main")
  expect(container.querySelector('section[aria-label="侧边聊天"]')).not.toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})

it.each(["关闭其他标签", "关闭右侧标签"])("also confirms destruction through %s", async (action) => {
  sideChatTargets.set("main", "side-main")
  writeUtilityPanelRuntimeState("session:side-chat-close", {
    ...defaultUtilityPanelRuntimeState(),
    tabs: [
      { id: "files-tab", tool: "files", title: "文件" },
      { id: "side-chat-tab", tool: "side-chat", title: "侧边聊天" },
    ],
    activeTabId: "side-chat-tab",
  })
  await mountUtilitySideChat()
  const trigger = container.querySelector<HTMLButtonElement>('.utility-tab-strip button[title="文件"]')!
  await act(async () => trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })))
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent === action)!.click())
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
  expect(deleteSession).not.toHaveBeenCalled()
  await confirmSideChatClose()
  expect(sideChatTargets.has("main")).toBe(false)
  expect(container.querySelector('section[aria-label="侧边聊天"]')).toBeNull()
  expect(readUtilityPanelRuntimeState("session:side-chat-close")?.tabs.map((tab) => tab.id)).toEqual(["files-tab"])
})

it("selected snippets can be previewed and removed without editing the question or sending", async () => {
  draft("main", "my question")
  appendSideChatQuote("main", "<script>literal & safe</script>\nsecond line")
  appendSideChatQuote("main", "other passage")
  await mount()
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="查看已选文本片段"]')!
  expect(trigger).not.toBeNull()
  expect(trigger.textContent).toContain("2 个已选文本片段")
  await act(async () => trigger.click())
  expect(document.body.textContent).toContain("<script>literal & safe</script>\nsecond line")
  expect(document.querySelector('[data-slot="popover-content"] script')).toBeNull()
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="移除文本片段 1"]')!.click()
  )
  expect(selections("linked-chat:main")).toEqual(["other passage"])
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("my question")
  expect(fork).not.toHaveBeenCalled()
  expect(sendPrompt).not.toHaveBeenCalled()
})

it("a successful send includes selected text as context and removes it from the composer", async () => {
  draft("main", "explain this")
  appendSideChatQuote("main", "original passage")
  await mount()
  await submit()
  expect(sendPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "side-main",
      items: [
        { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
        { type: "text", text: "选中文本片段：\n> original passage\n\n" },
        { type: "text", text: "explain this" },
      ],
    })
  )
  expect(selections("session:side-main")).toEqual([])
  expect(container.querySelector('[aria-label="查看已选文本片段"]')).toBeNull()
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("")
})

it("removing the last snippet closes the preview and a later quote does not reopen it or take input focus", async () => {
  draft("main", "my question")
  appendSideChatQuote("main", "first passage")
  await mount()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="查看已选文本片段"]')!.click()
  )
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="移除文本片段 1"]')!.click()
  )
  expect(container.querySelector('[aria-label="查看已选文本片段"]')).toBeNull()
  await act(async () => appendSideChatQuote("main", "next passage"))
  expect(container.querySelector('[aria-label="查看已选文本片段"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="popover-content"]')).toBeNull()
  expect(document.activeElement?.id).toBe("side-chat-composer-main")
})

it("failed sends retain selected text and retry the same ordinary input", async () => {
  sendPrompt.mockRejectedValueOnce(new Error("offline"))
  draft("main", "retry question")
  appendSideChatQuote("main", "retry passage")
  await mount()
  await submit()
  const first = sendPrompt.mock.calls[0]![0]
  expect(selections("session:side-main")).toEqual(["retry passage"])
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("retry question")
  await act(async () => root.render(null))
  await mount()
  expect(container.querySelector('[aria-label="查看已选文本片段"]')).not.toBeNull()
  await submit()
  expect(sendPrompt.mock.calls[1]![0]).toEqual(first)
  expect(selections("session:side-main")).toEqual([])
})

it("reopening with new source context retains previous target snippets without an invisible draft conflict", async () => {
  sideChatTargets.set("main", "side-main")
  await mount()
  await act(async () => appendSideChatQuote("main", "previous passage"))
  await act(async () => root.render(null))
  draft("main", "next question")
  appendSideChatQuote("main", "new passage")
  await mount()
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(selections("session:side-main")).toEqual(["previous passage", "new passage"])
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("next question")
  await submit()
  expect(sendPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      items: [
        { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
        { type: "text", text: "选中文本片段：\n> previous passage\n\n" },
        { type: "text", text: "选中文本片段：\n> new passage\n\n" },
        { type: "text", text: "next question" },
      ],
    })
  )
  expect(selections("session:side-main")).toEqual([])
  expect(fork).not.toHaveBeenCalled()
})

it("successful acknowledgement consumes only submitted snippets even if a new identical snippet arrives", async () => {
  let finish!: () => void
  sendPrompt.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      })
  )
  draft("main", "question")
  appendSideChatQuote("main", "same passage")
  await mount()
  await submit()
  await act(async () => appendSideChatQuote("main", "same passage"))
  await act(async () => finish())
  expect(selections("session:side-main")).toEqual(["same passage"])
  expect(container.querySelector('[aria-label="查看已选文本片段"]')?.textContent).toContain(
    "1 个已选文本片段"
  )
})

it("first send forks once, sends normal context, skill, plugin and attachment items, and leaves the primary view intact", async () => {
  useDesktopSessionStore.getState().setComposerDraftDocument(
    "linked-chat:main",
    composerDocument([
      { type: "text", text: "question" },
      { type: "skill", name: "inspect", path: "/skill", displayName: "inspect" },
      { type: "capability", kind: "plugin", pluginId: "plugin-1", displayName: "Plugin" },
    ])
  )
  useDesktopSessionStore.setState({
    composerDraftsByScope: {
      ...useDesktopSessionStore.getState().composerDraftsByScope,
      "linked-chat:main": {
        ...useDesktopSessionStore.getState().composerDraftsByScope["linked-chat:main"]!,
        attachments: [
          {
            draftId: "draft-1",
            taskId: "upload-1",
            displayName: "notes.txt",
            declaredMediaType: "text/plain",
            mediaType: "text/plain",
            sizeBytes: 12,
            status: "ready",
            assetId: "asset-1",
            bytesUploaded: 12,
            progress: 1,
          },
        ],
      },
    },
  })
  const primary = useDesktopSessionStore.getState().sessionView
  await mount()
  await submit()
  expect(fork).toHaveBeenCalledExactlyOnceWith({ sessionId: "main", storage: "memory", copyHistory: false })
  expect(localStorage.getItem("vykor.desktop.linked-chat-targets")).toBeNull()
  expect(sendPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "side-main",
      items: [
        { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
        { type: "text", text: "question" },
        { type: "skill", name: "inspect", path: "/skill", displayName: "inspect" },
        { type: "capability", kind: "plugin", pluginId: "plugin-1", displayName: "Plugin" },
      ],
      attachments: [{ assetId: "asset-1", intent: "auto", displayName: "notes.txt" }],
    })
  )
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("")
})

it("failed send preserves the draft, fork ID and ordinary stable input ID across close and retry", async () => {
  sendPrompt.mockRejectedValueOnce(new Error("offline"))
  draft("main", "retry me")
  await mount()
  await submit()
  expect(container.textContent).toContain("offline")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("retry me")
  const first = sendPrompt.mock.calls[0]![0]
  await act(async () => root.render(null))
  await mount()
  await submit()
  expect(fork).toHaveBeenCalledTimes(1)
  expect(sendPrompt.mock.calls[1]![0]).toEqual(first)
})

it("synchronously blocks duplicate first submits while the ordinary fork is pending", async () => {
  let finish!: (value: ReturnType<typeof sideView>["session"]) => void
  fork.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  draft("main", "once")
  await mount()
  await submit()
  await submit()
  expect(fork).toHaveBeenCalledTimes(1)
  await act(async () => finish(sideView().session))
  expect(sendPrompt).toHaveBeenCalledTimes(1)
})

it("accepts only its target and subscription without cursor rollback, reconciles runtime and stops only side", async () => {
  draft("main", "hello")
  await mount()
  await submit()
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const running: DesktopSessionView = {
    ...sideView("main", 4),
    runs: [
      {
        id: "side-run",
        sessionId: "side-main",
        status: "running",
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
  await emit(running)
  await emit(sideView("main", 2))
  await emit(sideView("other", 99))
  await emit(sideView("main", 99), "foreign")
  expect(container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="停止生成"]')!.click()
  )
  expect(interrupt).toHaveBeenCalledWith({ sessionId: "side-main", expectedRunId: "side-run" })
  const stopping = container.querySelector<HTMLButtonElement>('[aria-label="正在停止"]')
  expect(stopping).not.toBeNull()
  expect(stopping!.disabled).toBe(true)
  expect(stopping!.getAttribute("aria-busy")).toBe("true")
  await act(async () => stopping!.click())
  expect(interrupt).toHaveBeenCalledTimes(1)
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
  expect(useDesktopSessionStore.getState().sessionView?.session.id).toBe("main")

  await emit({ ...running, cursor: 5, runs: [{ ...running.runs[0]!, status: "interrupted" }] })
  expect(container.querySelector('[aria-label="正在停止"]')).toBeNull()
  await emit({ ...running, cursor: 6, runs: [{ ...running.runs[0]!, id: "side-next-run" }] })
  expect(container.querySelector<HTMLButtonElement>('[aria-label="停止生成"]')!.disabled).toBe(false)
  await mount("main", false)
  expect(closeAux).toHaveBeenCalled()
  expect(interrupt).toHaveBeenCalledTimes(1)
})

it("applies an auxiliary part delta and acknowledges it after updating the displayed view", async () => {
  const initial = sideView("main", 1)
  initial.messages.push({
    id: "message-1",
    sessionId: "side-main",
    seq: 1,
    role: "assistant",
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  })
  initial.parts.push({
    id: "part-1",
    sessionId: "side-main",
    messageId: "message-1",
    seq: 1,
    type: "text",
    status: "running",
    text: "hello",
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  })
  openAux.mockResolvedValueOnce(initial)
  draft("main", "question")
  await mount()
  await submit()
  await act(async () => { await Promise.resolve() })
  const subscriptionId = openAux.mock.calls.at(-1)![0].subscriptionId
  const runtimeBeforeDelta =
    useDesktopSessionStore.getState().sessionRuntimes["side-main"]
  expect(runtimeBeforeDelta).toBeDefined()
  const update: DesktopSessionUpdate = {
    kind: "part-delta",
    subscriptionId,
    generation: 1,
    deliveryId: "side-delivery-1",
    sessionId: "side-main",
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
  await act(async () =>
    listeners.forEach((listener) => listener({ subscriptionId, update }))
  )

  expect(container.textContent).toContain("hello world")
  expect(useDesktopSessionStore.getState().sessionRuntimes["side-main"]).toBe(runtimeBeforeDelta)
  expect(acknowledgeUpdate).toHaveBeenCalledWith({
    subscriptionId,
    generation: 1,
    deliveryId: "side-delivery-1",
    result: "applied",
  })
})

it("rejects a late open snapshot after a newer event", async () => {
  let finish!: (view: DesktopSessionView) => void
  openAux.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  draft("main", "question")
  await mount()
  await submit()
  await emit({ ...sideView("main", 5), session: { ...sideView().session, status: "archived" } })
  await act(async () => finish(sideView("main", 1)))
  expect(container.textContent).toContain("归档")
  expect(container.querySelector("form")).toBeNull()
})

it("closes an auxiliary open that finishes after observation has restarted", async () => {
  sideChatTargets.set("main", "side-main")
  let finishOldOpen!: (view: DesktopSessionView) => void
  openAux.mockImplementationOnce(() => new Promise((resolve) => { finishOldOpen = resolve }))
  await mount()
  const oldSubscriptionId = openAux.mock.calls[0]![0].subscriptionId
  await mount("main", false)
  expect(closeAux).toHaveBeenCalledWith({ subscriptionId: oldSubscriptionId })
  await mount("main", true)
  expect(openAux.mock.calls.at(-1)![0].subscriptionId).not.toBe(oldSubscriptionId)
  closeAux.mockClear()

  await act(async () => finishOldOpen({
    ...sideView("main", 5),
    session: { ...sideView().session, status: "archived" },
  }))

  expect(closeAux).toHaveBeenCalledExactlyOnceWith({ subscriptionId: oldSubscriptionId })
  expect(container.querySelector("form")).not.toBeNull()
})

it("keeps A and B drafts and routes quoted text to each correct side", async () => {
  draft("main", "A")
  draft("B", "B")
  await mount()
  await submit()
  await mount("B")
  await act(async () => appendSideChatQuote("main", "quote A"))
  await act(async () => appendSideChatQuote("B", "quote B"))
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("B")
  expect(selections("linked-chat:B")).toEqual(["quote B"])
  expect(selections("linked-chat:main")).toEqual(["quote A"])
  await mount("main")
  expect(selections("session:side-main")).toEqual(["quote A"])
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("")
  expect(fork).toHaveBeenCalledTimes(1)
})

function visibleControls<T extends HTMLElement>(selector: string): T[] {
  return [...container.querySelectorAll<T>(selector)].filter(
    (element) => !element.closest("[hidden], [inert], [aria-hidden=true]")
  )
}

function pageRequests(direction: "上一个请求" | "下一个请求"): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${direction}"]`)
  expect(button).not.toBeNull()
  return act(async () => button!.click())
}

it("keeps a failed side-chat approval on its card when paging away and retrying", async () => {
  draft("main", "question")
  await mount()
  await submit()
  const view = {
    ...sideView("main", 1),
    permissions: [
      {
        id: "p-1",
        sessionId: "side-main",
        runId: "run-1",
        toolCallId: "call-1",
        toolName: "Shell",
        status: "pending" as const,
        payload: { input: { command: "pnpm test" } },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "p-2", sessionId: "side-main", toolName: "Read", status: "pending" as const,
        payload: { input: { file_path: "src/index.ts" } }, createdAt: 2, updatedAt: 2,
      },
    ],
  }
  await emit(view)
  replyPermission.mockRejectedValueOnce(new Error("permission offline"))
  const allow = () => visibleControls<HTMLButtonElement>("button").find((button) => button.textContent === "允许本次")!
  await act(async () => allow().click())
  expect(replyPermission).toHaveBeenCalledWith({
    permissionId: "p-1",
    status: "approved",
    decision: "once",
  })
  expect(
    Object.values(useDesktopSessionStore.getState().sessionRuntimes["side-main"]!.operations)
  ).toContainEqual(
    expect.objectContaining({ sessionId: "side-main", target: "p-1", phase: "failed" })
  )
  const visibleErrors = () => visibleControls('[role="alert"]').map((alert) => alert.textContent)
  expect(visibleErrors()).toContain("permission offline")
  await pageRequests("下一个请求")
  expect(visibleErrors()).not.toContain("permission offline")
  await pageRequests("上一个请求")
  expect(visibleErrors()).toContain("permission offline")
  await act(async () => allow().click())
  expect(replyPermission).toHaveBeenCalledTimes(2)
  expect(replyPermission).toHaveBeenLastCalledWith({ permissionId: "p-1", status: "approved", decision: "once" })
})

it("keeps automatic review quiet and only shows an approval card when the reviewer needs the user", async () => {
  draft("main", "question")
  await mount()
  await submit()
  const view: DesktopSessionView = {
    ...sideView("main", 1),
    permissions: [{
      id: "reviewing-shell", sessionId: "side-main", toolName: "Shell", status: "pending",
      payload: { approvalReview: { status: "reviewing", startedAt: 1 } },
      createdAt: 1, updatedAt: 1,
    }],
  }
  await emit(view)
  expect(container.textContent).not.toContain("运行命令")
  expect([...container.querySelectorAll("button")].some((button) => button.textContent === "允许本次")).toBe(false)

  await emit({
    ...view, cursor: 2,
    permissions: view.permissions.map((permission) => ({
      ...permission, updatedAt: 2,
      payload: { approvalReview: { status: "ask_user", startedAt: 1, reason: "需要你确认操作范围" } },
    })),
  })
  expect(container.textContent).toContain("运行命令")
  expect(container.textContent).toContain("Shell")
  expect(container.textContent).toContain("需要你确认操作范围")
  expect([...container.querySelectorAll("button")].some((button) => button.textContent === "允许本次")).toBe(true)
})

it.each(["ask_user", "timed_out"])("removes a %s approval banner after confirmation while retaining other pending requests", async (reviewStatus) => {
  draft("main", "question")
  await mount()
  await submit()
  const view: DesktopSessionView = {
    ...sideView("main", 1),
    permissions: [
      {
        id: "reviewed-shell", sessionId: "side-main", toolName: "Shell", status: "pending",
        payload: { approvalReview: { status: reviewStatus, startedAt: 1 } },
        createdAt: 1, updatedAt: 1,
      },
      {
        id: "pending-fetch", sessionId: "side-main", toolName: "WebFetch", status: "pending",
        payload: {}, createdAt: 1, updatedAt: 1,
      },
    ],
  }
  await emit(view)
  expect(container.textContent).toContain("运行命令")
  const allow = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "允许本次"
  )!
  await act(async () => allow.click())
  expect(replyPermission).toHaveBeenCalledWith({
    permissionId: "reviewed-shell", status: "approved", decision: "once",
  })

  await emit({
    ...view, cursor: 2,
    permissions: view.permissions.map((permission) => permission.id === "reviewed-shell"
      ? { ...permission, status: "approved", updatedAt: 2 }
      : permission),
  })
  expect(container.textContent).not.toContain("运行命令")
  expect(container.textContent).not.toContain("已批准")
  expect(container.textContent).toContain("WebFetch")
  expect([...container.querySelectorAll("button")].filter((button) => button.textContent === "允许本次")).toHaveLength(1)

  await emit({
    ...view, cursor: 3,
    permissions: view.permissions.map((permission) => ({ ...permission, status: "denied", updatedAt: 3 })),
  })
  expect([...container.querySelectorAll("button")].some((button) => button.textContent === "允许本次")).toBe(false)
})

function SelectionHarness({
  revision = 0,
  sourceId = "main",
}: {
  revision?: number
  sourceId?: string
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  return (
    <MainLayoutContext.Provider
      value={{
        conversationWorkspace: null,
        startNewConversation() {},
        openSideChat: (source, text) => appendSideChatQuote(source, text),
      }}
    >
      <div ref={viewportRef}>
        <p data-message tabIndex={0}>
          select this
        </p>
        <span>{revision}</span>
        <textarea defaultValue="exclude this" />
      </div>
      <SideChatSelectionActions sourceId={sourceId} viewportRef={viewportRef} />
    </MainLayoutContext.Provider>
  )
}
function selectText() {
  const text = container.querySelector("[data-message]")!.firstChild!
  const range = document.createRange()
  range.selectNodeContents(text)
  window.getSelection()!.removeAllRanges()
  window.getSelection()!.addRange(range)
  document.dispatchEvent(new Event("selectionchange"))
}
it("the complete drag, stream update, mouseup and click gesture leaves a clickable selection menu", async () => {
  await act(async () => root.render(<SelectionHarness />))
  const message = container.querySelector("[data-message]")!
  await act(async () => message.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
  await act(async () => selectText())
  await act(async () => root.render(<SelectionHarness revision={1} />))
  await act(async () => message.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })))
  await act(async () => message.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === "在侧边聊天中提问"
  )!
  expect(button).toBeDefined()
  await act(async () => {
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
    button.click()
  })
  expect(selections("linked-chat:main")).toEqual(["select this"])
  expect(fork).not.toHaveBeenCalled()
})
it("keyboard selection opens without moving focus and a second outside click or Escape closes it", async () => {
  await act(async () => root.render(<SelectionHarness />))
  container.querySelector<HTMLElement>("[data-message]")!.focus()
  const focused = document.activeElement
  await act(async () => selectText())
  const label = () =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === "在侧边聊天中提问")
  expect(label()).toBeDefined()
  expect(document.activeElement).toBe(focused)
  await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
  await act(async () => document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  expect(label()).toBeUndefined()
  await act(async () => selectText())
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  )
  expect(label()).toBeUndefined()
})

it("a quotation added while fork is delayed stays in the ordinary draft and is not included in the older send", async () => {
  let finish!: (value: ReturnType<typeof sideView>["session"]) => void
  fork.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  draft("main", "old question")
  await mount()
  await submit()
  await act(async () => appendSideChatQuote("main", "new quote"))
  await act(async () => finish(sideView().session))
  expect(sendPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      items: [
        { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
        { type: "text", text: "old question" },
      ],
    })
  )
  expect(selections("session:side-main")).toEqual(["new quote"])
})

it("keeps an AskUser draft while paging through side chat approvals and records its reply only in the side runtime", async () => {
  draft("main", "question")
  await mount()
  await submit()
  await emit({
    ...sideView("main", 2),
    permissions: [
      {
        id: "ask-1",
        sessionId: "side-main",
        toolName: "AskUser",
        status: "pending",
        payload: {
          input: {
            kind: "question",
            questions: [{ question: "Which option?", options: ["Alpha", "Beta"] }],
          },
        },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "shell-2", sessionId: "side-main", toolName: "Shell", status: "pending",
        payload: { input: { command: "pnpm typecheck" } }, createdAt: 2, updatedAt: 2,
      },
    ],
  })
  expect(container.textContent).toContain("Which option?")
  await act(async () =>
    [...container.querySelectorAll<HTMLElement>("button,[role=radio]")]
      .find((item) => item.textContent?.includes("Alpha"))!
      .click()
  )
  await pageRequests("下一个请求")
  expect(container.textContent).toContain("2 / 2")
  expect(visibleControls("button").some((button) => button.textContent === "Alpha")).toBe(false)
  expect(visibleControls("button").some((button) => button.textContent === "允许本次")).toBe(true)
  await pageRequests("上一个请求")
  expect(visibleControls("button").find((button) => button.textContent === "Alpha")?.getAttribute("aria-pressed")).toBe("true")
  expect(replyPermission).not.toHaveBeenCalled()
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent?.includes("提交"))!
      .click()
  )
  expect(replyPermission).toHaveBeenCalledWith({
    permissionId: "ask-1",
    status: "approved",
    decision: "once",
    answer: '{"selected":{"0":[0]},"custom":{"0":""}}',
  })
  expect(useDesktopSessionStore.getState().sessionRuntimes["main"]?.operations ?? {}).toEqual({})
})

it.each(["wrong parent", "wrong ID", "deleted"])(
  "persisted target with %s cannot send or create a replacement",
  async (kind) => {
    sideChatTargets.set("main", "side-main")
    useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "do not send")
    if (kind === "deleted") openAux.mockRejectedValueOnce(new Error("session_not_found"))
    else
      openAux.mockResolvedValueOnce(
        kind === "wrong ID"
          ? sideView("other")
          : { ...sideView(), session: { ...sideView().session, parentId: "other" } }
      )
    await mount()
    await submit()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(fork).not.toHaveBeenCalled()
  }
)

it.each([
  "Session not found: side-main",
  "Error invoking remote method 'session:aux-open': Error: Session not found: side-main",
  "Error invoking remote method 'session:aux-open': VykorApiError: Session not found: side-main",
])("recreates an expired temporary target on the next send and retains its draft: %s", async (message) => {
  sideChatTargets.set("main", "side-main")
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "unsent question")
  useDesktopSessionStore.setState((state) => ({
    composerDraftsByScope: {
      ...state.composerDraftsByScope,
      "session:side-main": {
        ...state.composerDraftsByScope["session:side-main"]!,
        textSelections: [{ id: "quoted", text: "quoted passage" }],
        attachments: [{ draftId: "file", taskId: "upload", assetId: "asset", displayName: "note.txt",
          declaredMediaType: "text/plain", mediaType: "text/plain", sizeBytes: 2,
          status: "ready", bytesUploaded: 2, progress: 1 }],
      },
    },
  }))
  openAux.mockRejectedValueOnce(new Error(message))
  const primary = useDesktopSessionStore.getState().sessionView

  await mount()

  expect(sideChatTargets.has("main")).toBe(false)
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("unsent question")
  expect(selections("linked-chat:main")).toEqual(["quoted passage"])
  expect(fork).not.toHaveBeenCalled()
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)

  await act(async () => root.render(null))
  await mount()
  expect(openAux).toHaveBeenCalledTimes(1)
  const replacement = { ...sideView(), session: { ...sideView().session, id: "side-recreated" } }
  fork.mockResolvedValueOnce(replacement.session)
  openAux.mockResolvedValueOnce(replacement)
  await submit()

  expect(fork).toHaveBeenCalledExactlyOnceWith({ sessionId: "main", storage: "memory", copyHistory: false })
  expect(sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: "side-recreated",
    items: [
      { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
      { type: "text", text: "选中文本片段：\n> quoted passage\n\n" },
      { type: "text", text: "unsent question" },
    ],
    attachments: [{ assetId: "asset", intent: "auto", displayName: "note.txt" }],
  }))
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
})

it.each(["Failed to fetch", "Session not found: other-target"])(
  "keeps the existing target and draft on an unconfirmed failure: %s", async (message) => {
    sideChatTargets.set("main", "side-main")
    useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "keep this question")
    openAux.mockRejectedValueOnce(new Error(message))

    await mount()
    await submit()

    expect(sideChatTargets.get("main")).toBe("side-main")
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("keep this question")
    expect(fork).not.toHaveBeenCalled()
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
  }
)

it("checks a reconnecting target without replacing its live subscription and recovers only confirmed absence", async () => {
  sideChatTargets.set("main", "side-main")
  useDesktopSessionStore.getState().setComposerDraftText("session:side-main", "pending question")
  const connected = {
    ...sideView("main", 2),
    runs: [{ id: "run", sessionId: "side-main", status: "running" as const,
      metadata: {}, createdAt: 1, updatedAt: 1 }],
    messages: [{ id: "response", sessionId: "side-main", role: "assistant" as const, seq: 1,
      metadata: {}, createdAt: 1, updatedAt: 1 }],
    parts: [{ id: "text", sessionId: "side-main", messageId: "response", seq: 1, type: "text" as const,
      status: "completed" as const, text: "last response", metadata: {}, createdAt: 1, updatedAt: 1 }],
  }
  openAux.mockResolvedValueOnce(connected)
  await mount()
  const subscriptionId = openAux.mock.calls[0]![0].subscriptionId
  openAux.mockRejectedValueOnce(new Error("Failed to fetch"))

  await emit({ ...connected, syncStatus: "reconnecting" }, subscriptionId)

  expect(openAux).toHaveBeenCalledTimes(2)
  expect(openAux.mock.calls[1]![0].subscriptionId).not.toBe(subscriptionId)
  expect(closeAux).not.toHaveBeenCalledWith({ subscriptionId })
  expect(sideChatTargets.get("main")).toBe("side-main")
  expect(container.textContent).toContain("last response")
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("pending question")
  expect(fork).not.toHaveBeenCalled()

  openAux.mockRejectedValueOnce(new Error("Session not found: side-main"))
  await emit({ ...connected, syncStatus: "reconnecting" }, subscriptionId)

  expect(sideChatTargets.has("main")).toBe(false)
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("pending question")
  expect(container.textContent).not.toContain("last response")
  expect(fork).not.toHaveBeenCalled()
  expect(sendPrompt).not.toHaveBeenCalled()
})

it("keeps one target check in flight across repeated reconnect updates", async () => {
  sideChatTargets.set("main", "side-main")
  await mount()
  const subscriptionId = openAux.mock.calls[0]![0].subscriptionId
  let rejectCheck!: (error: Error) => void
  openAux.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCheck = reject }))

  await emit({ ...sideView(), syncStatus: "reconnecting" }, subscriptionId)
  await emit({ ...sideView(), syncStatus: "reconnecting" }, subscriptionId)
  expect(openAux).toHaveBeenCalledTimes(2)
  expect(closeAux).not.toHaveBeenCalledWith({ subscriptionId })

  await act(async () => rejectCheck(new Error("Failed to fetch")))
  await emit({ ...sideView(), syncStatus: "reconnecting" }, subscriptionId)
  expect(openAux).toHaveBeenCalledTimes(3)
  expect(sideChatTargets.get("main")).toBe("side-main")
})

it("merges the expired target draft with a new source draft entered while its snapshot is pending", async () => {
  sideChatTargets.set("main", "side-main")
  const attachment = {
    draftId: "old-file", taskId: "old-upload", assetId: "old-asset", displayName: "old.txt",
    declaredMediaType: "text/plain", mediaType: "text/plain", sizeBytes: 2,
    status: "ready" as const, bytesUploaded: 2, progress: 1,
  }
  useDesktopSessionStore.setState({ composerDraftsByScope: {
    "session:side-main": {
      attachmentPreparation: { pending: ["old-read"], error: null },
      document: composerDocument([{ type: "text", text: "old question" }]),
      attachments: [attachment], textSelections: [{ id: "old-quote", text: "old quote" }],
    },
  } })
  let rejectSnapshot!: (error: Error) => void
  openAux.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSnapshot = reject }))
  await mount()
  await act(async () => {
    draft("main", "new question")
    appendSideChatQuote("main", "new quote")
    useDesktopSessionStore.setState((state) => ({ composerDraftsByScope: {
      ...state.composerDraftsByScope,
      "linked-chat:main": { ...state.composerDraftsByScope["linked-chat:main"]!,
        attachmentPreparation: { pending: ["new-read"], error: null },
        attachments: [{ ...attachment, draftId: "new-file", assetId: "new-asset", displayName: "new.txt" }],
      },
    } }))
  })
  await act(async () => rejectSnapshot(new Error("Session not found: side-main")))

  expect(container.querySelector('[contenteditable="true"]')?.textContent).toContain("old question")
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toContain("new question")
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("old question\n\nnew question")
  expect(selections("linked-chat:main")).toEqual(["old quote", "new quote"])
  expect(useDesktopSessionStore.getState().composerDraftsByScope["linked-chat:main"]?.attachments.map((item) => item.assetId))
    .toEqual(["old-asset", "new-asset"])
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:side-main"]).toBeUndefined()
  expect(useDesktopSessionStore.getState().composerDraftsByScope["linked-chat:main"]?.attachmentPreparation?.pending).toEqual(["old-read", "new-read"])
  expect(sideChatTargets.has("main")).toBe(false)
  expect(fork).not.toHaveBeenCalled()
})

it("an old target check cannot close the new check after the panel is hidden and shown", async () => {
  sideChatTargets.set("main", "side-main")
  await mount()
  const subscriptionId = openAux.mock.calls[0]![0].subscriptionId
  let finishOldCheck!: (view: DesktopSessionView) => void
  openAux.mockImplementationOnce(() => new Promise((resolve) => { finishOldCheck = resolve }))
  await emit({ ...sideView(), syncStatus: "reconnecting" }, subscriptionId)
  const oldCheckId = openAux.mock.calls.at(-1)![0].subscriptionId
  await mount("main", false)
  await mount("main", true)
  const reopenedSubscriptionId = openAux.mock.calls.at(-1)![0].subscriptionId
  expect(reopenedSubscriptionId).not.toBe(subscriptionId)
  let finishNewCheck!: (view: DesktopSessionView) => void
  openAux.mockImplementationOnce(() => new Promise((resolve) => { finishNewCheck = resolve }))
  await emit({ ...sideView(), syncStatus: "reconnecting" }, reopenedSubscriptionId)
  const newCheckId = openAux.mock.calls.at(-1)![0].subscriptionId
  closeAux.mockClear()

  await act(async () => finishOldCheck(sideView()))
  const closedByOldCheck = closeAux.mock.calls.map(([input]) => input)
  await act(async () => finishNewCheck(sideView()))

  expect(closedByOldCheck).toContainEqual({ subscriptionId: oldCheckId })
  expect(closedByOldCheck).not.toContainEqual({ subscriptionId: newCheckId })
  expect(sideChatTargets.get("main")).toBe("side-main")
})

it("discarding an A selection on a source switch prevents appending it to B", async () => {
  await act(async () => root.render(<SelectionHarness />))
  await act(async () => selectText())
  await act(async () => root.render(<SelectionHarness sourceId="B" />))
  expect(
    [...document.querySelectorAll("button")].find((item) => item.textContent === "在侧边聊天中提问")
  ).toBeUndefined()
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:B")).toBe("")
})

it("an existing utility tab yields to the selection entry and focuses the shared side composer", async () => {
  const scope = "session:selection-integration"
  writeUtilityPanelRuntimeState(scope, {
    ...defaultUtilityPanelRuntimeState(),
    tabs: [{ id: "agents-tab", tool: "agents", title: "子智能体" }],
    activeTabId: "agents-tab",
  })
  function Workspace() {
    const viewportRef = useRef<HTMLDivElement>(null)
    const [request, setRequest] = useState<{ id: number; tool: "side-chat" } | null>(null)
    return (
      <MainLayoutContext.Provider
        value={{
          conversationWorkspace: null,
          startNewConversation() {},
          openSideChat(source, text) {
            appendSideChatQuote(source, text)
            setRequest({ id: 1, tool: "side-chat" })
          },
        }}
      >
        <div ref={viewportRef}>
          <p data-message>select this</p>
        </div>
        <SideChatSelectionActions sourceId="main" viewportRef={viewportRef} />
        <UtilityPanel
          scopeId={scope}
          open
          maximized={false}
          onToggleMaximized={() => {}}
          onClose={() => {}}
          fileOpenRequest={null}
          reviewOpenRequest={null}
          terminalOpenRequest={null}
          toolOpenRequest={request}
          {...callbacks}
        />
      </MainLayoutContext.Provider>
    )
  }
  await act(async () => root.render(<Workspace />))
  await act(async () => selectText())
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent === "在侧边聊天中提问")!
      .click()
  )
  for (let index = 0; index < 3; index++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  expect(readUtilityPanelRuntimeState(scope)?.activeTabId).toBe("side-chat-tab")
  expect(document.activeElement?.id).toBe("side-chat-composer-main")
  expect(document.activeElement?.getAttribute("contenteditable")).toBe("true")
  expect(fork).not.toHaveBeenCalled()
})

it("picker, drop and paste use ordinary prefork uploads without creating a session", async () => {
  const candidate = {
    draftId: "pick-1",
    sourceToken: "source-1",
    displayName: "picked.txt",
    declaredMediaType: "text/plain",
    sizeBytes: 2,
  }
  const startUpload = vi.fn(async () => undefined)
  const uploadClipboardImage = vi.fn(async () => undefined)
  const stageDroppedFiles = vi.fn(async () => [
    { ...candidate, draftId: "drop-1", displayName: "drop.txt" },
  ])
  Object.assign(window.desktop, {
    attachments: {
      pickFiles: async () => [candidate],
      startUpload,
      uploadClipboardImage,
      stageDroppedFiles,
    },
  })
  useDesktopSessionStore.setState({
    attachmentSupport: {
      daemonSupported: true,
      interactionEnabled: true,
      uploadModes: ["single"],
      limits: null,
    },
  })
  await mount()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="添加上下文"]')!.click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('button,[role="option"]')]
      .find((item) => item.textContent?.includes("文件和文件夹"))!
      .click()
  )
  expect(startUpload).toHaveBeenCalledWith(
    expect.objectContaining({ draftId: "pick-1", sourceToken: "source-1" })
  )
  const drop = new Event("drop", { bubbles: true, cancelable: true })
  Object.defineProperty(drop, "dataTransfer", {
    value: { files: [new File(["ok"], "drop.txt")], types: ["Files"] },
  })
  await act(async () => container.querySelector("form")!.dispatchEvent(drop))
  expect(stageDroppedFiles).toHaveBeenCalledTimes(1)
  const file = new File(["image"], "paste.png", { type: "image/png" })
  Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([1, 2]).buffer })
  const paste = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", {
    value: {
      files: [file],
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      getData: () => "",
    },
  })
  await act(async () =>
    getNearestEditorFromDOMNode(container.querySelector('[role="textbox"]')!)!.dispatchCommand(
      PASTE_COMMAND,
      paste as ClipboardEvent
    )
  )
  expect(uploadClipboardImage).toHaveBeenCalledWith(
    expect.objectContaining({ displayName: "paste.png" })
  )
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["linked-chat:main"]?.attachments
  ).toHaveLength(3)
  expect(fork).not.toHaveBeenCalled()
})

it("an ordinary click clearing selection closes an older menu", async () => {
  await act(async () => root.render(<SelectionHarness />))
  await act(async () => selectText())
  const message = container.querySelector("[data-message]")!
  await act(async () => message.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
  await act(async () => {
    window.getSelection()!.removeAllRanges()
    document.dispatchEvent(new Event("selectionchange"))
  })
  await act(async () => {
    message.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    message.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  expect(
    [...document.querySelectorAll("button")].find((item) => item.textContent === "在侧边聊天中提问")
  ).toBeUndefined()
})

it("reports a target preparation conflict even before it has attachment cards", async () => {
  draft("main", "source draft")
  useDesktopSessionStore.setState((state) => ({ composerDraftsByScope: {
    ...state.composerDraftsByScope,
    "session:side-main": { document: composerDocument([]), attachments: [], attachmentPreparation: { pending: ["reading"], error: null } },
  } }))
  await mount()
  await submit()
  expect(container.textContent).toContain("两份草稿")
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("source draft")
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:side-main"]?.attachmentPreparation?.pending).toEqual(["reading"])
})

it("a rare target draft collision preserves both drafts, reports it and reuses the target after resolution", async () => {
  draft("main", "source draft")
  useDesktopSessionStore
    .getState()
    .setComposerDraftText("session:side-main", "existing target draft")
  await mount()
  await submit()
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe(
    "source draft"
  )
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe(
    "existing target draft"
  )
  expect(container.textContent).toContain("两份草稿")
  expect(sendPrompt).not.toHaveBeenCalled()
  await act(async () => useDesktopSessionStore.getState().resetComposerDraft("session:side-main"))
  await submit()
  expect(fork).toHaveBeenCalledTimes(1)
  expect(sendPrompt).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "side-main",
      items: [
        { type: "context", kind: "conversation", id: "main", displayName: "主聊天" },
        { type: "text", text: "source draft" },
      ],
    })
  )
})

it("side plan changes leave the main chat approval and work mode untouched", async () => {
  sideChatTargets.set("main", "side-main")
  const updatePermissionMode = vi.fn(async (input: { workMode?: string }) => ({
    ...sideView().session,
    metadata: { runtime: { approvalMode: "ask", workMode: input.workMode } },
  }))
  Object.assign(window.desktop.sessions, { updatePermissionMode })
  useDesktopSessionStore.setState({ selectedPermissionMode: "full_access", selectedWorkMode: "execute" })
  await mount()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="添加上下文"]')!.click())
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    .find((button) => button.textContent?.includes("计划模式"))!.click())
  expect(updatePermissionMode).toHaveBeenLastCalledWith({ sessionId: "side-main", workMode: "plan" })
  expect(useDesktopSessionStore.getState()).toMatchObject({ selectedPermissionMode: "full_access", selectedWorkMode: "execute" })
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!.click())
  expect(updatePermissionMode).toHaveBeenLastCalledWith({ sessionId: "side-main", workMode: "execute" })
  expect(useDesktopSessionStore.getState()).toMatchObject({ selectedPermissionMode: "full_access", selectedWorkMode: "execute" })
})

it("side configuration reflects accepted session settings and rolls back a rejected permission change", async () => {
  sideChatTargets.set("main", "side-main")
  const updatePermissionMode = vi.fn().mockRejectedValueOnce(new Error("config offline"))
  Object.assign(window.desktop.sessions, { updatePermissionMode })
  await mount()
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent === "请我批准")!
      .click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((item) => item.textContent?.includes("帮我批准"))!
      .click()
  )
  expect(updatePermissionMode).toHaveBeenCalledWith({
    sessionId: "side-main",
    permissionMode: "auto_review",
  })
  expect(container.textContent).toContain("config offline")
  expect(container.textContent).toContain("请我批准")
  await emit({
    ...sideView("main", 3),
    session: { ...sideView().session, metadata: { runtime: { approvalMode: "ask", workMode: "plan" } } },
  })
  expect(
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "退出计划模式"
    )
  ).toBeDefined()
  expect(useDesktopSessionStore.getState().selectedPermissionMode).toBe("ask")
})

it("a newer auxiliary configuration replaces a successfully changed side permission while keeping immediate RPC feedback", async () => {
  sideChatTargets.set("main", "side-main")
  const updatePermissionMode = vi.fn(async () => ({
    ...sideView().session,
    metadata: { runtime: { approvalMode: "auto_review" } },
  }))
  Object.assign(window.desktop.sessions, { updatePermissionMode })
  await mount()
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent === "请我批准")!
      .click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((item) => item.textContent?.includes("帮我批准"))!
      .click()
  )
  expect(updatePermissionMode).toHaveBeenCalledWith({
    sessionId: "side-main",
    permissionMode: "auto_review",
  })
  // The normal RPC fixture has the same timestamp as the initial auxiliary snapshot.
  expect(
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent === "帮我批准"
    )
  ).toBeDefined()
  await emit({
    ...sideView("main", 3),
    session: {
      ...sideView().session,
      updatedAt: 2,
      metadata: { runtime: { approvalMode: "ask", workMode: "plan" } },
    },
  })
  expect(
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "退出计划模式"
    )
  ).toBeDefined()
  expect(useDesktopSessionStore.getState().selectedPermissionMode).toBe("ask")
})

it("quotes stay in this window's visible side draft if another window changes the saved association", async () => {
  sideChatTargets.set("main", "side-main")
  await mount()
  localStorage.setItem("vykor.desktop.linked-chat-targets", JSON.stringify({ main: "other-fork" }))
  await act(async () => appendSideChatQuote("main", "visible quote"))
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("")
  expect(selections("session:side-main")).toEqual(["visible quote"])
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:other-fork")).toBe("")
})

it("closing and reopening during the first fork reuses it without duplicating the pending question", async () => {
  let finish!: (value: ReturnType<typeof sideView>["session"]) => void
  fork.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  draft("main", "only once")
  await mount()
  await submit()
  await act(async () => root.render(null))
  await mount()
  await submit()
  await act(async () => finish(sideView().session))
  expect(fork).toHaveBeenCalledTimes(1)
  expect(sendPrompt).toHaveBeenCalledTimes(1)
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("main")
})

it("a side event reconciles its pending ordinary send without changing the primary view", async () => {
  let finish!: () => void
  sendPrompt.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
  )
  draft("main", "event confirmed")
  const primary = useDesktopSessionStore.getState().sessionView
  await mount()
  await submit()
  const request = sendPrompt.mock.calls[0]![0] as { id: string }
  await emit({
    ...sideView("main", 2),
    inputs: [
      {
        id: request.id,
        sessionId: "side-main",
        seq: 1,
        delivery: "queue",
        items: [{ type: "text", text: "event confirmed" }],
        content: "event confirmed",
        attachments: [],
        metadata: {},
        createdAt: 1,
      },
    ],
  })
  expect(
    useDesktopSessionStore.getState().sessionRuntimes["side-main"]!.pendingPromptSubmissions[
      request.id
    ]?.phase
  ).toBe("accepted")
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
  await act(async () => finish())
})

it("keeps plugin selection controls hidden without changing stored side-session restrictions", async () => {
  sideChatTargets.set("main", "side-main")
  const primary = useDesktopSessionStore.getState().sessionView
  const metadata = { activePluginId: "dev.quality", runtime: { pluginAutoSelectionEnabled: false } }
  openAux.mockResolvedValueOnce({ ...sideView(), session: { ...sideView().session, metadata } })
  const updatePluginSelection = vi.fn()
  Object.assign(window.desktop.sessions, { updatePluginSelection })
  await mount()
  expect(container.querySelector('[aria-label="插件选择设置"]')).toBeNull()
  expect(container.querySelector('[aria-label="清除手动插件，恢复自动使用"]')).toBeNull()
  expect(container.textContent).not.toContain("自动使用已关闭")
  expect(container.textContent).not.toContain("自动使用可用能力")
  expect(container.textContent).not.toContain("仅使用：dev.quality")
  expect(updatePluginSelection).not.toHaveBeenCalled()
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
})

it("model and effort selections update the explicit side session and leave primary settings alone", async () => {
  sideChatTargets.set("main", "side-main")
  const original = {
    id: "test-model",
    label: "Original",
    provider: "Test",
    providerName: "test",
    reasoningEfforts: ["low", "high"],
  }
  const alternate = { ...original, id: "alternate", label: "Alternate" }
  useDesktopSessionStore.setState({ models: [original, alternate] })
  const updateModel = vi.fn(async () => ({
    ...sideView().session,
    model: "alternate",
    metadata: { runtime: { provider: "test" } },
  }))
  const updateEffort = vi.fn(async () => ({
    ...sideView().session,
    model: "alternate",
    metadata: { runtime: { provider: "test", effort: "high" } },
  }))
  Object.assign(window.desktop.sessions, { updateModel, updateEffort })
  await mount()
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent === "Original")!
      .click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((item) => item.textContent === "Alternate")!
      .click()
  )
  expect(updateModel).toHaveBeenCalledWith({
    sessionId: "side-main",
    model: "alternate",
    provider: "test",
  })
  expect(container.textContent).toContain("Alternate")
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="推理强度"]')!.click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((item) => item.textContent?.startsWith("高high"))!
      .click()
  )
  expect(updateEffort).toHaveBeenCalledWith({ sessionId: "side-main", effort: "high" })
  expect(useDesktopSessionStore.getState().selectedModel).not.toBe("alternate")
  expect(useDesktopSessionStore.getState().selectedEffort).toBeNull()
})

it.each(["self", "wrong-parent"])(
  "an unverified %s association cannot receive a quote in the main or another chat draft",
  async (kind) => {
    const target = kind === "self" ? "main" : "foreign"
    sideChatTargets.set("main", target)
    const state = useDesktopSessionStore.getState()
    state.setComposerDraftText("session:main", "main remains")
    state.setComposerDraftText("session:foreign", "foreign remains")
    openAux.mockResolvedValueOnce({
      ...emptySessionView(target),
      session: {
        ...emptySessionView(target).session,
        parentId: kind === "self" ? "main" : "other",
      },
    })
    appendSideChatQuote("main", "quote before validation")
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("main remains")
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:foreign")).toBe(
      "foreign remains"
    )
    expect(selections("linked-chat:main")).toEqual(["quote before validation"])
    await mount()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    await act(async () => appendSideChatQuote("main", "quote after rejection"))
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:main")).toBe("main remains")
    expect(selectDraftText(useDesktopSessionStore.getState(), "session:foreign")).toBe(
      "foreign remains"
    )
    expect(sendPrompt).not.toHaveBeenCalled()
  }
)

it("quotes wait in the source scope and migrate only after a saved ordinary target is verified", async () => {
  let finish!: (view: DesktopSessionView) => void
  sideChatTargets.set("main", "side-main")
  openAux.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  appendSideChatQuote("main", "waiting quote")
  await mount()
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:side-main")).toBe("")
  expect(container.querySelector('[contenteditable="true"]')?.textContent).toBe("")
  expect(selections("linked-chat:main")).toEqual(["waiting quote"])
  await act(async () => finish(sideView()))
  expect(selectDraftText(useDesktopSessionStore.getState(), "linked-chat:main")).toBe("")
  expect(selections("session:side-main")).toEqual(["waiting quote"])
  await act(async () => appendSideChatQuote("main", "verified quote"))
  expect(selections("session:side-main")).toEqual(["waiting quote", "verified quote"])
  expect(fork).not.toHaveBeenCalled()
})

it("a new side request activates its retained tab after settings unmounts and remounts the controller", async () => {
  const scope = "session:main"
  writeUtilityPanelRuntimeState(scope, {
    ...defaultUtilityPanelRuntimeState(),
    tabs: [{ id: "agents-tab", tool: "agents", title: "子智能体" }],
    activeTabId: "agents-tab",
  })
  let controller!: UtilityPanelController
  const options = {
    activeSessionId: "main",
    selectedProjectId: null,
    sessionIds: ["main"],
    defaultLayout: { conversation: 50, utility: 50 },
    collapsedLayout: { conversation: 100, utility: 0 },
    conversationPanelRef: { current: null },
    utilityPanelRef: { current: null },
    workspaceGroupRef: { current: null },
    groupElementRef: { current: null },
    onCollapseSidebar() {},
  }
  function Workspace() {
    controller = useUtilityPanelController(options)
    return (
      <UtilityPanel
        scopeId={controller.scopeId}
        open={controller.open}
        maximized={controller.maximized}
        onToggleMaximized={controller.toggleMaximized}
        onClose={controller.collapse}
        fileOpenRequest={null}
        reviewOpenRequest={null}
        terminalOpenRequest={null}
        toolOpenRequest={controller.toolOpenRequest}
        {...callbacks}
      />
    )
  }
  const settle = async () => {
    for (let index = 0; index < 3; index++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
  }
  await act(async () => root.render(<Workspace />))
  await act(async () => controller.openTool("side-chat"))
  await settle()
  const firstId = controller.toolOpenRequest!.id
  expect(readUtilityPanelRuntimeState(scope)?.activeTabId).toBe("side-chat-tab")
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[title="子智能体"]')!.click()
  )
  expect(readUtilityPanelRuntimeState(scope)?.activeTabId).toBe("agents-tab")
  await act(async () => root.render(<div>settings</div>))
  await act(async () => root.render(<Workspace />))
  await act(async () => controller.openTool("side-chat"))
  await settle()
  expect(controller.toolOpenRequest!.id).toBeGreaterThan(firstId)
  expect(readUtilityPanelRuntimeState(scope)?.activeTabId).toBe("side-chat-tab")
  expect(document.activeElement?.id).toBe("side-chat-composer-main")
})
