// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopAttachmentSessionPart, DesktopSessionPart } from "@shared/session-types"
import { buildAssistantContent } from "../../models/message-render-model"
import { GeneratedImageMessage } from "../image-generation-message"
import { ImageGalleryProvider } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import type { ConversationImageAccess } from "@renderer/components/desktop/image-viewer/image-source"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

let imageAccess: ConversationImageAccess

const animation = vi.hoisted(() => ({
  reducedMotion: false,
  render: vi.fn(),
  cycle: undefined as undefined | ((state: { phase: string; src: string }) => void),
}))
vi.mock("motion/react", async (load) => ({
  ...await load<typeof import("motion/react")>(),
  useReducedMotion: () => animation.reducedMotion,
}))
vi.mock("img-fx", () => ({
  ImageGeneration: ({ images, onCycle }: { images: string[]; onCycle: typeof animation.cycle }) => {
    animation.render(images)
    animation.cycle = onCycle
    return createElement("div", { "data-effect-canvas": "" })
  },
}))

describe("GeneratedImageMessage", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers()
    vi.setSystemTime(0)
    animation.reducedMotion = false
    animation.render.mockClear()
    animation.cycle = undefined
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="), c => c.charCodeAt(0)).buffer
    const signal = new AbortController().signal
    const connection = { signal, attachments: {
      getScoped: vi.fn(async ({ assetID }: { assetID: string }) => ({
        id: assetID, displayName: "image.png", status: "ready", mediaType: "image/png", sizeBytes: bytes.byteLength,
      })),
      downloadScoped: vi.fn(async () => new Response(bytes)),
    } } as unknown as SidebarConnection
    imageAccess = { id: "image-scope", sessionId: "session-1", attachmentRead: { connection, signal },
      isCurrent: () => !signal.aborted, subscribe: () => () => {},
    }
    Object.defineProperty(window, "desktop", { configurable: true, value: { workspace: {
      openAttachment: vi.fn(async () => undefined),
    } } })
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => `blob:${blob.size}`),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT
  })

  it("starts the pixel layer only after the original arrives and only reveals the current URL", async () => {
    vi.stubGlobal("WebGL2RenderingContext", class {})
    vi.stubGlobal("ResizeObserver", class {})
    await act(async () => root.render(toolImage(imageCall({ status: "running" }), { streaming: true })))
    expect(animation.render).not.toHaveBeenCalled()

    await act(async () => root.render(toolImage(imageCall({ status: "completed" }), {
      parts: imageAttachments(1), animate: true,
    })))
    await act(async () => { await vi.dynamicImportSettled() })
    const image = container.querySelector("img")
    const overlay = container.querySelector("[data-effect-canvas]")?.parentElement
    expect(image?.getAttribute("src")).toBe("blob:68")
    expect(image?.classList.contains("object-contain")).toBe(true)
    expect(animation.render).toHaveBeenCalledWith(["blob:68"])
    expect(overlay?.classList).toContain("opacity-0")
    act(() => animation.cycle?.({ phase: "reveal", src: "blob:previous" }))
    expect(overlay?.classList).toContain("opacity-0")
    act(() => animation.cycle?.({ phase: "reveal", src: "blob:68" }))
    expect(overlay?.classList).not.toContain("opacity-0")
    act(() => animation.cycle?.({ phase: "visible", src: "blob:68" }))
    expect(container.querySelector("[data-effect-canvas]")).toBeNull()
    expect(container.querySelector("img")).toBe(image)
  })

  it.each(["history", "no WebGL", "reduced motion", "effect timeout"])(
    "keeps the original visible for %s", async (mode) => {
      if (mode !== "no WebGL") vi.stubGlobal("WebGL2RenderingContext", class {})
      vi.stubGlobal("ResizeObserver", class {})
      animation.reducedMotion = mode === "reduced motion"
      await act(async () => root.render(toolImage(imageCall({ status: "completed" }), {
        parts: imageAttachments(1), animate: mode !== "history",
      })))
      await act(async () => { await vi.dynamicImportSettled() })
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:68")
      if (mode === "effect timeout") {
        expect(animation.render).toHaveBeenCalled()
        act(() => vi.advanceTimersByTime(4_000))
      } else expect(animation.render).not.toHaveBeenCalled()
      expect(container.querySelector("[data-effect-canvas]")).toBeNull()
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:68")
    }
  )

  it("shows a ratio-aware placeholder and honest elapsed-time stages", () => {
    act(() =>
      root.render(
        toolImage(imageCall({ status: "running", ratio: "16:9", createdAt: 0 }), { streaming: true })
      )
    )

    expect(container.textContent).toContain("正在生成图片")
    expect(container.textContent).not.toContain("已等待")
    expect(container.querySelector('[data-image-ratio="16:9"]')).not.toBeNull()
    expect(container.querySelector('[role="progressbar"]')).toBeNull()

    act(() => vi.advanceTimersByTime(20_000))
    expect(container.textContent).toContain("已等待 20 秒")

    act(() => vi.advanceTimersByTime(32_000))
    expect(container.textContent).toContain("已等待 52 秒")
    expect(container.querySelector("[data-image-generation-title]")?.textContent).toBe(
      "仍在生成图片"
    )
    expect(container.querySelector("[data-image-generation-announcement]")?.textContent).toBe(
      "图片生成耗时较长"
    )
    expect(
      container.querySelector("[data-image-generation-elapsed]")?.hasAttribute("aria-hidden")
    ).toBe(false)
  })

  it("uses a compact fixed panel and represents ratio with one small canvas", () => {
    act(() =>
      root.render(
        toolImage(imageCall({ status: "running", ratio: "9:16", createdAt: 0 }), { streaming: true })
      )
    )

    const card = container.querySelector('section[aria-label="图片生成状态"]')
    const placeholder = container.querySelector("[data-image-placeholder]")
    const canvas = container.querySelector('[data-placeholder-canvas][data-image-ratio="9:16"]')
    expect(card?.className).toContain("max-w-72")
    expect(card?.className).not.toContain("max-w-xl")
    expect(placeholder?.className).toContain("h-44")
    expect(placeholder?.className).toContain("w-full")
    expect(placeholder?.className).not.toContain("aspect-[9/16]")
    expect(canvas?.className).toContain("aspect-[9/16]")
    expect(canvas?.className).toContain("animate-pulse")
    expect(container.querySelectorAll("[data-placeholder-canvas]")).toHaveLength(1)
  })

  it("renders a calm inline failure with collapsed expandable details", () => {
    act(() =>
      root.render(
        toolImage(imageCall({ status: "failed", output: "provider unavailable" }))
      )
    )
    expect(container.textContent).toContain("这次没有生成出图片")
    const details = container.querySelector("details")
    expect(details?.textContent).toContain("provider unavailable")
    expect(details?.open).toBe(false)
    const failedState = container.querySelector('section[aria-label="图片生成失败"]')
    const summary = details?.querySelector("summary")
    expect(failedState?.className).not.toContain("border")
    expect(failedState?.className).not.toContain("bg-muted")
    expect(summary?.textContent).toContain("详情")
    expect(summary?.getAttribute("aria-live")).toBe("polite")
    expect(summary?.getAttribute("aria-atomic")).toBe("true")
    expect(summary?.querySelector("svg")?.className.baseVal).toContain("text-amber")
    act(() => summary?.click())
    expect(details?.open).toBe(true)
    expect(details?.querySelector("pre")?.className).toContain("bg-muted")

    act(() =>
      root.render(
        toolImage(imageCall({ status: "interrupted" }))
      )
    )
    expect(container.textContent).toContain("图片生成已取消")
    expect(container.textContent).not.toContain("provider unavailable")

    act(() =>
      root.render(
        toolImage({
          ...imageCall({ status: "failed", output: "request aborted" }),
          metadata: { hostImageGeneration: true, failureKind: "interrupted" },
        })
      )
    )
    expect(container.textContent).toContain("图片生成已取消")
    expect(container.textContent).not.toContain("图片生成失败")
  })

  it("does not expose an empty details control when failure output is missing", () => {
    act(() =>
      root.render(
        toolImage(imageCall({ status: "failed" }))
      )
    )

    expect(container.textContent).toContain("这次没有生成出图片")
    expect(container.textContent).not.toContain("详情")
    expect(container.querySelector("details")).toBeNull()
    expect(container.querySelector("summary")).toBeNull()
    expect(
      container.querySelector("[data-image-generation-status-row]")?.getAttribute("aria-live")
    ).toBe("polite")
    expect(
      container.querySelector("[data-image-generation-status-row]")?.getAttribute("aria-atomic")
    ).toBe("true")
  })

  it("uses the same calm inline shell for cancelled, finalizing, and missing-attachment states", () => {
    const expectInlineStatus = (iconTone: string): void => {
      const status = container.querySelector("[data-image-generation-status]")
      expect(status).not.toBeNull()
      expect(status?.className).not.toContain("border")
      expect(status?.className).not.toContain("bg-")
      expect(status?.className).not.toContain("rounded-xl")
      expect(status?.className).toContain("text-xs")
      const row = status?.querySelector("[data-image-generation-status-row]")
      expect(row?.className).toContain("py-1.5")
      expect(row?.className).toContain("gap-2")
      expect(row?.getAttribute("aria-live")).toBe("polite")
      expect(row?.getAttribute("aria-atomic")).toBe("true")
      expect(status?.querySelector("svg")?.className.baseVal).toContain("size-4")
      expect(status?.querySelector("svg")?.className.baseVal).toContain(iconTone)
    }

    act(() =>
      root.render(
        toolImage(imageCall({ status: "interrupted" }))
      )
    )
    expect(container.textContent).toContain("图片生成已取消")
    expectInlineStatus("text-ui-muted")

    act(() =>
      root.render(
        toolImage(imageCall({ status: "completed" }), { streaming: true })
      )
    )
    expect(container.textContent).toContain("正在整理生成结果")
    expectInlineStatus("text-violet")

    act(() =>
      root.render(
        toolImage(imageCall({ status: "completed" }))
      )
    )
    expect(container.textContent).toContain("图片已生成，但附件暂未显示")
    expectInlineStatus("text-amber")
  })

  it("replaces the transitional status with acquired images and their original attachment actions", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const completed = imageCall({ status: "completed" })
    act(() => root.render(toolImage(completed, { streaming: true })))
    expect(container.textContent).toContain("正在整理生成结果")

    await act(async () => root.render(toolImage(completed, { parts: imageAttachments(1), streaming: true })))
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:68")
    expect(container.textContent).not.toContain("正在整理生成结果")

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="打开 image-1.png"]')!.click()
      container.querySelector<HTMLButtonElement>('button[aria-label="另存为 image-1.png"]')!.click()
    })
    expect(window.desktop.workspace.openAttachment).toHaveBeenCalledExactlyOnceWith({ assetId: "asset-1", sessionId: "session-1" })
    expect(imageAccess.attachmentRead?.connection.attachments.downloadScoped).toHaveBeenLastCalledWith(
      { assetID: "asset-1", sessionID: "session-1" }, expect.anything()
    )
    expect(download).toHaveBeenCalledOnce()
  })

  it.each([
    [1, "single"],
    [2, "pair"],
    [3, "triple"],
    [4, "quad"],
  ] as const)("uses the %i-image responsive layout", async (count, layout) => {
    await act(async () =>
      root.render(
        toolImage(imageCall({ status: "completed", ratio: "4:3" }), { parts: imageAttachments(count) })
      )
    )

    const gallery = container.querySelector("[data-generated-image-gallery]")
    expect(gallery?.getAttribute("data-image-count")).toBe(String(count))
    expect(gallery?.getAttribute("data-layout")).toBe(layout)
    expect(container.querySelectorAll("[data-generated-image]")).toHaveLength(count)
    expect(container.querySelector('button[aria-label="打开 image-1.png"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="另存为 image-1.png"]')).not.toBeNull()
  })

  it("keeps the final single-image size independent from the compact placeholder", async () => {
    await act(async () =>
      root.render(
        toolImage(imageCall({ status: "completed", ratio: "9:16" }), { parts: imageAttachments(1) })
      )
    )

    const gallery = container.querySelector("[data-generated-image-gallery]")
    expect(gallery?.className).toContain("aspect-[9/16]")
    expect(gallery?.className).toContain("max-w-64")
    expect(gallery?.className).not.toContain("max-w-72")
  })

  it("caps the initial gallery at four images and expands and collapses the remainder", async () => {
    await act(async () =>
      root.render(
        toolImage(imageCall({ status: "completed" }), { parts: imageAttachments(6) })
      )
    )

    expect(container.querySelectorAll("[data-generated-image]")).toHaveLength(4)
    const expand = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("+2")
    )
    expect(expand?.getAttribute("aria-label")).toContain("展开全部 6 张图片")

    await act(async () => expand?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(container.querySelectorAll("[data-generated-image]")).toHaveLength(6)
    expect(container.querySelector("[data-generated-image-gallery]")?.className).not.toContain(
      "aspect-square"
    )
    expect(
      [...container.querySelectorAll("[data-generated-image]")].every((item) =>
        item.className.includes("aspect-square")
      )
    ).toBe(true)
    const collapse = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("收起")
    )
    expect(collapse).toBeDefined()

    await act(async () => collapse?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(container.querySelectorAll("[data-generated-image]")).toHaveLength(4)
  })
})

function toolImage(call: DesktopSessionPart, {
  parts = [], streaming, animate,
}: { parts?: DesktopAttachmentSessionPart[]; streaming?: boolean; animate?: boolean } = {}) {
  const unit = buildAssistantContent([call, ...parts])[0]
  if (unit?.type !== "image_generation") throw new Error("Expected a generated image card")
  return createElement(ImageGalleryProvider, {
    access: { attachment: imageAccess, generated: imageAccess, toolRead: imageAccess }, getGallery: () => undefined,
    children: createElement(GeneratedImageMessage, { unit, streaming, animate }),
  })
}

function imageCall(options: {
  status: DesktopSessionPart["status"]
  ratio?: string
  createdAt?: number
  output?: unknown
}): DesktopSessionPart {
  return {
    id: "image-tool-1",
    sessionId: "session-1",
    messageId: "message-1",
    seq: 1,
    type: "tool",
    status: options.status,
    toolUseId: "image-tool-1",
    toolName: "ImageGeneration",
    input: { prompt: "draw a fox", ratio: options.ratio },
    ...(options.output === undefined ? {} : { output: options.output }),
    metadata: { hostImageGeneration: true },
    createdAt: options.createdAt ?? 0,
    updatedAt: options.createdAt ?? 0,
  }
}

function imageAttachments(count: number): DesktopAttachmentSessionPart[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `generated-${index + 1}`,
    sessionId: "session-1",
    messageId: "message-1",
    seq: index + 2,
    type: "attachment",
    status: "completed",
    assetId: `asset-${index + 1}`,
    intent: "tool_resource",
    displayName: `image-${index + 1}.png`,
    mediaType: "image/png",
    sizeBytes: 128,
    metadata: { source: "image_generation", toolUseId: "image-tool-1", hostImageGeneration: true },
    createdAt: 1,
    updatedAt: 1,
  }))
}
