// @vitest-environment jsdom

import { VykorApiError } from "@rzx/client"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({ useSidebarConnection: () => connection }))
let connection: { signal: AbortSignal; platform: unknown }
import { GlobalInstructionsSettings } from "../personalization-settings"
import { PersonalTextEditor } from "../personal-text-editor"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function configure(system: Record<string, unknown>) {
  connection = { signal: new AbortController().signal, platform: { system } }
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find(element => element.textContent?.trim() === label)!
}

function textarea(name: string) {
  return container.querySelector<HTMLTextAreaElement>(`[aria-label="${name}"]`)!
}

function typeInto(element: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, value)
  element.dispatchEvent(new Event("input", { bubbles: true }))
}

it("previews SOUL and old workbench instructions and saves an unchanged SOUL into AGENTS", async () => {
  const path = "/config/AGENTS.md"
  const saveGlobalInstructions = vi.fn(async () => ({ path, source: "global", content: "旧人格", revision: "r2", legacy: null }))
  configure({
    preferences: async () => ({ systemPrompt: "旧工作台指令" }),
    globalInstructions: async () => ({ path, source: "legacy", content: "旧人格", revision: "r1", legacy: null }),
    saveGlobalInstructions,
  })
  await act(async () => root.render(<GlobalInstructionsSettings />))
  expect(textarea("全局指令内容").value).toBe("旧人格")
  expect(textarea("旧工作台自定义指令").value).toBe("旧工作台指令")
  await act(async () => button("保存到 AGENTS.md").click())
  expect(saveGlobalInstructions).toHaveBeenCalledWith(
    { content: "旧人格", expectedRevision: "r1" }, { signal: expect.any(AbortSignal) },
  )
  expect(container.textContent).toContain("已保存")
})

it("preserves a conflicting memory draft and rereads the version before saving", async () => {
  const path = "/config/USER.md"
  let stored = { path, content: "旧记忆", revision: "r1" }
  const savePersonalMemory = vi.fn(async ({ content, expectedRevision }: { content: string; expectedRevision: string }) => {
    if (expectedRevision !== stored.revision) throw new VykorApiError("Conflict", 409, null)
    return stored = { ...stored, content, revision: "r3" }
  })
  configure({ personalMemory: async () => stored, savePersonalMemory })
  await act(async () => root.render(<PersonalTextEditor kind="memory" />))
  await act(async () => typeInto(textarea("个人记忆内容"), "我的草稿"))
  stored = { ...stored, content: "并发写入的记忆", revision: "r2" }
  await act(async () => button("保存").click())
  expect(textarea("个人记忆内容").value).toBe("我的草稿")
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("请重新读取")
  expect(button("保存").disabled).toBe(true)
  await act(async () => button("重新读取").click())
  expect(textarea("个人记忆内容").value).toBe("我的草稿")
  expect(textarea("当前已保存内容").value).toBe("并发写入的记忆")
  await act(async () => button("清空个人记忆").click())
  await act(async () => button("保存").click())
  expect(savePersonalMemory).toHaveBeenLastCalledWith({ content: "", expectedRevision: "r2" }, { signal: expect.any(AbortSignal) })
})

it("drops the old draft and ignores results after a backend change", async () => {
  const oldSave = vi.fn(async () => ({ path: "/old/USER.md", content: "旧草稿", revision: "r2" }))
  const newSave = vi.fn()
  configure({ personalMemory: async () => ({ path: "/old/USER.md", content: "旧后台", revision: "r1" }), savePersonalMemory: oldSave })
  await act(async () => root.render(<PersonalTextEditor kind="memory" />))
  await act(async () => typeInto(textarea("个人记忆内容"), "旧草稿"))
  const next = { path: "/new/USER.md", content: "新后台", revision: "r1" }
  configure({ personalMemory: async () => next, savePersonalMemory: newSave })
  await act(async () => root.render(<PersonalTextEditor kind="memory" />))
  expect(textarea("个人记忆内容").value).toBe("新后台")
  expect(button("保存").disabled).toBe(true)
  expect(oldSave).not.toHaveBeenCalled()
  expect(newSave).not.toHaveBeenCalled()
})
