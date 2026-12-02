// @vitest-environment jsdom
import { createHash } from "node:crypto"
import { act, useState, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ImageViewer } from "../image-viewer"
import { ImagePreviewUnavailableError, storedReadImageDisplay, type ImageSource } from "../image-source"
import type { DesktopAttachmentPreview } from "@shared/attachment-types"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { resetDesktopSessionStore } from "@renderer/stores/desktop-session/store-test-fixtures"
import { ReadImagePreview } from "../../conversation-page/message/attachments/read-image-preview"
import { TranscriptAccess } from "../../conversation-page/transcript/transcript-access"
import { ImageGalleryProvider, ImageViewerProvider, useConversationImageScope } from "../image-viewer-provider"
import type { DesktopSessionPart } from "@shared/session-types"

// 原生图片编辑器已在 image-viewer.test.tsx 测试。这里只驱动它交给面板的导出回调。
const editor = vi.hoisted(() => ({ props: null as ComponentProps<typeof ImageViewer> | null }))
vi.mock("../image-viewer", () => ({
  ImageViewer: (props: ComponentProps<typeof ImageViewer>) => {
    editor.props = props
    return null
  },
}))
import { ImageViewerPanel } from "../image-viewer-panel"

let root: Root
let host: HTMLDivElement
const { readPreview } = vi.hoisted(() => ({ readPreview: vi.fn<(input: { assetId: string }) => Promise<DesktopAttachmentPreview>>() }))
vi.mock("../image-source", async importOriginal => {
  const actual = await importOriginal<typeof import("../image-source")>()
  return { ...actual, readImageSource: (source: ImageSource, signal?: AbortSignal) => source.kind === "attachment" ? readPreview({ assetId: source.assetId }) : actual.readImageSource(source, signal) }
})
const openOriginal = vi.fn(async () => {})
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  resetDesktopSessionStore()
  const uploadDraft = vi.fn(async ({ displayName, mediaType }: { displayName: string; mediaType: string }) => ({
    id: `asset-${displayName}`, displayName, mediaType, sizeBytes: 1, status: "ready",
  }))
  vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue({ signal: new AbortController().signal,
    attachments: { uploadDraft },
  } as never)
  useDesktopSessionStore.setState({
    activeSessionId: "one",
    attachmentSupport: {
      daemonSupported: true,
      interactionEnabled: true,
      limits: null,
      uploadModes: ["single"],
    },
  })
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: {
      attachments: { uploadClipboardImage: vi.fn(async () => {}), readPreview },
      workspace: { openAttachment: openOriginal },
    },
  })
  readPreview.mockReset()
  openOriginal.mockClear()
  host = document.createElement("div")
  root = createRoot(host)
  editor.props = null
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(
  source: ImageSource = {
    kind: "memory",
    id: "capture-1",
    name: "页面截图.png",
    bytes: new Uint8Array([1]).buffer,
    mediaType: "image/png",
  }
) {
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={source} />))
  await act(async () => {
    await vi.waitFor(() => expect(editor.props).not.toBeNull())
  })
}
const marked = { arrayBuffer: async () => new Uint8Array([2]).buffer } as Blob
const regions = [{ id: "r1", x: 20, y: 10, width: 40, height: 30, comment: "增加间距" }]

const attachment: ImageSource = { kind: "attachment", assetId: "image-one", name: "design.png" }
const preview: DesktopAttachmentPreview = {
  bytes: new Uint8Array([1]).buffer,
  mediaType: "image/png",
}

function deferredPreview() {
  let resolve!: (value: DesktopAttachmentPreview) => void
  const promise = new Promise<DesktopAttachmentPreview>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function retryButton(): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="重新读取图片"]')
  expect(button).not.toBeNull()
  return button!
}

it("retries an attachment read failure without exposing internal details and keeps its original image action", async () => {
  readPreview
    .mockRejectedValueOnce(new Error("IPC readPreview failed at D:/private/image-one.png"))
    .mockResolvedValueOnce(preview)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  expect(host.textContent).toContain("无法读取图片")
  expect(host.textContent).not.toContain("IPC")
  expect(host.textContent).not.toContain("D:/private")
  await act(async () => retryButton().click())
  expect(readPreview).toHaveBeenCalledTimes(2)
  expect(readPreview).toHaveBeenLastCalledWith({ assetId: "image-one" })
  expect(editor.props?.bytes).toBe(preview.bytes)
  expect(editor.props?.name).toBe("design.png")
  await editor.props!.onOpenOriginal!()
  expect(openOriginal).toHaveBeenCalledExactlyOnceWith({ assetId: "image-one" })
})

it("explains unsupported image formats without offering a read retry", async () => {
  readPreview.mockRejectedValue(new ImagePreviewUnavailableError("format"))
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  expect(host.textContent).toContain("暂不支持预览这种图片格式")
  expect(host.querySelector("button")).toBeNull()
  expect(readPreview).toHaveBeenCalledExactlyOnceWith({ assetId: "image-one" })
  expect(editor.props).toBeNull()
})

it.each(["format", "size"] as const)("does not retry a permanent preview restriction: %s", async reason => {
  const error = new ImagePreviewUnavailableError(reason)
  readPreview.mockRejectedValue(error)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  expect(host.textContent).toContain(error.message)
  expect(host.querySelector("button")).toBeNull()
  expect(readPreview).toHaveBeenCalledTimes(1)
})

it("starts only one request for repeated retry clicks and clears the previous error while reading", async () => {
  const pending = deferredPreview()
  readPreview.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(pending.promise)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  const retry = retryButton()
  await act(async () => {
    retry.click()
    retry.click()
  })
  expect(readPreview).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain("正在读取图片")
  expect(host.textContent).not.toContain("无法读取图片")
  expect(host.querySelector("button")).toBeNull()
  await act(async () => pending.resolve(preview))
  expect(editor.props?.bytes).toBe(preview.bytes)
})

it("ignores a late retry response after another image source is opened", async () => {
  const pending = deferredPreview()
  const nextPreview = { bytes: new Uint8Array([2]).buffer, mediaType: "image/png" }
  readPreview
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(nextPreview)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  await act(async () => retryButton().click())
  const next: ImageSource = { kind: "attachment", assetId: "image-two", name: "next.png" }
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={next} />))
  expect(editor.props?.bytes).toBe(nextPreview.bytes)
  await act(async () => pending.resolve(preview))
  expect(editor.props?.bytes).toBe(nextPreview.bytes)
  expect(editor.props?.name).toBe("next.png")
  expect(host.querySelector('[role="status"]')).toBeNull()
  await editor.props!.onOpenOriginal!()
  expect(openOriginal).toHaveBeenCalledExactlyOnceWith({ assetId: "image-two" })
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})

it("invalidates a pending retry when the same source moves to another chat scope", async () => {
  const pending = deferredPreview()
  const currentPreview = { bytes: new Uint8Array([3]).buffer, mediaType: "image/png" }
  readPreview
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(currentPreview)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  await act(async () => retryButton().click())
  await act(async () => {
    useDesktopSessionStore.setState({ activeSessionId: "two" })
    root.render(<ImageViewerPanel scopeId="session:two" source={attachment} />)
  })
  expect(readPreview).toHaveBeenCalledTimes(3)
  expect(editor.props?.bytes).toBe(currentPreview.bytes)
  await act(async () => pending.resolve(preview))
  expect(editor.props?.bytes).toBe(currentPreview.bytes)
  expect(host.querySelector('[role="status"]')).toBeNull()
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})

it("ignores a pending retry after its image tab closes", async () => {
  const pending = deferredPreview()
  readPreview.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(pending.promise)
  await act(async () => root.render(<ImageViewerPanel scopeId="session:one" source={attachment} />))
  await act(async () => retryButton().click())
  await act(async () => root.render(null))
  await act(async () => pending.resolve(preview))
  expect(editor.props).toBeNull()
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})

it("keeps the project file path in feedback and adds it to the current chat draft", async () => {
  await mount({
    kind: "file",
    path: "D:/project/design.png",
    name: "design.png",
    bytes: new Uint8Array([1]).buffer,
    mediaType: "image/png",
  })
  await act(async () => editor.props!.onFeedback!(marked, regions, 200, 100))
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:one"]!
  expect(draft.attachments.map((a) => a.displayName)).toEqual(["design.png", "design-批注.png"])
  expect(draft.document.items).toEqual([
    { type: "text", text: expect.stringContaining("D:/project/design.png") },
  ])
})

const readPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII=", "base64")

function readImageSource(
  target: Pick<SessionReadAccess, "agent" | "sideChatParentId"> = {},
  attachments?: SidebarConnection["attachments"]
): Extract<ImageSource, { kind: "tool-read" }> {
  const sessionId = target.agent || target.sideChatParentId ? "child" : "one"
  const signal = new AbortController().signal
  const readPartImage = async () => new Response(readPng, {
    headers: { "Content-Type": "image/png", "Content-Length": String(readPng.length) },
  })
  const connection = { signal, readPartImage, attachments } as unknown as SidebarConnection
  return {
    kind: "tool-read", sessionId, messageId: "message", partId: "read", partRevision: "1",
    name: "design.png", displayPath: "D:/project/design.png",
    access: { id: "read-test", sessionId, ...target, sessionRead: { sessionID: sessionId, signal, connection, ...target },
      isCurrent: () => !signal.aborted, subscribe: () => () => {} },
  }
}

it("returns Desktop Read annotations to the original main conversation draft", async () => {
  await mount(readImageSource())
  await act(async () => editor.props!.onFeedback!(marked, regions, 200, 100))
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:one"]!
  expect(draft.attachments.map(a => a.displayName)).toEqual(["design.png", "design-批注.png"])
  expect(draft.document.items).toEqual([{ type: "text", text: expect.stringContaining("D:/project/design.png") }])
})

it.each([
  [true, "结构图.png", "结构图-批注.png"], [false, "图片.png", "图片-批注.png"],
] as const)("uses only the safe attachment Read name in feedback (verified=%s)", async (verified, name, markedName) => {
  const sha256 = createHash("sha256").update(readPng).digest("hex")
  const getScoped = vi.fn(async () => {
    if (!verified) throw new Error("The daemon no longer has this asset")
    return { id: "att_image", displayName: "结构图.png", sha256, status: "ready",
      mediaType: "image/png", sizeBytes: readPng.length }
  })
  const source = readImageSource({}, { getScoped } as unknown as SidebarConnection["attachments"])
  const path = `D:/private/attachments/blobs/${sha256.slice(0, 2)}/${sha256}`
  const display = storedReadImageDisplay({
    id: "read", type: "tool", toolName: "Read", status: "completed", sessionId: "one", messageId: "message",
    seq: 1, createdAt: 1, updatedAt: 1, metadata: {},
    output: { content: [{ type: "image", source: { type: "file", path, mediaType: "image/png" } }] },
  }, "attachment://att_image/misleading.txt")!
  await import("../image-viewer")
  const digest = vi.spyOn(crypto.subtle, "digest")
  try {
    await act(async () => {
      root.render(<ImageViewerPanel scopeId="session:one" source={{ ...source, displayPath: undefined, ...display }} />)
    })
    if (verified) await act(async () => {
      await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce())
      await digest.mock.results[0]?.value
    })
  } finally {
    digest.mockRestore()
  }
  expect(editor.props?.name).toBe(name)
  await act(async () => editor.props!.onFeedback!(marked, regions, 200, 100))
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:one"]!
  expect(draft.attachments.map(a => a.displayName)).toEqual([name, markedName])
  expect(draft.document.items).toEqual([{ type: "text", text: expect.stringContaining(`「${name}」`) }])
  expect(JSON.stringify(draft.document)).not.toContain(sha256)
  expect(JSON.stringify(draft.document)).not.toContain("D:/private")
})

it("uses the fallback name in the draft after remounting a retained historical Read", async () => {
  const sha256 = createHash("sha256").update(readPng).digest("hex")
  const getScoped = vi.fn().mockResolvedValueOnce({ id: "att_image", displayName: "结构图.png", sha256,
    status: "ready", mediaType: "image/png", sizeBytes: readPng.length }).mockRejectedValue(new Error("metadata missing"))
  const source = readImageSource({}, { getScoped } as unknown as SidebarConnection["attachments"])
  const access = source.access.sessionRead!
  const part = {
    id: "read", type: "tool", toolName: "Read", status: "completed", sessionId: "one", messageId: "message",
    seq: 1, createdAt: 1, updatedAt: 1, metadata: {},
    output: { content: [{ type: "image", source: {
      type: "file", path: `D:/private/attachments/blobs/${sha256.slice(0, 2)}/${sha256}`, mediaType: "image/png",
    } }] },
  } satisfies DesktopSessionPart
  const parts = [part]
  const display = storedReadImageDisplay(part, "attachment://att_image/misleading.txt")!
  function View({ stage }: { stage: "thumbnail" | "image" | "hidden" }) {
    const scope = useConversationImageScope("one", parts, undefined, access)
    const [opened, setOpened] = useState<ImageSource>()
    return <TranscriptAccess.Provider value={access}>
      <ImageViewerProvider onOpenImage={setOpened}>
        <ImageGalleryProvider access={scope} getGallery={() => undefined}>
          {stage === "thumbnail" && <ReadImagePreview part={part} calling={false} {...display} />}
        </ImageGalleryProvider>
      </ImageViewerProvider>
      {opened && stage !== "hidden" && <ImageViewerPanel scopeId="session:one" source={opened} />}
    </TranscriptAccess.Provider>
  }
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:legacy")
    static revokeObjectURL = vi.fn()
  })
  await import("../image-viewer")
  const digest = vi.spyOn(crypto.subtle, "digest")
  try {
    await act(async () => {
      root.render(<View stage="thumbnail" />)
    })
    await act(async () => {
      await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce())
      await digest.mock.results[0]?.value
    })
  } finally {
    digest.mockRestore()
  }
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看图片 结构图.png"]')!.click())
  expect(editor.props?.name).toBe("结构图.png")
  expect(getScoped).toHaveBeenCalledOnce()
  await act(async () => root.render(<View stage="hidden" />))
  await act(async () => root.render(<View stage="image" />))
  expect(getScoped).toHaveBeenCalledTimes(2)
  await act(async () => editor.props!.onFeedback!(marked, regions, 200, 100))
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:one"]!
  expect(draft.attachments.map(a => a.displayName)).toEqual(["图片.png", "图片-批注.png"])
  expect(draft.document.items).toEqual([{ type: "text", text: expect.stringContaining("「图片.png」") }])
})

it.each([
  { agent: { parentSessionID: "one", taskID: "task" } }, { sideChatParentId: "one" },
])("keeps the parent draft unavailable to auxiliary Read previews", async target => {
  await mount(readImageSource(target))
  expect(editor.props?.onFeedback).toBeUndefined()
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})

it("puts exported screenshot feedback into the left composer and keeps the image open", async () => {
  await mount()
  await act(async () => editor.props!.onFeedback!(marked, regions, 200, 100))
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:one"]!
  expect(draft.attachments.map((a) => a.displayName)).toEqual(["页面截图.png", "页面截图-批注.png"])
  expect(draft.document.items).toEqual([
    { type: "text", text: expect.stringContaining("增加间距") },
  ])
  expect(editor.props!.onClose).toBeUndefined()
})

it("never routes a still-open image export into another conversation", async () => {
  await mount()
  useDesktopSessionStore.setState({ activeSessionId: "two" })
  await expect(editor.props!.onFeedback!(marked, regions, 200, 100)).rejects.toThrow(
    "当前聊天已变化"
  )
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})

it("ignores an export that finishes after its image tab was closed", async () => {
  await mount()
  const finishExport = editor.props!.onFeedback!
  await act(async () => root.render(null))
  await finishExport(marked, regions, 200, 100)
  expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
})
