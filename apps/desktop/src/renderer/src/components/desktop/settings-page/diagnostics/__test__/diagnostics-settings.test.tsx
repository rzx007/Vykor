// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({ useSidebarConnection: () => connection }))

const readiness = vi.fn(async (_options: { signal: AbortSignal }) => ({ phase: "ready", accepting: true }))
const logs = vi.fn(async () => ({ logs: [{ time: 1, level: "warn", module: "daemon", event: "daemon.check", toolName: "secret-tool" }] }))
const platform = {
  protocol: {
    health: async () => ({ ok: true, version: "1" }),
    capabilities: async () => ({ protocol: { version: 8 }, serverVersion: "1" }),
  },
  auth: { providerConnections: async () => ({ storedProviders: ["fixture"], codex: { configured: false } }) },
  mcp: { authStatus: async () => ({ servers: [] }) },
  maintenance: {
    readiness, logs,
    runtimeSnapshot: async () => ({ coordinator: {}, permissions: { byStatus: {} } }),
    storageHealth: async () => ({ writable: true, availableBytes: 1024 }),
    environment: async () => ({ kind: "native", checks: [] }),
    errors: async () => ({ errors: [] }),
    restartPreview: async () => ({ runs: [], tasks: [], terminals: [] }),
    diagnosticDetails: async () => ({ expiresAt: null }),
  },
}
function newConnection() {
  return { signal: new AbortController().signal, baseUrl: "http://127.0.0.1:4500", platform }
}
let connection = newConnection()
import { DiagnosticsSettings } from "../diagnostics-settings"

let container: HTMLDivElement
let root: Root
const diagnosticHost = vi.fn(async () => ({
  desktopVersion: "1", platform: "win32", architecture: "x64", target: null, residencyEnabled: false,
}))
const exportDiagnostics = vi.fn(async (_input: { kind: string; content: string }) => null as string | null)
const oldDiagnose = vi.fn()
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  connection = newConnection()
  readiness.mockReset().mockResolvedValue({ phase: "ready", accepting: true })
  logs.mockReset().mockResolvedValue({ logs: [{ time: 1, level: "warn", module: "daemon", event: "daemon.check", toolName: "secret-tool" }] })
  oldDiagnose.mockClear()
  diagnosticHost.mockClear()
  exportDiagnostics.mockReset().mockResolvedValue(null)
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: { maintenance: { diagnosticHost, exportDiagnostics, diagnose: oldDiagnose } },
  })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
it("cancels only the discarded check during StrictMode remount", async () => {
  await act(async () => root.render(<StrictMode><DiagnosticsSettings /></StrictMode>))
  const [discarded, current] = readiness.mock.calls.map(([{ signal }]) => signal)
  expect(discarded?.aborted).toBe(true)
  expect(current?.aborted).toBe(false)
  expect(container.textContent).toContain("本次服务检查通过")
})
it("shows incomplete checks as unconfirmed rather than healthy", async () => {
  readiness.mockResolvedValueOnce({ phase: "unknown", accepting: false })
  logs.mockRejectedValueOnce(new Error("offline"))
  await act(async () => root.render(<DiagnosticsSettings />))
  expect(container.textContent).toContain("检查未完成，状态尚未确认")
  expect(container.textContent).not.toContain("本次服务检查通过")
  expect(container.textContent).toContain("日志未读取成功")
})
it("reads daemon readiness on the current connection without asking Main to diagnose", async () => {
  await act(async () => root.render(<DiagnosticsSettings />))
  expect(readiness).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) })
  expect(oldDiagnose).not.toHaveBeenCalled()
})
it("cancels the old library check when the connection changes", async () => {
  let finish!: (value: { phase: string; accepting: boolean }) => void
  readiness.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await act(async () => root.render(<DiagnosticsSettings />))
  connection = { ...newConnection(), baseUrl: "http://127.0.0.1:4600" }
  await act(async () => root.render(<DiagnosticsSettings />))
  await act(async () => finish({ phase: "retired", accepting: false }))
  expect(readiness.mock.calls[0]?.[0].signal.aborted).toBe(true)
  expect(container.textContent).toContain("本次服务检查通过")
  expect(container.textContent).not.toContain("retired")
})
it("only hands the current redacted export to Main and does not show cancel while saving", async () => {
  let finish!: (value: null) => void
  exportDiagnostics.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await act(async () => root.render(<DiagnosticsSettings />))
  await act(async () => [...container.querySelectorAll("button")].find((item) => item.textContent === "导出诊断包")!.click())
  expect([...container.querySelectorAll("button")].some((item) => item.textContent === "取消检查")).toBe(false)
  const request = exportDiagnostics.mock.calls[0]![0]
  expect(request.kind).toBe("diagnostics")
  expect(JSON.parse(request.content)).toMatchObject({
    target: connection.baseUrl,
    logs: [{ event: "daemon.check" }],
  })
  expect(request.content).not.toContain("secret-tool")
  await act(async () => finish(null))
})
