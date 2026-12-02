// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SESSION_WRITE_OPERATIONS, type TemporarySessionStatus } from "@vykor/protocol"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { emptySessionView, resetDesktopSessionStore } from "@renderer/stores/desktop-session/store-test-fixtures"
import { selectDraftText } from "@renderer/stores/desktop-session/composer-draft-state"
import { composerDocument } from "@renderer/stores/desktop-session/composer-document"
import {
  appendSideChatQuote, canUseSideChatImageScope, destroySideChat, sideChatTargets, SideChatPanel,
} from "../side-chat-panel"

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}))

let root: Root
let container: HTMLDivElement
let activeSource: AbortController
let connection: SidebarConnection

const snapshots = new Map<string, ReturnType<typeof emptySessionView>>()
const parentByChild = new Map<string, string>()
const take = <T,>(signal: AbortSignal) => {
  const next = Promise.withResolvers<T>()
  signal.addEventListener("abort", () => next.reject(signal.reason), { once: true })
  return next
}
const subscribe = vi.fn(async function* (id: string, signal: AbortSignal) {
  const snapshot = snapshots.get(id)
  if (!snapshot) throw new Error("会话未找到")
  yield { ...snapshot, libraryID: "library", status: snapshot.syncStatus }
  if (!signal.aborted)
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
})
const createBranch = vi.fn<SidebarConnection["forkSideChat"]>()
const status = vi.fn<SidebarConnection["temporaryStatus"]>()
const destroy = vi.fn<SidebarConnection["destroyTemporary"]>()
const prompt = vi.fn<SidebarConnection["prompt"]>()
const configure = vi.fn<SidebarConnection["configure"]>()
const callbacks = {
  onOpenFile() {}, canOpenReview: false, onOpenReview() {}, onOpenTerminal() {},
}

function attachParent(parentId: string) {
  activeSource.abort()
  activeSource = new AbortController()
  const parent = emptySessionView(parentId)
  useDesktopSessionStore.setState({
    activeSessionId: parentId,
    sessionView: { ...parent, libraryID: "library" },
    sessionReadAccess: { sessionID: parentId, connection, signal: activeSource.signal },
    sessions: [parent.session],
    loadStatus: "ready",
  })
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal("matchMedia", () => ({
    matches: false, addEventListener() {}, removeEventListener() {},
  }))
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
  HTMLElement.prototype.scrollTo = () => {}
  HTMLElement.prototype.getAnimations = () => []
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext
  sideChatTargets.clear()
  snapshots.clear()
  parentByChild.clear()
  resetDesktopSessionStore()
  window.desktop.sessions = { readAccess: vi.fn() } as never
  window.desktop.settings = { snapshot: async () => ({ showReasoning: false }), onUpdated: () => () => {} } as never
  window.desktop.clipboard = { writeText: async () => {} } as never
  const lifetime = new AbortController()
  activeSource = new AbortController()
  subscribe.mockClear()
  createBranch.mockReset().mockImplementation(async ({ sessionID, parentSessionID }) => {
    const snapshot = emptySessionView(sessionID, 1)
    snapshot.session = { ...snapshot.session, parentId: parentSessionID, storage: "memory" }
    snapshots.set(sessionID, snapshot)
    parentByChild.set(sessionID, parentSessionID)
    return { status: "created", session: snapshot.session }
  })
  status.mockReset().mockImplementation(async ({ sessionID, parentSessionID }): Promise<TemporarySessionStatus> => {
    const snapshot = snapshots.get(sessionID)
    if (parentByChild.get(sessionID) !== parentSessionID) return { status: "unknown" }
    return snapshot ? { status: "created", session: snapshot.session } : { status: "destroyed" }
  })
  destroy.mockReset().mockImplementation(async ({ sessionID }) => {
    snapshots.delete(sessionID)
    return { status: "destroyed" }
  })
  prompt.mockReset().mockImplementation(async input => ({
    status: "admitted", sessionID: input.sessionID, inputID: input.inputID!,
  }))
  configure.mockReset().mockImplementation(async ({ sessionID }) => snapshots.get(sessionID)!.session)
  const fixture = {
    prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-temporary-recovery" }),
    signal: lifetime.signal, observe: subscribe,
    writeAccess: async () => ({ libraryID: "library", clientID: "11111111-1111-4111-8111-111111111111", operations: [...SESSION_WRITE_OPERATIONS] }),
    forkSideChat: createBranch, temporaryStatus: status, destroyTemporary: destroy, prompt,
    composerCatalog: async () => ({ commands: [], plugins: [] }),
    reconcilePrompt: async () => ({ status: "not_admitted" }),
    configure,
  } satisfies Pick<SidebarConnection, "prepare" | "signal" | "observe" | "writeAccess" | "forkSideChat" | "temporaryStatus" | "destroyTemporary" | "prompt" | "composerCatalog" | "reconcilePrompt" | "configure">
  connection = fixture as Partial<SidebarConnection> as SidebarConnection
  vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue(connection)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount(); activeSource.abort() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(parentId: string, active = true) {
  await act(async () => root.render(<SideChatPanel key={parentId} sourceId={parentId} active={active} {...callbacks} />))
}
async function send() {
  const composer = container.querySelector("form")
  expect(composer).not.toBeNull()
  await act(async () => {
    composer!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  })
}
function draft(parentId: string, text: string) {
  useDesktopSessionStore.getState().setComposerDraftText(`linked-chat:${parentId}`, text)
}

it("uses a separate draft and carries the original source and selected text in one ordinary submission", async () => {
  const source = "first"
  attachParent(source)
  const primary = useDesktopSessionStore.getState().sessionView
  useDesktopSessionStore.getState().setComposerDraftDocument(`linked-chat:${source}`, composerDocument([
    { type: "text", text: "问题" },
    { type: "skill", name: "inspect", path: "/skill", displayName: "inspect" },
  ]))
  appendSideChatQuote(source, "所选文本")
  await mount(source)
  expect(createBranch).not.toHaveBeenCalled()
  await send()
  expect(createBranch).toHaveBeenCalledOnce()
  expect(createBranch.mock.calls[0]?.[0]).toHaveProperty("recovery", "test-temporary-recovery")
  expect(createBranch.mock.calls[0]?.[0]).not.toHaveProperty("libraryID")
  expect(createBranch.mock.calls[0]?.[0]).not.toHaveProperty("clientID")
  const target = sideChatTargets.get(source)!
  expect(target).toMatch(/^temporary-/)
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
    sessionID: target, recovery: "test-temporary-recovery",
    items: [
      { type: "context", kind: "conversation", id: source, displayName: "主聊天" },
      expect.objectContaining({ type: "text", text: expect.stringContaining("所选文本") }),
      { type: "text", text: "问题" },
      { type: "skill", name: "inspect", path: "/skill", displayName: "inspect" },
    ],
  }), { signal: expect.any(AbortSignal) })
  expect(useDesktopSessionStore.getState().sessionView).toBe(primary)
  expect(localStorage.getItem("vykor.desktop.linked-chat-targets")).toBeNull()
})

it("looks up the same side branch after a successful creation reply is lost", async () => {
  const source = "lost-create"
  attachParent(source)
  const create = createBranch.getMockImplementation()!
  createBranch.mockImplementationOnce(async (...args) => {
    await create(...args)
    throw new TypeError("连接已中断")
  })
  draft(source, "原草稿")
  await mount(source)
  await send()
  expect(prompt).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), `linked-chat:${source}`)).toBe("原草稿")
  await send()
  expect(createBranch).toHaveBeenCalledOnce()
  const [input] = createBranch.mock.calls[0]!
  expect(status).toHaveBeenCalledWith(input, { signal: expect.any(AbortSignal) })
  expect(prompt.mock.calls[0]![0]).toMatchObject({ sessionID: input.sessionID })
})

it("configures the first side-chat send with the model provider ID", async () => {
  const source = "with-provider"
  attachParent(source)
  useDesktopSessionStore.setState({ models: [{
    id: "selected-model", label: "Selected model", provider: "Provider Label", providerName: "provider-id",
  }] })
  draft(source, "使用选择的模型")
  await mount(source)
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label^="模型："]')!.click())
  const model = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find(button => button.textContent?.includes("Selected model"))
  expect(model).toBeDefined()
  await act(async () => model!.click())
  await send()
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({ model: "selected-model", provider: "provider-id" }), {
    signal: expect.any(AbortSignal),
  })
  expect(prompt).toHaveBeenCalledOnce()
})

it("checks a lost destruction reply before clearing the same target and does not dispatch again", async () => {
  const source = "lost-destroy"
  attachParent(source)
  draft(source, "待清理")
  await mount(source)
  await send()
  const target = sideChatTargets.get(source)!
  const remove = destroy.getMockImplementation()!
  destroy.mockImplementationOnce(async (...args) => { await remove(...args); throw new TypeError("连接已中断") })
  await act(async () => { await expect(destroySideChat(source)).rejects.toThrow("连接已中断") })
  expect(sideChatTargets.get(source)).toBe(target)
  await act(async () => { await destroySideChat(source) })
  expect(destroy).toHaveBeenCalledOnce()
  expect(sideChatTargets.has(source)).toBe(false)
  expect(useDesktopSessionStore.getState().sessionRuntimes[target]).toBeUndefined()
})

it("suppresses a first send when the original source is replaced during a pending fork", async () => {
  const source = "switch-before-result"
  attachParent(source)
  const arrived = Promise.withResolvers<void>()
  createBranch.mockImplementationOnce(async (_input, options) => {
    arrived.resolve()
    return take<Awaited<ReturnType<SidebarConnection["forkSideChat"]>>>(options!.signal!).promise
  })
  draft(source, "保留原请求")
  await mount(source)
  await send()
  await arrived.promise
  await act(async () => attachParent("replacement"))
  await mount("replacement")
  expect(prompt).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), `linked-chat:${source}`)).toBe("保留原请求")
  expect(sideChatTargets.has("replacement")).toBe(false)
})

it("binds image and follow-up scope only after the observed side target matches the parent", async () => {
  const source = "image-scope"
  attachParent(source)
  draft(source, "继续")
  await mount(source)
  await send()
  const id = sideChatTargets.get(source)!
  const sessionScope = `session:${id}`
  await vi.waitFor(() => expect(canUseSideChatImageScope(source, sessionScope)).toBe(true))
  const firstObserved = subscribe.mock.calls.find(([target]) => target === id)![1]
  await act(async () => root.render(null))
  expect(firstObserved.aborted).toBe(true)
  expect(canUseSideChatImageScope(source, sessionScope)).toBe(false)
  expect(destroy).not.toHaveBeenCalled()
})

it("can discard a draft before creating a branch with an unavailable source", async () => {
  const source = "close-prefork"
  attachParent(source)
  draft(source, "清理草稿")
  await mount(source)
  activeSource.abort()
  await act(async () => { await destroySideChat(source) })
  expect(createBranch).not.toHaveBeenCalled()
  expect(destroy).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), `linked-chat:${source}`)).toBe("")
})
