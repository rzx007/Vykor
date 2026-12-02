// @vitest-environment jsdom
import { act, useState, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol"
import type { ImageViewer } from "../image-viewer"
import {
  makeChatAttachmentImageSource,
  makeGeneratedImageSource,
  type ImageGallery,
  type ImageSource,
} from "../image-source"
import { useConversationImageScope } from "../image-viewer-provider"
import type {
  DesktopAttachmentSessionPart,
  DesktopGeneratedImageSessionPart,
} from "@shared/session-types"
import { resetDesktopSessionStore } from "@renderer/stores/desktop-session/store-test-fixtures"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { sidebarQuery, SidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"

const editor = vi.hoisted(() => ({
  props: null as ComponentProps<typeof ImageViewer> | null,
  guard: vi.fn(() => true),
}))
vi.mock("../image-viewer", async () => {
  const { useLayoutEffect } = await import("react")
  return {
    ImageViewer: (props: ComponentProps<typeof ImageViewer>) => {
      editor.props = props
      useLayoutEffect(() => {
        const ref = props.navigationGuardRef
        if (ref) ref.current = editor.guard
        return () => {
          if (ref?.current === editor.guard) ref.current = null
        }
      }, [props.navigationGuardRef])
      return <textarea aria-label="批注文字" />
    },
  }
})
import { ImageViewerPanel } from "../image-viewer-panel"

let root: Root, host: HTMLDivElement
const { readPreview } = vi.hoisted(() => ({ readPreview: vi.fn() }))
vi.mock("../image-source", async importOriginal => {
  const actual = await importOriginal<typeof import("../image-source")>()
  return { ...actual, readImageSource: (source: ImageSource, signal?: AbortSignal) => source.kind === "attachment" ? readPreview(actual.attachmentHostInput(source)) : actual.readImageSource(source, signal) }
})
const openAttachment = vi.fn(async () => {})
const baseUrl = "http://127.0.0.1:4310"
const token = "vks1_" + "a".repeat(64)
const agent = { parentSessionID: "one", taskID: "task" }
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
const generatedPart: DesktopGeneratedImageSessionPart = {
  id: "picture",
  sessionId: "one",
  messageId: "message",
  seq: 1,
  type: "text",
  status: "completed",
  metadata: {
    generatedImage: true,
    modelGeneration: { generationId: "generation", attempt: 1, committed: true },
  },
  mediaType: "image/png",
  sizeBytes: atob(png).length,
  createdAt: 1,
  updatedAt: 1,
}
const sources: ImageSource[] = ["one", "two", "three"].map((assetId) => ({
  kind: "attachment",
  assetId,
  name: assetId + ".png",
}))
const gallery: ImageGallery = { id: "conversation:one", composerScope: "session:one", sources }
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
    attachmentSupport: { interactionEnabled: true } as never,
    daemonStatus: { phase: "ready", url: baseUrl, message: "ready", updatedAt: 1 },
  })
  readPreview.mockReset().mockImplementation(async ({ assetId }) => ({
    bytes: new TextEncoder().encode(assetId).buffer,
    mediaType: "image/png",
  }))
  openAttachment.mockClear()
  vi.stubGlobal("desktop", {
    attachments: { readPreview, uploadClipboardImage: vi.fn(async () => {}) },
    workspace: { openAttachment },
  })
  editor.guard.mockReset().mockReturnValue(true)
  editor.props = null
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function mount() {
  function Gallery() {
    const [index, setIndex] = useState(0)
    return (
      <ImageViewerPanel
        source={sources[index]!}
        gallery={gallery}
        scopeId="session:one"
        onNavigate={(direction) => setIndex((value) => Math.max(0, Math.min(2, value + direction)))}
      />
    )
  }
  await act(async () => root.render(<Gallery />))
}
function next() {
  return host.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!
}
function previous() {
  return host.querySelector<HTMLButtonElement>('[aria-label="上一张图片"]')!
}

function scopedImageSession(
  sessionID: string,
  reply: () => Promise<DesktopGeneratedImageSessionPart>,
  target?: SessionReadAccess["agent"]
) {
  const readPart =
    vi.fn<(url: URL, signal?: AbortSignal | null) => Promise<DesktopGeneratedImageSessionPart>>(
      reply
    )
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
    return Response.json({ part: await readPart(url, init?.signal) })
  })
  const connection = query.connect({ baseUrl, token })
  const view = new AbortController()
  const access: SessionReadAccess = {
    sessionID,
    connection,
    signal: AbortSignal.any([connection.signal, view.signal]),
    agent: target,
  }
  return { access, readPart, revoke: () => view.abort() }
}

async function openScopedImage(
  part: DesktopAttachmentSessionPart | DesktopGeneratedImageSessionPart,
  read: SessionReadAccess
) {
  const parts = [part]
  function ScopedImage() {
    const scope = useConversationImageScope(part.sessionId, parts, undefined, read)
    const [source, setSource] = useState<ImageSource>()
    return (
      <>
        <button
          type="button"
          onClick={() => {
            if (!scope) return
            setSource(
              part.type === "attachment"
                ? makeChatAttachmentImageSource(
                    part.sessionId,
                    part.assetId,
                    part.displayName,
                    true,
                    scope.attachment
                  )
                : makeGeneratedImageSource(part, scope.generated)
            )
          }}
        >
          打开图片
        </button>
        {source && <ImageViewerPanel source={source} scopeId="session:one" />}
      </>
    )
  }
  await act(async () => root.render(<ScopedImage />))
  await act(async () => host.querySelector("button")!.click())
}

it("keeps navigation available during failed reads and skips stale results after rapid switching", async () => {
  let finish!: (value: { bytes: ArrayBuffer; mediaType: string }) => void
  readPreview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await mount()
  expect(host.textContent).toContain("1 / 3")
  expect(previous().disabled).toBe(true)
  await act(async () => next().click())
  expect(host.textContent).toContain("2 / 3")
  readPreview.mockRejectedValueOnce(new Error("offline"))
  await act(async () => next().click())
  expect(host.textContent).toContain("3 / 3")
  expect(host.textContent).toContain("无法读取图片")
  expect(next().disabled).toBe(true)
  await act(async () => finish({ bytes: new ArrayBuffer(10), mediaType: "image/png" }))
  expect(host.textContent).toContain("无法读取图片")
  await act(async () => previous().click())
  expect(editor.props?.name).toBe("two.png")
  expect(readPreview.mock.calls.map(([arg]) => arg.assetId)).toEqual(["one", "two", "three", "two"])
})
it("guards navigation and ignores editing, composition and modified arrow keys", async () => {
  await mount()
  const surface = host.querySelector<HTMLElement>('[aria-label="图片连续浏览"]')!
  const press = async (target: Element, options: KeyboardEventInit = {}) =>
    act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
          cancelable: true,
          ...options,
        })
      )
    })
  await press(host.querySelector("textarea")!)
  await press(surface, { isComposing: true })
  await press(surface, { ctrlKey: true })
  expect(editor.props?.name).toBe("one.png")
  editor.guard.mockReturnValue(false)
  await act(async () => next().click())
  expect(editor.props?.name).toBe("one.png")
  editor.guard.mockReturnValue(true)
  await press(surface)
  expect(editor.props?.name).toBe("two.png")
  expect(editor.guard).toHaveBeenCalledWith(true)
})
it("uses the gallery's composer scope and rejects a retired caller before adding feedback", async () => {
  let valid = true
  const scoped = { ...gallery, composerScope: "session:side", canFeedback: () => valid }
  await act(async () =>
    root.render(<ImageViewerPanel source={sources[0]!} gallery={scoped} scopeId="session:one" />)
  )
  const marked = { arrayBuffer: async () => new ArrayBuffer(2) } as Blob
  const regions = [{ id: "r", x: 1, y: 1, width: 2, height: 2, comment: "修正" }]
  await act(async () => editor.props!.onFeedback!(marked, regions, 10, 10))
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["session:side"]?.attachments
  ).toHaveLength(2)
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:one"]).toBeUndefined()
  valid = false
  await expect(editor.props!.onFeedback!(marked, regions, 10, 10)).rejects.toThrow("聊天已变化")
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["session:side"]?.attachments
  ).toHaveLength(2)
  valid = true
  let finish!: (bytes: ArrayBuffer) => void
  const pending = editor.props!.onFeedback!(
    { arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => { finish = resolve }) } as Blob,
    regions, 10, 10
  )
  valid = false
  finish(new ArrayBuffer(2))
  await expect(pending).rejects.toThrow("聊天已变化")
  expect(sidebarQuery.connection?.attachments.uploadDraft).toHaveBeenCalledTimes(2)
})

it("cannot display a late generated child image after its view was revoked", async () => {
  const part = { ...generatedPart, sessionId: "child" }
  let finish!: (value: DesktopGeneratedImageSessionPart) => void
  const pending = new Promise<DesktopGeneratedImageSessionPart>((resolve) => {
    finish = resolve
  })
  const { access, readPart, revoke } = scopedImageSession("child", () => pending, agent)
  await openScopedImage(part, access)
  expect(readPart).toHaveBeenCalledOnce()
  const [url, signal] = readPart.mock.calls[0]!
  expect(url.pathname).toBe("/sessions/child/messages/message/parts/picture")
  expect(Object.fromEntries(url.searchParams)).toEqual({
    agentParentId: "one",
    agentTaskId: "task",
  })
  expect(signal?.aborted).toBe(false)
  await act(async () => {
    revoke()
    finish({ ...part, output: png })
  })
  expect(signal?.aborted).toBe(true)
  expect(host.querySelector("textarea")).toBeNull()
  expect(host.textContent).toContain("图片来源已失效")
  expect(readPreview).not.toHaveBeenCalled()
})

it("retries a generated image read and rejects a detail from a different message", async () => {
  const reply = vi
    .fn<() => Promise<DesktopGeneratedImageSessionPart>>()
    .mockResolvedValueOnce({ ...generatedPart, messageId: "other", output: png })
    .mockResolvedValue({ ...generatedPart, output: png })
  const { access, readPart } = scopedImageSession("one", reply)
  await openScopedImage(generatedPart, access)
  expect(readPart).toHaveBeenCalledOnce()
  expect(host.querySelector("textarea")).toBeNull()
  const retry = host.querySelector<HTMLButtonElement>('[aria-label="重新读取图片"]')
  expect(retry).not.toBeNull()
  await act(async () => retry!.click())
  const partPath = "/sessions/one/messages/message/parts/picture"
  expect(readPart.mock.calls.map(([url]) => url.pathname)).toEqual([partPath, partPath])
  expect(editor.props?.bytes.byteLength).toBe(generatedPart.sizeBytes)
  expect(editor.props?.onOpenOriginal).toBeUndefined()
  expect(editor.props?.onFeedback).toBeUndefined()
})

it("rejects a child attachment when its SDK grant expires", async () => {
  const part: DesktopAttachmentSessionPart = {
    id: "attachment",
    sessionId: "child",
    messageId: "message",
    seq: 1,
    type: "attachment",
    assetId: "child-asset",
    displayName: "child.png",
    intent: "vision",
    status: "completed",
    mediaType: "image/png",
    sizeBytes: 10,
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  }
  const { access, readPart, revoke } = scopedImageSession("child", async () => generatedPart, agent)
  let onImageAccessRevoked: (sessionId: string) => void = () => {}
  Object.assign(window.desktop, {
    sessions: {
      onImageAccessRevoked(listener: (sessionId: string) => void) {
        onImageAccessRevoked = listener
        return () => {}
      },
    },
  })
  await openScopedImage(part, access)
  const grant = { assetId: "child-asset", sessionId: "child", agent }
  expect(readPreview).toHaveBeenCalledExactlyOnceWith(grant)
  expect(readPart).not.toHaveBeenCalled()
  const open = editor.props?.onOpenOriginal
  expect(open).toBeDefined()
  await open!()
  expect(openAttachment).toHaveBeenCalledExactlyOnceWith(grant)
  await act(async () => {
    onImageAccessRevoked("other")
  })
  expect(host.querySelector("textarea")).not.toBeNull()
  await act(async () => {
    revoke()
  })
  expect(host.querySelector("textarea")).toBeNull()
  expect(host.textContent).toContain("图片来源已失效")
  await open!()
  expect(openAttachment).toHaveBeenCalledTimes(1)
})
