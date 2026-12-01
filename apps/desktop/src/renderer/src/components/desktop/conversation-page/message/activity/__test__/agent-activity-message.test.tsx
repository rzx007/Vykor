// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION, type AgentSessionStatus } from "@vykor/protocol"
import type { DesktopSessionPart, DesktopSessionTask } from "@shared/session-types"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { SidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { TranscriptAccess } from "../../../transcript/transcript-access"
import { AssistantMessage } from "../../blocks/assistant-message"

let root: Root
let container: HTMLDivElement
const openAgents = vi.fn()
const call: DesktopSessionPart = {
  id: "spawn",
  sessionId: "main",
  messageId: "message",
  seq: 2,
  type: "tool",
  toolName: "Agent",
  toolUseId: "spawn-call",
  input: { description: "检查消息渲染", prompt: "private instructions" },
  status: "completed",
  metadata: {},
  createdAt: 1,
  updatedAt: 1,
  output: {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          kind: "job",
          action: "created",
          jobKind: "agent",
          jobId: "task-1",
          sessionId: "child-1",
          label: "检查消息渲染",
        }),
      },
    ],
  },
}
const task: DesktopSessionTask = {
  id: "task-1",
  sessionId: "main",
  childSessionId: "child-1",
  type: "agent",
  status: "running",
  description: "检查消息渲染",
  cwd: "/repo",
  metadata: {},
  createdAt: 1,
  updatedAt: 1,
}
const callbacks = {
  onOpenFile: vi.fn(),
  canOpenReview: false,
  onOpenReview: vi.fn(),
  onOpenTerminal: vi.fn(),
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  openAgents.mockClear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function render(
  parts: DesktopSessionPart[],
  tasks: DesktopSessionTask[] = [],
  access?: SessionReadAccess
) {
  act(() =>
    root.render(
      <TranscriptAccess.Provider value={access}>
        <AssistantMessage
          {...callbacks}
          parts={parts}
          tasks={tasks}
          streaming={false}
          onOpenAgents={openAgents}
        />
      </TranscriptAccess.Provider>
    )
  )
}

const baseUrl = "http://127.0.0.1:4310"
const token = "vks1_" + "a".repeat(64)
const runningStatus = {
  sessionID: "child-1",
  status: "running",
  needsInput: false,
} satisfies AgentSessionStatus

function scopedAgentStatus(reply: () => Promise<AgentSessionStatus>) {
  const readStatus =
    vi.fn<(url: URL, signal?: AbortSignal | null) => Promise<AgentSessionStatus>>(reply)
  const query = new SidebarQuery(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === "/capabilities") {
      return Response.json({
        serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION },
        features: { auxiliarySessions: 1 },
      })
    }
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`)
    return Response.json(await readStatus(url, init?.signal))
  })
  const connection = query.connect({ baseUrl, token })
  const access: SessionReadAccess = { sessionID: "main", connection, signal: connection.signal }
  return { access, readStatus }
}

it("separates delegation from adjacent standalone tools without changing order", () => {
  render(
    [
      { ...call, id: "read-before", toolName: "Read", output: undefined, seq: 1 },
      call,
      { ...call, id: "read-after", toolName: "Read", output: undefined, seq: 3 },
    ],
    [task]
  )
  const buttons = [...container.querySelectorAll("button")]
  expect(buttons).toHaveLength(3)
  expect(buttons[0].textContent).toContain("读取文件")
  expect(buttons[1]).toBe(container.querySelector("[data-agent-activity]"))
  expect(buttons[1].textContent).toContain("检查消息渲染")
  expect(buttons[2].textContent).toContain("读取文件")
  expect(container.textContent).not.toContain("工具查看 1 次")
  expect(container.textContent).not.toContain("private instructions")
  act(() => buttons[1].click())
  expect(openAgents).toHaveBeenCalledWith("task-1")
})

it("follows the linked task rather than the completed spawn call", () => {
  render([call], [task])
  const row = container.querySelector("[data-agent-activity]")
  expect(row?.textContent).toContain("运行中")
  render([call], [{ ...task, status: "completed" }])
  expect(container.querySelector("[data-agent-activity]")).toBe(row)
  expect(row?.textContent).toContain("已完成")
  render([call], [{ ...task, status: "failed" }])
  expect(row?.textContent).toContain("执行出错")
})

it("shows the live JobRead activity and clears it when the model has finished", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(140_000)
  const reply = vi
    .fn<() => Promise<AgentSessionStatus>>()
    .mockResolvedValueOnce({ ...runningStatus, model: { startedAt: 1_000, lastStreamAt: 130_000 } })
    .mockResolvedValue(runningStatus)
  const { access, readStatus } = scopedAgentStatus(reply)
  const running = { ...task, runId: "run-1" }
  await act(async () => {
    render([call], [running], access)
  })
  expect(readStatus).toHaveBeenCalledOnce()
  const [url] = readStatus.mock.calls[0]!
  expect(url.pathname).toBe("/sessions/child-1/agent-status")
  expect(Object.fromEntries(url.searchParams)).toEqual({
    agentParentId: "main",
    agentTaskId: "task-1",
    runId: "run-1",
  })
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain(
    "等待模型响应 · 连接有活动"
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000)
  })
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain("运行中")
})

it("ignores a late activity response from a previous run", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(140_000)
  let finishOld!: (value: AgentSessionStatus) => void
  const old = new Promise<AgentSessionStatus>((resolve) => {
    finishOld = resolve
  })
  const reply = vi
    .fn<() => Promise<AgentSessionStatus>>()
    .mockReturnValueOnce(old)
    .mockResolvedValue({ ...runningStatus, model: { startedAt: 1_000, lastStreamAt: 130_000 } })
  const { access, readStatus } = scopedAgentStatus(reply)
  await act(async () => {
    render([call], [{ ...task, runId: "run-1" }], access)
  })
  await act(async () => {
    render([call], [{ ...task, runId: "run-2" }], access)
  })
  expect(readStatus.mock.calls.map(([url]) => url.searchParams.get("runId"))).toEqual([
    "run-1",
    "run-2",
  ])
  expect(readStatus.mock.calls[0]?.[1]?.aborted).toBe(true)
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain("连接有活动")
  await act(async () => {
    finishOld({ ...runningStatus, model: { startedAt: 1_000 } })
  })
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain("连接有活动")
})

it("ignores an activity response delayed past its freshness window and retries", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(140_000)
  let finishOld!: (value: AgentSessionStatus) => void
  const old = new Promise<AgentSessionStatus>((resolve) => {
    finishOld = resolve
  })
  const reply = vi
    .fn<() => Promise<AgentSessionStatus>>()
    .mockReturnValueOnce(old)
    .mockResolvedValue({ ...runningStatus, model: { startedAt: 1_000, lastStreamAt: 190_000 } })
  const { access, readStatus } = scopedAgentStatus(reply)
  await act(async () => {
    render([call], [{ ...task, runId: "run-1" }], access)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000)
  })
  expect(readStatus).toHaveBeenCalledOnce()
  await act(async () => {
    finishOld({ ...runningStatus, needsInput: true, model: { startedAt: 1_000 } })
  })
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain("运行中")
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000)
  })
  expect(readStatus).toHaveBeenCalledTimes(2)
  expect(container.querySelector("[data-agent-activity]")?.textContent).toContain("连接有活动")
})

it("does not claim completion when the task has not arrived", () => {
  render([call])
  expect(container.textContent).toContain("已派出")
  expect(container.textContent).not.toContain("已完成")
  expect(container.querySelector<HTMLButtonElement>("[data-agent-activity]")?.disabled).toBe(true)
})

it("keeps failed dispatch visible without pretending an agent is running", () => {
  render([{ ...call, status: "failed", isError: true, output: "dispatch failed" }])
  expect(container.textContent).toContain("启动失败")
  expect(container.textContent).not.toContain("工具查看")
})

it("does not confuse agents with the same description", () => {
  render([call], [{ ...task, id: "another-task", status: "failed" }, task])
  expect(container.querySelector('[role="status"]:not([aria-hidden="true"])')?.textContent).toBe(
    "运行中"
  )
})

it("matches legacy separate results and wrapped input without exposing the prompt", () => {
  render(
    [
      {
        ...call,
        status: "running",
        output: undefined,
        input: { arguments: { prompt: "private instructions", description: "检查消息渲染" } },
      },
      { ...call, id: "result", type: "tool_result", toolName: undefined },
    ],
    [task]
  )
  expect(container.querySelector('[role="status"]:not([aria-hidden="true"])')?.textContent).toBe(
    "运行中"
  )
  expect(container.textContent).toContain("检查消息渲染")
  expect(container.textContent).not.toContain("private instructions")
})

it("shows waiting for input from the scoped child status and clears it when the child resumes", async () => {
  vi.useFakeTimers()
  const reply = vi
    .fn<() => Promise<AgentSessionStatus>>()
    .mockResolvedValueOnce({ ...runningStatus, needsInput: true })
    .mockResolvedValue(runningStatus)
  const { access } = scopedAgentStatus(reply)
  await act(async () => {
    render([call], [task], access)
  })
  const status = () =>
    container.querySelector('[role="status"]:not([aria-hidden="true"])')?.textContent
  expect(status()).toBe("等待处理")
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000)
  })
  expect(status()).toBe("运行中")
})

it("shows budget feedback without a destructive row or a report-sized tooltip and follows the next run", () => {
  const failed: DesktopSessionTask = { ...task, runId: "run-A", status: "failed", error: "private report".repeat(1000), metadata: { childFailure: {
    failureKind: "max_turns", partialResult: { version: 1, childSessionId: "child-1", runId: "run-A", source: "limit_finalization", text: "partial", truncated: false },
  } } }
  render([call], [failed])
  const row = container.querySelector<HTMLButtonElement>("[data-agent-activity]")!
  expect(row.textContent).toContain("未完成 · 已达轮次上限")
  expect(row.title).toContain("已保留部分结果")
  expect(row.title).not.toContain("private report")
  expect(row.querySelector('[role="status"]')?.classList.contains("text-destructive")).toBe(false)
  render([call], [{ ...failed, runId: "run-B", status: "running" }])
  expect(row.textContent).toContain("运行中")
  expect(row.title).not.toContain("上限")
  render([call], [{ ...failed, runId: "run-B", status: "completed" }])
  expect(row.textContent).toContain("已完成")
})
