// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { VykorApiError } from "@rzx/client"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { createActivityState } from "@renderer/stores/desktop-session/activity-state"
import { ScheduledPage } from "../scheduled-page"

const grant = vi.hoisted(() => ({ connection: undefined as unknown }))
vi.mock("@renderer/stores/desktop-session/sidebar-query", async importOriginal => ({
  ...await importOriginal<typeof import("@renderer/stores/desktop-session/sidebar-query")>(),
  useSidebarConnection: () => grant.connection,
}))
vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({ resolvedReducedMotion: true }),
}))

let container: HTMLDivElement, root: Root, connection: AbortController
let libraryId: string
let sequence = 0

function scheduleFixture() {
  return {
    create: vi.fn().mockRejectedValue(new TypeError("丢失回包")),
    reconcileCreate: vi.fn().mockRejectedValue(new TypeError("暂时断线")),
    list: vi.fn().mockResolvedValue([]),
    getStatus: vi.fn().mockResolvedValue({ active: 0, paused: 0, completed: 0, unread: 0 }),
    listRuns: vi.fn().mockResolvedValue([]),
  }
}

function connect(libraryId: string, schedule: ReturnType<typeof scheduleFixture>) {
  connection?.abort()
  connection = new AbortController()
  grant.connection = { library: async () => libraryId, signal: connection.signal, platform: { schedule } }
}

async function renderPage() {
  await act(async () => root.render(<ScheduledPage onStartConversation={vi.fn()} onOpenConversation={vi.fn()} />))
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
}

async function click(label: string) {
  const button = [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")]
    .find(item => item.textContent?.trim() === label || item.getAttribute("aria-label") === label)
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}

async function submitCreation(name: string) {
  await click("更多创建方式")
  await click("手动创建")
  const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="例如：每日项目进展简报"]')!
  const prompt = document.querySelector<HTMLTextAreaElement>("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, name)
    nameInput.dispatchEvent(new Event("input", { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(prompt, "核对项目进度")
    prompt.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click("创建任务")
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  libraryId = "create-library-" + ++sequence
  useDesktopSessionStore.setState({
    activity: createActivityState(),
    daemonStatus: { phase: "ready", message: "test", updatedAt: 1 },
    defaultModel: "fixture-model",
    projects: [], sessions: [], archivedSessions: [],
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  connection?.abort()
  vi.unstubAllGlobals()
})

it("checks the original creation after a lost reply and does not resend on a library switch or return", async () => {
  const original = scheduleFixture()
  connect(libraryId, original)
  await renderPage()
  await submitCreation("发布提醒")
  const input = expect.objectContaining({ name: "发布提醒", prompt: "核对项目进度" })
  const target = { libraryID: libraryId, requestId: expect.any(String) }
  expect(original.create).toHaveBeenCalledExactlyOnceWith(input, { signal: connection.signal, creation: target })
  expect(container.textContent).toContain("暂未确认新建结果")
  const sentTarget = original.create.mock.calls[0]![1].creation
  await act(async () => root.render(<div>Another route</div>))

  const replacement = scheduleFixture()
  connect(libraryId + "-replacement", replacement)
  await renderPage()
  expect(container.textContent).not.toContain("暂未确认新建结果")
  expect(replacement.reconcileCreate).not.toHaveBeenCalled()
  expect(replacement.create).not.toHaveBeenCalled()

  const reconnected = scheduleFixture()
  reconnected.reconcileCreate.mockResolvedValueOnce({ status: "accepted" })
  connect(libraryId, reconnected)
  await renderPage()
  expect(reconnected.reconcileCreate).toHaveBeenCalledExactlyOnceWith(sentTarget, { signal: connection.signal })
  expect(reconnected.create).not.toHaveBeenCalled()
  expect(container.textContent).not.toContain("暂未确认新建结果")
  expect(container.textContent).toContain("后台已受理新建，任务已不存在")
})

it("rechecks before explicitly retrying an unreceived creation with the original input and request ID", async () => {
  const schedule = scheduleFixture()
  connect(libraryId, schedule)
  await renderPage()
  await submitCreation("发布提醒")
  const [input, { creation }] = schedule.create.mock.calls[0]!
  schedule.reconcileCreate.mockResolvedValueOnce({ status: "not_received" })
  await click("核对新建请求")
  expect(schedule.create).toHaveBeenCalledTimes(1)
  expect(container.textContent).toContain("后台尚未受理这次新建")

  schedule.reconcileCreate.mockResolvedValueOnce({ status: "not_received" })
  schedule.create.mockResolvedValueOnce({ ...input, id: "created-task" })
  await click("重试原新建请求")
  expect(schedule.reconcileCreate).toHaveBeenLastCalledWith(creation, { signal: connection.signal })
  expect(schedule.create).toHaveBeenCalledTimes(2)
  expect(schedule.create).toHaveBeenLastCalledWith(input, { signal: connection.signal, creation })
  expect(schedule.reconcileCreate.mock.invocationCallOrder.at(-1)!).toBeLessThan(schedule.create.mock.invocationCallOrder.at(-1)!)
  expect(container.textContent).not.toContain("后台尚未受理这次新建")
})

it("waits for an in-flight creation to settle when the original library reconnects", async () => {
  const inFlight = Promise.withResolvers<never>()
  const original = scheduleFixture()
  original.create.mockReturnValueOnce(inFlight.promise)
  connect(libraryId, original)
  await renderPage()
  await submitCreation("跨连接提醒")
  const sentTarget = original.create.mock.calls[0]![1].creation

  const reconnected = scheduleFixture()
  reconnected.reconcileCreate.mockResolvedValueOnce({ status: "accepted" })
  connect(libraryId, reconnected)
  await renderPage()
  expect(reconnected.reconcileCreate).not.toHaveBeenCalled()
  await act(async () => inFlight.reject(new TypeError("丢失回包")))
  expect(reconnected.reconcileCreate).toHaveBeenCalledExactlyOnceWith(sentTarget, { signal: connection.signal })
  expect(reconnected.create).not.toHaveBeenCalled()
  expect(container.textContent).toContain("后台已受理新建，任务已不存在")
})

it("reads the receipt if the original task is created and deleted during a retry", async () => {
  const schedule = scheduleFixture()
  connect(libraryId, schedule)
  await renderPage()
  await submitCreation("已删除的提醒")
  const sentTarget = schedule.create.mock.calls[0]![1].creation
  schedule.reconcileCreate.mockResolvedValueOnce({ status: "not_received" })
  await click("核对新建请求")

  schedule.reconcileCreate.mockResolvedValueOnce({ status: "not_received" }).mockResolvedValueOnce({ status: "accepted" })
  schedule.create.mockRejectedValueOnce(new VykorApiError("Scheduled task created by this request has been deleted", 409, null))
  await click("重试原新建请求")
  expect(schedule.create).toHaveBeenCalledTimes(2)
  expect(schedule.reconcileCreate).toHaveBeenLastCalledWith(sentTarget, { signal: connection.signal })
  expect(container.textContent).toContain("后台已受理新建，任务已不存在")
  expect(container.textContent).not.toContain("重试原新建请求")
})
