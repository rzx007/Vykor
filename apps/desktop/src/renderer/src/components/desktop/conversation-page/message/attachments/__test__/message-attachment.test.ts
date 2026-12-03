// @vitest-environment jsdom

import { act, createElement, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopAttachmentSessionPart, DesktopSessionMessage } from "@shared/session-types"
import { MainLayoutContext } from "@renderer/components/desktop/layout/main-layout/main-layout-context"
import { attachmentRoutingMessage } from "../attachment-routing-message"
import { MessageBlock } from "../../blocks/message-block"
import { MessageAttachment } from "../message-attachment"
import { ImageGalleryProvider, useConversationImageScope } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import type { ConversationImageAccess } from "@renderer/components/desktop/image-viewer/image-source"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"

describe("MessageAttachment", () => {
  let container: HTMLDivElement
  let root: Root
  let readPreview: ReturnType<typeof vi.fn>
  let open: ReturnType<typeof vi.fn>
  let createObjectURL: ReturnType<typeof vi.fn>
  let revokeObjectURL: ReturnType<typeof vi.fn>
  let read: SessionReadAccess
  let access: ConversationImageAccess
  function scoped(children: ReactNode) { return createElement(ImageGalleryProvider, { access: { attachment: access, generated: access, toolRead: access }, getGallery: () => undefined, children }) }

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    readPreview = vi.fn(async ({ assetId }: { assetId: string }) => ({
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mediaType: "image/png",
      assetId,
    }))
    const controller = new AbortController()
    const results = new Map<string, { bytes: ArrayBuffer; mediaType: string }>()
    readPreview.mockImplementation(async () => ({ bytes: Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="), c => c.charCodeAt(0)).buffer, mediaType: "image/png" }))
    const connection = { signal: controller.signal, attachments: {
      getScoped: async ({ assetID }: { assetID: string }) => {
        const result = await readPreview({ assetId: assetID })
        results.set(assetID, result)
        return { id: assetID, status: "ready", displayName: "image.png", mediaType: result.mediaType, sizeBytes: result.bytes.byteLength }
      },
      downloadScoped: async ({ assetID }: { assetID: string }) => new Response(results.get(assetID)!.bytes),
    } } as unknown as SessionReadAccess["connection"]
    read = { sessionID: "session-1", signal: controller.signal, connection }
    access = { id: "test-scope", sessionId: "session-1", attachmentRead: read, isCurrent: () => !controller.signal.aborted, subscribe: () => () => {} }
    open = vi.fn(async () => undefined)
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { workspace: { openAttachment: open } },
    })
    createObjectURL = vi.fn(
      (blob: Blob) => `blob:${blob.size}:${createObjectURL.mock.calls.length}`
    )
    revokeObjectURL = vi.fn()
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT
  })

  it("keeps a short message editor full-width with visible cancel and send actions", async () => {
    const onEdit = vi.fn()
    const message: DesktopSessionMessage = {
      id: "message-1", sessionId: "session-1", seq: 1, role: "user", inputId: "input-1",
      metadata: {}, createdAt: 1, updatedAt: 1,
    }
    await act(async () => root.render(createElement(MessageBlock, {
      message, parts: [{ id: "text-1", sessionId: "session-1", messageId: "message-1", seq: 0,
        type: "text", text: "好", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 }],
      inputItems: [{ type: "text", text: "好" }], streaming: false,
      userActions: { canEdit: true, onEdit }, onOpenFile: () => {}, canOpenReview: false,
      onOpenReview: () => {}, onOpenTerminal: () => {},
    })))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="重新编辑"]')!.click())
    const form = container.querySelector("form")!
    expect(form.className).toContain("w-full")
    expect(form.className).not.toContain("max-w-[78%]")
    expect(form.className).not.toContain("items-end")
    expect(container.querySelector('[role="textbox"]')?.textContent).toBe("好")
    expect(container.querySelector('[aria-label="取消编辑"]')?.textContent).toBe("取消")
    expect(container.querySelector('button[type="submit"]')?.textContent).toBe("发送")
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
    expect(onEdit).toHaveBeenCalledWith({ version: 1, items: [{ type: "text", text: "好" }] })
  })

  it("loads safe bitmap previews and revokes each Blob URL on asset changes and unmount", async () => {
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: imagePart("a") }))))

    expect(readPreview).toHaveBeenCalledWith({ assetId: "asset-a" })
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:68:1")
    const imageAttachment = container.querySelector('[data-display="image-preview"]')
    expect(imageAttachment?.className).toContain("size-24")
    expect(imageAttachment?.className).toContain("border-border/50")
    expect(imageAttachment?.textContent).not.toContain("a.png")
    const actions = imageAttachment?.querySelector('[data-slot="attachment-actions"]')
    expect(actions?.className).toContain("opacity-0")
    expect(actions?.className).toContain("pointer-events-none")
    expect(actions?.className).toContain("group-hover/attachment:opacity-100")
    expect(actions?.className).toContain("group-hover/attachment:pointer-events-auto")
    expect(actions?.className).toContain("group-focus-within/attachment:opacity-100")

    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: imagePart("b") }))))
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:68:1")
    expect(readPreview).toHaveBeenCalledWith({ assetId: "asset-b" })

    await act(async () => root.unmount())
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:68:2")
    root = createRoot(container)
  })

  it("fills a generated gallery cell without changing the default thumbnail size", async () => {
    await act(async () => root.render(scoped(createElement(MessageAttachment, {
      part: imagePart("gallery"),
      fill: true,
    }))))

    const imageAttachment = container.querySelector('[data-display="image-preview"]')
    expect(imageAttachment?.className).toContain("size-full")
    expect(imageAttachment?.className).not.toContain("size-24")
  })

  it("aligns message image thumbnails and document cards in a mixed batch", async () => {
    const message: DesktopSessionMessage = {
      id: "message-mixed",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      inputId: "input-mixed",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    await act(async () =>
      root.render(
        scoped(createElement(MessageBlock, {
          message,
          parts: [imagePart("mixed"), imagePart("notes", "text/plain", "notes.txt")],
          streaming: false,
          onOpenFile: () => undefined,
          canOpenReview: false,
          onOpenReview: () => undefined,
          onOpenTerminal: () => undefined,
        }))
      )
    )

    expect(container.querySelector('[data-display="image-preview"]')?.className).toContain("h-20")
    expect(container.querySelector('[data-display="file-card"]')?.className).toContain("h-20")
  })

  it("never previews active content and renders the file name as text", async () => {
    const svg = imagePart("svg", "image/svg+xml", "<img onerror=alert(1)>.svg")
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: svg }))))

    expect(readPreview).not.toHaveBeenCalled()
    expect(container.textContent).toContain("<img onerror=alert(1)>.svg")
    expect(container.querySelector("img")).toBeNull()
  })

  it("rejects active content returned by the preview API even when the stored type looks safe", async () => {
    readPreview.mockResolvedValueOnce({
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mediaType: "image/svg+xml",
      assetId: "asset-a",
    })
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: imagePart("a") }))))

    expect(readPreview).toHaveBeenCalledWith({ assetId: "asset-a" })
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(container.querySelector("img")).toBeNull()
  })

  it("falls back to an icon when preview loading fails and exposes safe open/save actions", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    readPreview.mockRejectedValueOnce(new Error("preview failed"))
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: imagePart("a") }))))

    expect(container.querySelector("img")).toBeNull()
    const buttons = [...container.querySelectorAll("button")]
    await act(async () =>
      buttons.find((button) => button.getAttribute("aria-label") === "打开 a.png")?.click()
    )
    await act(async () =>
      buttons.find((button) => button.getAttribute("aria-label") === "另存为 a.png")?.click()
    )
    expect(open).toHaveBeenCalledWith({ assetId: "asset-a", sessionId: "session-1" })
    expect(readPreview).toHaveBeenCalledTimes(2)
    expect(download).toHaveBeenCalledOnce()
    expect(download.mock.contexts[0]).toMatchObject({ download: "image.png", href: "blob:68:1" })
  })

  it("does not dispatch a download after the attachment's original scope expires", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const pending = Promise.withResolvers<Response>()
    const downloadScoped = vi.spyOn(read.connection.attachments, "downloadScoped").mockReturnValueOnce(pending.promise)
    const part = imagePart("report", "application/pdf", "report.pdf")
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part }))))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="另存为 report.pdf"]')!.click())
    expect(downloadScoped).toHaveBeenCalledWith({ assetID: part.assetId, sessionID: part.sessionId }, expect.anything())

    access.isCurrent = () => false
    await act(async () => pending.resolve(new Response(new Uint8Array(68).buffer)))

    expect(download).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it("passes the original session to native open without a renderer preview scope", async () => {
    const part = imagePart("report", "application/pdf", "report.pdf")
    await act(async () => root.render(createElement(MessageAttachment, { part })))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="打开 report.pdf"]')!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith({ assetId: part.assetId, sessionId: part.sessionId })
  })

  it("downloads a ready empty attachment through the original scope", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    readPreview.mockResolvedValueOnce({ bytes: new ArrayBuffer(0), mediaType: "text/plain" })
    const part = imagePart("empty", "text/plain", "empty.txt")
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part }))))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="另存为 empty.txt"]')!.click())
    expect(readPreview).toHaveBeenCalledExactlyOnceWith({ assetId: part.assetId })
    expect(download).toHaveBeenCalledOnce()
    expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({ size: 0 })
  })

  it("falls back to an icon when the browser cannot decode the preview", async () => {
    await act(async () => root.render(scoped(createElement(MessageAttachment, { part: imagePart("a") }))))

    const image = container.querySelector("img")
    expect(image).not.toBeNull()
    await act(async () => image?.dispatchEvent(new Event("error")))

    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("svg")).not.toBeNull()
  })

  it("keeps document attachment actions available inside a scoped conversation", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const part = imagePart("notes", "application/pdf", "notes.pdf")
    const before = useDesktopSessionStore.getState()
    useDesktopSessionStore.setState({
      activeSessionId: part.sessionId,
      daemonStatus: { phase: "ready", message: "connected", updatedAt: 1 },
    })
    function TranscriptAttachment() {
      const access = useConversationImageScope(part.sessionId, [part], undefined, read)
      return createElement(ImageGalleryProvider, {
        access,
        getGallery: () => undefined,
        children: createElement(MessageAttachment, { part }),
      })
    }
    try {
      await act(async () => root.render(createElement(TranscriptAttachment)))
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="打开 notes.pdf"]')!.click()
        container.querySelector<HTMLButtonElement>('[aria-label="另存为 notes.pdf"]')!.click()
      })
      expect(open).toHaveBeenCalledExactlyOnceWith({ assetId: part.assetId, sessionId: part.sessionId })
      expect(readPreview).toHaveBeenCalledExactlyOnceWith({ assetId: part.assetId })
      expect(download).toHaveBeenCalledOnce()
    } finally {
      await act(async () => useDesktopSessionStore.setState(before))
    }
  })

  it("opens a historical side-chat PDF with the transcript attachment source", async () => {
    const part = imagePart("report", "application/pdf", "report.pdf")
    const openFile = vi.fn()
    const access = { id: "scope", sessionId: part.sessionId, sideChatParentId: "main",
      isCurrent: () => true, subscribe: () => () => {} }
    await act(async () => root.render(createElement(MainLayoutContext.Provider, {
      value: { openFile, conversationWorkspace: null, openSideChat: vi.fn(), startNewConversation: vi.fn() },
      children: createElement(ImageGalleryProvider, { access: { attachment: access, generated: access, toolRead: access },
        getGallery: () => undefined, children: createElement(MessageAttachment, { part, readOnly: true }) }),
    })))
    await act(async () => container.querySelector<HTMLButtonElement>('[data-slot="attachment-title"] button')!.click())
    expect(openFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: "attachment", sessionId: part.sessionId, assetId: part.assetId, access,
    }))
  })

  it("keeps original cards read-only while editing a pure-attachment message", async () => {
    const onEdit = vi.fn()
    const message: DesktopSessionMessage = {
      id: "message-1",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      inputId: "input-1",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    await act(async () =>
      root.render(
        createElement(MessageBlock, {
          message,
          parts: [imagePart("svg", "image/svg+xml", "diagram.svg")],
          streaming: false,
          userActions: { canEdit: true, onEdit },
          onOpenFile: () => undefined,
          canOpenReview: false,
          onOpenReview: () => undefined,
          onOpenTerminal: () => undefined,
        })
      )
    )

    expect(container.querySelector<HTMLElement>('[aria-label="消息附件"]')?.style.justifyContent).toBe("safe flex-end")
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="重新编辑"]')?.click()
    )
    expect(container.querySelector<HTMLElement>('[aria-label="原消息附件"]')?.style.justifyContent).toBe("safe flex-end")
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')
    expect(editor).not.toBeNull()
    expect(editor?.textContent?.trim() ?? "").toBe("")
    expect(container.textContent).toContain("diagram.svg")
    expect(container.querySelector('[aria-label^="移除附件"]')).toBeNull()
    expect(container.querySelector('[aria-label="添加附件"]')).toBeNull()

    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("发送"))
        ?.click()
    )
    expect(onEdit).toHaveBeenCalledWith({ version: 1, items: [] })
  })
})

describe("attachmentRoutingMessage", () => {
  it("turns stable routing codes into actionable Chinese messages", () => {
    expect(attachmentRoutingMessage("attachment_model_capability_unknown")).toBe(
      "当前模型没有声明图片能力，请切换支持图片的模型后重试。"
    )
    expect(attachmentRoutingMessage("attachment_intent_unavailable")).toBe(
      "当前阶段还不能执行 OCR 或文档处理，请移除附件处理方式后重试。"
    )
  })

  it("does not expose unknown backend text directly", () => {
    expect(attachmentRoutingMessage("unexpected_internal_error")).toBe(
      "附件处理失败，请检查附件和模型设置后重试。"
    )
  })
})

function imagePart(
  suffix: string,
  mediaType = "image/png",
  displayName = `${suffix}.png`
): DesktopAttachmentSessionPart {
  return {
    id: `part-${suffix}`,
    sessionId: "session-1",
    messageId: "message-1",
    seq: 0,
    type: "attachment",
    status: "completed",
    assetId: `asset-${suffix}`,
    intent: "auto",
    displayName,
    mediaType,
    sizeBytes: 3,
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  }
}
