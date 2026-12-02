// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { DesktopTerminalEvent, DesktopTerminalRecord } from "@shared/terminal-types"
import { TerminalActivityCard } from "../terminal-activity-card"

const direct = vi.hoisted(() => ({ access: undefined as unknown }))
vi.mock("@renderer/components/desktop/tools/terminal/terminal-access", () => ({
  useTerminalAccess: () => direct.access,
}))


const terminal: DesktopTerminalRecord = {
  id: "terminal-1",
  name: "site preview",
  command: "pnpm dev",
  cwd: "/repo",
  shell: "/bin/sh",
  scope: { kind: "session", sessionId: "session-1" },
  sessionId: "session-1",
  source: "agent",
  runtime: "local",
  status: "running",
  cols: 80,
  rows: 24,
  createdAt: "2026-10-11T00:00:00Z",
}
let root: Root
let container: HTMLDivElement
let records: DesktopTerminalRecord[]
let listeners: Set<(event: DesktopTerminalEvent) => void>
let kill: ReturnType<typeof vi.fn>
let get: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  records = [terminal]
  listeners = new Set()
  get = vi.fn(async (terminalId: string) => {
    const record = records.find(item => item.id === terminalId)
    if (!record) throw Object.assign(new Error("not found"), { status: 404 })
    return record
  })
  kill = vi.fn(async () => {
    records = [{ ...terminal, status: "killed", exitCode: 0 }]
    for (const listener of listeners)
      listener({ type: "status", terminalId: terminal.id, status: "killed" })
    for (const listener of listeners)
      listener({ type: "exit", terminalId: terminal.id, exitCode: 0 })
  })
  direct.access = {
    signal: new AbortController().signal,
    get,
    close: kill,
    onEvents: ({ event }: { event: (event: DesktopTerminalEvent) => void }) => {
      listeners.add(event)
      return () => listeners.delete(event)
    },
  }
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function render(onOpenTerminal: (terminalId: string) => void = () => {}) {
  await act(async () =>
    root.render(
      <TerminalActivityCard terminal={terminal} active={false} onOpenTerminal={onOpenTerminal} />
    )
  )
}

it("collapses a completed service's details while keeping its logs available", async () => {
  records = [{ ...terminal, status: "completed", exitCode: 0 }]
  const onOpenTerminal = vi.fn()
  await render(onOpenTerminal)
  const details = container.querySelector("details")
  expect(details).not.toBeNull()
  expect(details!.open).toBe(false)
  expect(details!.querySelector("summary")?.textContent).toContain("已结束")
  await act(async () => details!.querySelector("summary")!.click())
  expect(details!.open).toBe(true)
  expect(details!.textContent).toContain("pnpm dev")
  const open = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("打开终端")
  )!
  expect(open.disabled).toBe(false)
  await act(async () => open.click())
  expect(onOpenTerminal).toHaveBeenCalledWith("terminal-1")
})

it("shows current exit state instead of the running snapshot in tool history", async () => {
  records = [{ ...terminal, status: "failed", exitCode: 1 }]
  await render()
  expect(container.textContent).toContain("异常退出")
  expect(container.textContent).toContain("pnpm dev")
  expect(container.textContent).not.toContain("停止服务")
})

it("updates a running service when its process exits and ignores other terminals", async () => {
  await render()
  expect(container.textContent).toContain("运行中")
  await act(async () => {
    for (const listener of listeners) listener({ type: "exit", terminalId: "other", exitCode: 1 })
  })
  expect(container.textContent).toContain("运行中")
  await act(async () => {
    for (const listener of listeners)
      listener({ type: "exit", terminalId: terminal.id, exitCode: 0 })
  })
  expect(container.textContent).toContain("已结束")
  expect(container.textContent).not.toContain("停止服务")
})

it("stops the service and keeps its terminal entry for reading logs", async () => {
  await render()
  const stop = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("停止服务")
  )!
  expect(stop).toBeDefined()
  await act(async () => stop.click())
  expect(kill).toHaveBeenCalledWith(terminal.id)
  expect(container.textContent).toContain("已停止")
  expect(container.textContent).toContain("打开终端")
})

it("marks a terminal lost after daemon restart as unavailable", async () => {
  records = []
  await render()
  expect(container.textContent).toContain("终端已不可用")
  expect(container.textContent).not.toContain("运行中")
  expect(
    Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("打开终端")
    )?.disabled
  ).toBe(true)
})

it("does not overwrite a newer exit event with an older list response", async () => {
  let resolve!: (value: DesktopTerminalRecord) => void
  get.mockImplementationOnce(
    () =>
      new Promise<DesktopTerminalRecord>((done) => {
        resolve = done
      })
  )
  await render()
  await act(async () => {
    for (const listener of listeners)
      listener({ type: "exit", terminalId: terminal.id, exitCode: 1 })
    resolve(terminal)
  })
  expect(container.textContent).toContain("异常退出")
  expect(container.textContent).not.toContain("停止服务")
})

it("shows stop failures while keeping the live service available", async () => {
  kill.mockRejectedValueOnce(new Error("cannot stop process"))
  await render()
  const stop = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("停止服务")
  )!
  await act(async () => stop.click())
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("cannot stop process")
  expect(container.textContent).toContain("运行中")
  expect(stop.disabled).toBe(false)
})
