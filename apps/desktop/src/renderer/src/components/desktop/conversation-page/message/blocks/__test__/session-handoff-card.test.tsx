// @vitest-environment jsdom
import { act, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SessionSubscriptionView } from "@rzx/client"
import { SessionHandoffCard } from "../session-handoff-card"

const operations = vi.hoisted(() => ({ write: vi.fn(), getState: vi.fn() }))
vi.mock("@renderer/stores/desktop-session/ordinary-operation", () => ({
  ordinarySessionWrite: operations.write,
}))
vi.mock("@renderer/stores/desktop-session", () => ({
  useDesktopSessionStore: { getState: operations.getState },
}))

type Props = ComponentProps<typeof SessionHandoffCard>
type View = SessionSubscriptionView

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  operations.write.mockReset()
  operations.getState.mockReset()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function fixture() {
  const pending: View[] = []
  let release: (() => void) | undefined
  const observe = vi.fn(async function* (_id: string, signal: AbortSignal) {
    while (!signal.aborted) {
      if (pending.length) yield pending.shift()!
      else {
        const changed = new Promise<void>((resolve) => { release = resolve })
        signal.addEventListener("abort", release!, { once: true })
        await changed
        signal.removeEventListener("abort", release!)
      }
    }
  })
  const controller = new AbortController()
  const access = {
    sessionID: "source",
    libraryID: "library",
    signal: controller.signal,
    connection: { observe },
  } as unknown as Props["access"]
  const onOpenSession = vi.fn()
  const part = {
    id: "part", sessionId: "source", messageId: "message", type: "tool", toolName: "SessionHandoff",
    seq: 1, status: "completed", createdAt: 0, updatedAt: 0,
    metadata: { sessionHandoff: { sessionId: "target", inputId: "first", runId: "run" } },
  } as Props["part"]
  async function emit(status: string, pendingRunId?: string) {
    const permissions = pendingRunId ? [{ runId: pendingRunId, toolName: "Shell", status: "pending", payload: {} }] : []
    await act(async () => {
      pending.push({
        libraryID: "library", status: "connected", session: { id: "target", title: "继续任务" },
        runs: [{ id: "run", status }], permissions,
      } as unknown as View)
      release?.()
    })
  }
  return { part, access, onOpenSession, emit, observe, controller }
}

it("renders live source updates without opening a separate target subscription", async () => {
  const props = fixture()
  const render = (status: string, summary: string) => act(async () => {
    const part = { ...props.part, metadata: { ...props.part.metadata,
      sessionHandoffProgress: { title: "发布审查", runId: "run", status, summary },
    } } as Props["part"]
    root.render(<SessionHandoffCard {...props} part={part} />)
  })
  await render("running", "子代理完成 1/2")
  expect(container.textContent).toContain("子代理完成 1/2")
  await render("approval", "等待写入")
  expect(container.textContent).toContain("等待批准")
  expect(container.textContent).not.toContain("子代理完成")
  await render("completed", "发现两个遗漏")
  expect(container.textContent).toContain("发布审查")
  expect(container.textContent).toContain("发现两个遗漏")
  expect(props.observe).not.toHaveBeenCalled()
  await act(async () => container.querySelector("button")!.click())
  expect(props.onOpenSession).toHaveBeenCalledWith("target")
})

it("shows the persisted first-run state and opens the target only when clicked", async () => {
  const { emit, ...props } = fixture()
  await act(async () => root.render(<SessionHandoffCard {...props} />))
  await emit("pending")
  expect(container.textContent).toContain("已排队")
  expect(container.textContent).not.toContain("处理中")
  await emit("running", "a-later-run")
  expect(container.textContent).toContain("处理中")
  await emit("running", "run")
  expect(container.textContent).toContain("等待批准")
  expect(props.onOpenSession).not.toHaveBeenCalled()
  await act(async () => container.querySelector("button")!.click())
  expect(props.onOpenSession).toHaveBeenCalledWith("target")
  await emit("completed", "run")
  expect(container.textContent).toContain("已完成")
})

it("retries with the original tool part and reads the receipt from the source snapshot", async () => {
  const { emit, ...props } = fixture()
  const part = {
    ...props.part, status: "failed", metadata: {
      sessionHandoff: { sessionId: "target", inputId: "first" }, executionState: "not_started",
    },
  } as Props["part"]
  const retrySessionHandoff = vi.fn().mockResolvedValue({ handoff: { sessionId: "target", inputId: "first", runId: "run" } })
  const refresh = vi.fn().mockResolvedValue(undefined)
  operations.getState.mockReturnValue({ sessionReadAccess: props.access, resyncActiveSessionSnapshot: refresh })
  operations.write.mockImplementation((_id, _operation, { access }, submit) =>
    submit({ retrySessionHandoff }, { sessionID: access.sessionID }, { signal: access.signal }))
  await act(async () => root.render(<SessionHandoffCard {...props} part={part} />))
  expect(container.textContent).toContain("提交失败")
  await act(async () => container.querySelector("button")!.click())
  expect(operations.write).toHaveBeenCalledWith("source", "create", expect.objectContaining({ access: props.access }), expect.any(Function))
  expect(retrySessionHandoff).toHaveBeenCalledWith({ sessionID: "source", partId: "part" }, { signal: props.access.signal })
  expect(props.onOpenSession).not.toHaveBeenCalled()
  expect(refresh).toHaveBeenCalledOnce()
  expect(props.observe).not.toHaveBeenCalled()
  await act(async () => root.render(<SessionHandoffCard {...props} />))
  await emit("pending")
  expect(container.textContent).toContain("已排队")
})
