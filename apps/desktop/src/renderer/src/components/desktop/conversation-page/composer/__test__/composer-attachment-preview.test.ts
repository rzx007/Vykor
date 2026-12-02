// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import { getDraftAttachmentRead } from "@renderer/stores/desktop-session/attachment-upload"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { ComposerAttachments } from "../composer-attachments"
import { ImageViewerProvider } from "@renderer/components/desktop/image-viewer/image-viewer-provider"

vi.mock("@renderer/stores/desktop-session/attachment-upload", () => ({ getDraftAttachmentRead: vi.fn() }))
function png() {
  const bytes = new Uint8Array(45)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10])
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13); bytes.set([73, 72, 68, 82], 12)
  view.setUint32(16, 1); view.setUint32(20, 1)
  bytes.set([73, 69, 78, 68], 37)
  return bytes
}
describe("ComposerAttachments preview", () => {
  let container: HTMLDivElement
  let root: Root
  let read: ReturnType<typeof vi.fn>

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    const controller = new AbortController()
    read = vi.fn(async () => new Response(png().buffer))
    const connection = { signal: controller.signal, attachments: {
      getScoped: async ({ assetID }: { assetID: string }) => ({ id: assetID, status: "ready", mediaType: "image/png",
        displayName: assetID === "second-image" ? "second.png" : "runtime-map.png", sizeBytes: 45 }),
      downloadScoped: read,
    } } as unknown as SidebarConnection
    vi.mocked(getDraftAttachmentRead).mockReturnValue({ connection, signal: controller.signal })
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => `blob:${blob.type}:${blob.size}`),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT
  })

  it("uses exact preview bytes and falls back to the file icon after an image decode error", async () => {
    await act(async () =>
      root.render(
        createElement(ComposerAttachments, {
          attachments: [readyImage],
          onCancel: vi.fn(),
          onRetry: vi.fn(),
          onRemove: vi.fn(),
        })
      )
    )

    const image = container.querySelector("img")
    expect(image?.getAttribute("src")).toBe("blob:image/png:45")
    await act(async () => image?.dispatchEvent(new Event("error")))

    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("svg")).not.toBeNull()
  })

  it.each([undefined, "session:side"])(
    "opens draft images with their explicit scope %s and keeps other drafts separate",
    async (composerScope) => {
      const onOpenImage = vi.fn()
      const second = {
        ...readyImage,
        assetId: "second-image",
        draftId: "second-draft",
        displayName: "second.png",
      }
      await act(async () =>
        root.render(
          createElement(ImageViewerProvider, {
            onOpenImage,
            scopeId: "panel",
            children: createElement(ComposerAttachments, {
              composerScope,
              attachments: [readyImage, second],
              onCancel: vi.fn(),
              onRetry: vi.fn(),
              onRemove: vi.fn(),
            }),
          })
        )
      )
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[aria-label="查看图片 runtime-map.png"]')!
          .click()
      )
      const [source, gallery, scope] = onOpenImage.mock.calls[0]!
      expect(scope).toBe("panel")
      expect(source.draftId).toBe("draft-image")
      if (composerScope) {
        expect(gallery.id).toBe("draft:session:side")
        expect(gallery.sources).toHaveLength(2)
        expect(gallery.sources[1].draftId).toBe("second-draft")
      } else {
        expect(gallery).toBeUndefined()
        expect(source.readOnly).toBe(true)
      }
      await act(async () =>
        root.render(
          createElement(ImageViewerProvider, {
            onOpenImage,
            scopeId: "panel",
            children: createElement(ComposerAttachments, {
              composerScope: "session:main",
              attachments: [second],
              onCancel: vi.fn(),
              onRetry: vi.fn(),
              onRemove: vi.fn(),
            }),
          })
        )
      )
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="查看图片 second.png"]')!.click()
      )
      expect(onOpenImage.mock.lastCall?.[1].id).toBe("draft:session:main")
      if (gallery) expect(gallery.sources).toHaveLength(2)
    }
  )

  it("reports a preview failure separately and retries only the preview read", async () => {
    read.mockRejectedValueOnce(new Error("read failed"))
    await act(async () => root.render(createElement(ComposerAttachments, { attachments:[readyImage], onCancel:vi.fn(), onRetry:vi.fn(), onRemove:vi.fn() })))
    expect(container.textContent).toContain("预览读取失败")
    const retry=container.querySelector<HTMLButtonElement>('[aria-label="重试预览 runtime-map.png"]')
    expect(retry).not.toBeNull()
    await act(async () => retry!.click())
    expect(read).toHaveBeenCalledTimes(2)
    expect(container.querySelector("img")).not.toBeNull()
  })
  it("shows a ready image as a standalone thumbnail", async () => {
    await act(async () =>
      root.render(
        createElement(ComposerAttachments, {
          attachments: [readyImage],
          onCancel: vi.fn(),
          onRetry: vi.fn(),
          onRemove: vi.fn(),
        })
      )
    )

    const imageAttachment = container.querySelector('[data-display="image-preview"]')
    expect(imageAttachment).not.toBeNull()
    expect(imageAttachment?.className).toContain("size-24")
    expect(imageAttachment?.className).toContain("border-border/50")
    expect(imageAttachment?.textContent).not.toContain(readyImage.displayName)
    expect(
      imageAttachment?.querySelector('[aria-label="runtime-map.png：已就绪"]')
    ).not.toBeNull()
    expect(container.textContent).not.toContain("个附件已就绪")
    expect(
      imageAttachment?.querySelector('[aria-label="移除附件 runtime-map.png"]')
    ).not.toBeNull()
  })

  it("aligns image thumbnails and document cards in a mixed batch", async () => {
    await act(async () =>
      root.render(
        createElement(ComposerAttachments, {
          attachments: [readyImage, readyDocument],
          onCancel: vi.fn(),
          onRetry: vi.fn(),
          onRemove: vi.fn(),
        })
      )
    )

    const imageAttachment = container.querySelector('[data-display="image-preview"]')
    const documentAttachment = container.querySelector('[data-display="file-card"]')
    expect(imageAttachment?.className).toContain("h-20")
    expect(documentAttachment?.className).toContain("h-20")
  })
})

const readyImage: DesktopAttachmentDraft = {
  draftId: "draft-image",
  taskId: "task-image",
  displayName: "runtime-map.png",
  declaredMediaType: "image/png",
  sizeBytes: 648_400,
  status: "ready",
  bytesUploaded: 648_400,
  progress: 1,
  assetId: "asset-image",
  mediaType: "image/png",
}

const readyDocument: DesktopAttachmentDraft = {
  draftId: "draft-document",
  taskId: "task-document",
  displayName: "release-notes.txt",
  declaredMediaType: "text/plain",
  sizeBytes: 12_000,
  status: "ready",
  bytesUploaded: 12_000,
  progress: 1,
  assetId: "asset-document",
  mediaType: "text/plain",
}
