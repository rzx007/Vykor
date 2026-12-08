// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Composer } from "../composer"
import { PermissionModeMenu } from "../controls"
import { composerDocument, emptyComposerDocument } from "@renderer/stores/desktop-session/composer-document"
import { NEW_CONVERSATION_SCOPE } from "@renderer/stores/desktop-session/composer-draft-state"

describe("Composer attach button", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  })

  it.each([
    { draft: emptyComposerDocument, attachments: [{ draftId: "file", taskId: "upload", displayName: "说明.txt",
      declaredMediaType: "text/plain", sizeBytes: 123, bytesUploaded: 123, progress: 1,
      status: "ready" as const, assetId: "asset", mediaType: "text/plain" }], reason: "附件需要排队发送" },
    { draft: composerDocument([{ type: "text", text: String.raw`安装 D:\Downloads\example.zip` }]),
      attachments: [], reason: "安装技能需要排队发送" },
  ])("queues a full-access follow-up when $reason", async ({ draft, attachments, reason }) => {
    const onSubmit = vi.fn()
    const props = {
      id: "queue-only-follow-up", draft, running: true, followUpRunId: "run",
      sending: false, canSubmit: true, models: [], selectedModel: null, selectedProvider: null,
      modelLabel: "模型", permissionMode: "full_access" as const, effort: null,
      attachments,
      onDraftChange: vi.fn(), onSubmit, onSelectModel: vi.fn(), onSelectPermissionMode: vi.fn(), onSelectEffort: vi.fn(),
    }
    await act(async () => root.render(createElement(Composer, props)))
    expect(container.querySelector('[aria-label="本条消息的发送方式"]')).toBeNull()
    expect(container.textContent).toContain(reason)
    expect(onSubmit).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("queue")
  })

  it("blocks submit from restored preparation state and keeps text when attachment reading fails", async () => {
    const onSubmit = vi.fn(), onDraftChange = vi.fn()
    const props = {
      id: "attachment-feedback", draft: { version: 1 as const, items: [{ type: "text" as const, text: "保留这段正文" }] },
      sending: false, canSubmit: true, models: [], selectedModel: null, selectedProvider: null,
      modelLabel: "模型", permissionMode: "ask" as const, effort: null,
      onDraftChange, onSubmit, onSelectModel: vi.fn(), onSelectPermissionMode: vi.fn(), onSelectEffort: vi.fn(),
    }
    await act(async () => root.render(createElement(Composer, { ...props, attachmentPreparation: { pending: ["reading"], error: null } })))
    expect(container.textContent).not.toContain("正在准备附件")
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
    expect(onSubmit).not.toHaveBeenCalled()
    await act(async () => root.render(createElement(Composer, { ...props, attachmentPreparation: { pending: [], error: "读取失败，正文草稿已保留" } })))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("正文草稿已保留")
    expect(container.querySelector('[role="textbox"]')?.textContent).toContain("保留这段正文")
    expect(onDraftChange).not.toHaveBeenCalled()
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
    expect(onSubmit).toHaveBeenCalledOnce()
  })
  it("opens the context picker and then reuses the file picker", async () => {
    const onPickFiles = vi.fn()

    await act(async () => {
      root.render(
        createElement(Composer, {
          id: "composer-attach-test",
          draft: emptyComposerDocument,
          sending: false,
          models: [],
          selectedModel: null,
          selectedProvider: null,
          modelLabel: "模型",
          permissionMode: "ask",
          effort: null,
          onDraftChange: vi.fn(),
          onSubmit: vi.fn(),
          onSelectModel: vi.fn(),
          onSelectPermissionMode: vi.fn(),
          onSelectEffort: vi.fn(),
          attachmentInteractionEnabled: true,
          onPickFiles,
        })
      )
    })

    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "添加上下文"
    )
    expect(button).not.toBeNull()
    expect(button?.disabled).toBe(false)

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })

    expect(onPickFiles).not.toHaveBeenCalled()
    expect(container.querySelector('[role="listbox"][aria-label="添加上下文"]')).not.toBeNull()
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(container.querySelector('[role="listbox"][aria-label="添加上下文"]')).toBeNull()
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    const files = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.includes("文件和文件夹")
    )
    await act(async () => files?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(onPickFiles).toHaveBeenCalledOnce()
  })

  it("keeps the context button enabled when attachment interaction is off", async () => {
    await act(async () => {
      root.render(
        createElement(Composer, {
          id: "composer-attach-disabled",
          draft: emptyComposerDocument,
          sending: false,
          models: [],
          selectedModel: null,
          selectedProvider: null,
          modelLabel: "模型",
          permissionMode: "ask",
          effort: null,
          onDraftChange: vi.fn(),
          onSubmit: vi.fn(),
          onSelectModel: vi.fn(),
          onSelectPermissionMode: vi.fn(),
          onSelectEffort: vi.fn(),
          attachmentInteractionEnabled: false,
          onPickFiles: vi.fn(),
        })
      )
    })

    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "添加上下文"
    )
    expect(button?.disabled).toBe(false)
  })

  it("requires confirmation after showing full-access scopes and preserves the mode on cancel", async () => {
    const onSelect = vi.fn()
    await act(async () => root.render(createElement(PermissionModeMenu, { selected: "ask", onSelect })))
    const fullAccess = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((button) => button.textContent?.includes("完全访问权限"))!
    await act(async () => fullAccess.click())
    expect(onSelect).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).toContain("文件和文件夹")
    expect(dialog.textContent).toContain("终端命令")
    expect(dialog.textContent).toContain("互联网和已连接的应用")
    const cancel = dialog.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!
    await act(async () => cancel.click())
    expect(onSelect).not.toHaveBeenCalled()
    await act(async () => fullAccess.click())
    const confirm = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!
    await act(async () => confirm.click())
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("full_access")
  })

  it("enables and removes plan mode independently of full access", async () => {
    const onWorkModeChange = vi.fn()
    const onSelectPermissionMode = vi.fn()
    const props = {
      id: "plan-toggle", composerScope: NEW_CONVERSATION_SCOPE, draft: emptyComposerDocument, sending: false, models: [],
      selectedModel: null, selectedProvider: null, modelLabel: "模型",
      permissionMode: "full_access" as const, effort: null,
      onDraftChange: vi.fn(), onSubmit: vi.fn(), onSelectModel: vi.fn(),
      onSelectPermissionMode, onSelectEffort: vi.fn(), onWorkModeChange,
    }
    await act(async () => root.render(createElement(Composer, props)))
    const useExecute = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("默认工作模式"))
    await act(async () => useExecute!.click())
    expect(onWorkModeChange).toHaveBeenCalledExactlyOnceWith("execute")
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="添加上下文"]')!.click())
    const option = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((button) => button.textContent?.includes("计划模式"))
    await act(async () => option!.click())
    expect(onWorkModeChange).toHaveBeenCalledWith("plan")
    await act(async () => root.render(createElement(Composer, { ...props, workMode: "plan" })))
    const permissionTrigger = container.querySelector<HTMLButtonElement>('[aria-label="授权模式：完全访问权限"]')
    const planExit = container.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!
    expect(permissionTrigger).toBeDefined()
    expect(permissionTrigger!.compareDocumentPosition(planExit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!.click())
    expect(onWorkModeChange).toHaveBeenLastCalledWith("execute")
    expect(onSelectPermissionMode).not.toHaveBeenCalled()
    expect(container.textContent).toContain("完全访问权限")
  })
})
