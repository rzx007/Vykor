// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { PluginAIEditor, PluginAISettings } from "@vykor/protocol"
import { setToastDispatcher } from "@renderer/lib/toast"
import { PluginAIEditorPanel, supportsPluginAIManagement } from "../plugin-ai-editor"
import type { DesktopPluginInfo } from "@shared/plugin-types"

const f = vi.hoisted(() => ({ pluginAI: vi.fn(), showToast: vi.fn(() => "toast") }))
let root: Root
let element: HTMLDivElement
const settings: PluginAISettings = {
  modelEnabled: false,
  assistantEnabled: true,
  dailyTokens: 5000,
  projects: [{ projectId: "p1", facts: true, memory: false }],
  skills: ["review"],
  tools: ["CurrentTime"],
  mcp: [{ server: "notes", methods: ["find_note"] }],
}
const editor: PluginAIEditor = {
  revision: "r1", version: "1.0.0", settings,
  capabilities: { model: true, assistant: true, background: true },
  models: ["model-a", "model-b"],
  projects: [{ projectId: "p1", name: "工作项目" }, { projectId: "p2", name: "个人项目" }],
  skills: ["review", "release"], tools: ["CurrentTime"],
  mcp: [{ server: "notes", methods: ["find_note"] }, { server: "calendar", methods: [] }],
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  element = document.body.appendChild(document.createElement("div"))
  root = createRoot(element)
  vi.clearAllMocks()
  setToastDispatcher({ showToast: f.showToast, updateToast: vi.fn(), dismissToast: vi.fn() })
  f.pluginAI.mockResolvedValue(structuredClone(editor))
  vi.stubGlobal("desktop", { desktopExtensions: { pluginAI: f.pluginAI } })
})
afterEach(async () => {
  await act(() => root.unmount())
  element.remove()
  setToastDispatcher(null)
  vi.unstubAllGlobals()
})
function installedPlugin(overrides: Partial<DesktopPluginInfo> = {}): DesktopPluginInfo {
  return {
    identity: { id: "example.ai", name: "example.ai", version: "1.0.0" },
    scope: "user", enabled: true, installation: "installed", activation: "active",
    runtimeStatus: { state: "loaded", message: "可用", action: "none" }, inventory: {},
    permissions: { requested: ["ai:assistant"], approved: ["ai:assistant"], missing: [] }, diagnostics: [],
    ...overrides,
  }
}

async function render(pluginId = "example.ai") {
  await act(async () => root.render(<PluginAIEditorPanel pluginId={pluginId} />))
}

it("offers management only for installed plugins that declared an AI service", () => {
  expect(supportsPluginAIManagement(installedPlugin())).toBe(true)
  expect(supportsPluginAIManagement(installedPlugin({ permissions: { requested: ["ai:model?"], approved: [], missing: ["ai:model?"] } }))).toBe(true)
  expect(supportsPluginAIManagement(installedPlugin({ installation: "missing" }))).toBe(false)
  expect(supportsPluginAIManagement(installedPlugin({ scope: "managed" }))).toBe(false)
  expect(supportsPluginAIManagement(installedPlugin({ permissions: { requested: ["desktop:render"], approved: [], missing: [] } }))).toBe(false)
})

it("loads permissions for a backend-only plugin and saves selected resources with default-following model", async () => {
  f.pluginAI.mockResolvedValue({ ...structuredClone(editor), capabilities: { model: false, assistant: true, background: true } })
  await render()
  expect(f.pluginAI).toHaveBeenCalledExactlyOnceWith({ pluginId: "example.ai" })
  expect(element.textContent).toContain("允许助手调用")
  expect(element.textContent).toContain("后台服务")
  expect(element.querySelector<HTMLSelectElement>('select[aria-label="选择模型"]')?.value).toBe("")
  expect(element.textContent).toContain("模型调用可能产生费用")
  expect(element.textContent).toContain("只读标记由服务自行声明")
  expect(element.textContent).toContain("最后一次调用可能超出阈值")

  const profile = element.querySelector<HTMLElement>('[role="checkbox"][aria-label="读取个人资料"]')!
  await act(async () => profile.click())
  const save = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "保存授权")!
  await act(async () => save.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({
    pluginId: "example.ai", revision: "r1", settings: { ...settings, profile: true },
  })
  expect(f.showToast).toHaveBeenCalledWith({ status: "success", title: "AI 授权已保存。" })
})

it("shows a clear unsupported state without calling a missing desktop host", async () => {
  vi.stubGlobal("desktop", {})
  await render()
  expect(element.textContent).toContain("仅可在桌面应用中管理 AI 授权")
  expect(f.pluginAI).not.toHaveBeenCalled()
})

it("ignores a late load after the panel has switched plugins", async () => {
  let finish!: (value: PluginAIEditor) => void
  f.pluginAI.mockImplementation(({ pluginId }: { pluginId: string }) => pluginId === "first"
    ? new Promise(resolve => { finish = resolve })
    : Promise.resolve({ ...structuredClone(editor), settings: { modelEnabled: false, assistantEnabled: false } }))
  await act(async () => root.render(<PluginAIEditorPanel pluginId="first" />))
  await act(async () => root.render(<PluginAIEditorPanel pluginId="second" />))
  const assistant = element.querySelector<HTMLElement>('[role="checkbox"][aria-label="允许助手调用"]')!
  expect(assistant.getAttribute("aria-checked")).toBe("false")
  await act(async () => finish(structuredClone(editor)))
  expect(assistant.getAttribute("aria-checked")).toBe("false")
})

it("keeps unsaved MCP choices when discovering available methods", async () => {
  await render()
  const calendar = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("查询calendar方法"))!
  f.pluginAI.mockResolvedValueOnce({ ...structuredClone(editor), mcp: [{ server: "calendar", methods: ["read_events", "find_event"] }] })
  await act(async () => calendar.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({ pluginId: "example.ai", revision: "r1", discover: "calendar" })
  expect(element.textContent).toContain("find_note")
  expect(element.textContent).toContain("read_events")
})

it("allows saving again after a failed save and revokes all grants through one explicit save", async () => {
  await render()
  f.pluginAI.mockRejectedValueOnce(new Error("暂时无法保存"))
  const revoke = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "撤销全部授权")!
  await act(async () => revoke.click())
  expect(element.querySelector('[role="alert"]')?.textContent).toContain("暂时无法保存")
  const retry = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "保存授权")!
  await act(async () => retry.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({ pluginId: "example.ai", revision: "r1", settings: {
    modelEnabled: false, assistantEnabled: false,
  } })
})

it("clears assistant-only resources when assistant access is turned off", async () => {
  await render()
  const assistant = element.querySelector<HTMLElement>('[role="checkbox"][aria-label="允许助手调用"]')!
  await act(async () => assistant.click())
  const save = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "保存授权")!
  await act(async () => save.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({ pluginId: "example.ai", revision: "r1", settings: {
    modelEnabled: false, assistantEnabled: false,
  } })
})

it("keeps background authorization available to a model-only backend", async () => {
  f.pluginAI.mockResolvedValue({ ...structuredClone(editor), settings: { modelEnabled: true, assistantEnabled: false },
    capabilities: { model: true, assistant: false, background: true }, projects: [], skills: [], tools: [], mcp: [] })
  await render()
  const background = element.querySelector<HTMLElement>('[role="checkbox"][aria-label="允许后台服务"]')!
  expect(background.getAttribute("aria-checked")).toBe("false")
  expect(element.querySelector('[aria-label="读取个人资料"]')).toBeNull()
  await act(async () => background.click())
  const save = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "保存授权")!
  await act(async () => save.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({ pluginId: "example.ai", revision: "r1", settings: {
    modelEnabled: true, assistantEnabled: false, background: true,
  } })
})

it("lets users revoke selected projects and tools that are no longer available", async () => {
  f.pluginAI.mockResolvedValue({ ...structuredClone(editor),
    settings: { modelEnabled: false, assistantEnabled: true, dailyTokens: 5000,
      projects: [{ projectId: "removed-project", facts: true, memory: true }], skills: ["retired-skill"], tools: ["CurrentTime"] },
    projects: [], skills: [], tools: [], mcp: [],
  })
  await render()
  const stale = [
    '读取已不可用项目的项目事实', '读取已不可用项目的项目记忆',
    '允许使用技能 retired-skill（不可用）', '允许只读工具 CurrentTime（不可用）',
  ]
  for (const label of stale) {
    const checkbox = element.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${label}"]`)
    expect(checkbox?.getAttribute("aria-checked")).toBe("true")
    await act(async () => checkbox!.click())
  }
  const save = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "保存授权")!
  await act(async () => save.click())
  expect(f.pluginAI).toHaveBeenLastCalledWith({ pluginId: "example.ai", revision: "r1", settings: {
    modelEnabled: false, assistantEnabled: true, dailyTokens: 5000,
  } })
})

it("reloads authorization when the installed plugin version changes", async () => {
  await act(async () => root.render(<PluginAIEditorPanel pluginId="example.ai" pluginVersion="1.0.0" />))
  f.pluginAI.mockResolvedValueOnce({ ...structuredClone(editor), version: "1.0.0" })
  await act(async () => root.render(<PluginAIEditorPanel pluginId="example.ai" pluginVersion="2.0.0" />))
  expect(element.querySelector('[role="alert"]')?.textContent).toContain("插件版本已变化")
  f.pluginAI.mockResolvedValueOnce({ ...structuredClone(editor), version: "2.0.0" })
  const reload = [...element.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("重试读取"))!
  await act(async () => reload.click())
  expect(element.querySelector('[role="checkbox"][aria-label="允许助手调用"]')).not.toBeNull()
})
