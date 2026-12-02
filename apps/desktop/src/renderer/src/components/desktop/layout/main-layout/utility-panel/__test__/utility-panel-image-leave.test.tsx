// @vitest-environment jsdom
import { act, useState } from "react"
import type { ComponentProps } from "react"
import { createRoot } from "react-dom/client"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  businessDataFixture,
  businessDataSnapshot,
  resetBusinessDataFixture,
} from "@renderer/lib/__test__/business-data-fixture"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "@renderer/stores/desktop-session/store-test-fixtures"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { attachDesktopSessionEvents } from "@renderer/stores/desktop-session/store"
import { imageAnnotationKey } from "@renderer/components/desktop/image-viewer/image-annotations"
import { imageSourceKey, type ImageSource } from "@renderer/components/desktop/image-viewer/image-source"
import { ImageViewerPanel } from "@renderer/components/desktop/image-viewer/image-viewer-panel"
import { ConversationTranscript } from "@renderer/components/desktop/conversation-page/transcript/transcript"
import { ConversationScrollerProvider, ConversationScrollerViewport } from "@renderer/components/desktop/conversation-page/transcript/conversation-scroller"
import { ImageGalleryProvider, ImageViewerProvider, useConversationImageScope } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import { collectConversationImageGallery } from "@renderer/components/desktop/image-viewer/image-gallery"
import { GeneratedImageMessage } from "@renderer/components/desktop/conversation-page/message/attachments/image-generation-message"
import type { DesktopAttachmentSessionPart, DesktopGeneratedImageSessionPart, DesktopSessionMessage } from "@shared/session-types"
import {
  writeUtilityPanelRuntimeState,
  writeUtilityPanelViewStates,
} from "../utility-panel-repository"
import { defaultUtilityPanelRuntimeState } from "../use-utility-panel-runtime"
vi.mock("@renderer/components/desktop/shell/plugin-apps/provider", () => ({
  usePluginApps: () => null,
  usePluginAppPages: () => [],
}))
vi.mock("@renderer/components/desktop/tools/browser/browser-tool", () => ({
  BrowserTool: () => null,
}))
vi.mock("@renderer/components/desktop/tools/files/files-tool", () => ({ FilesTool: () => null }))
vi.mock("@renderer/components/desktop/tools/terminal/terminal-tool", () => ({
  TerminalTool: () => null,
}))
vi.mock("@renderer/components/desktop/tools/agents/agents-tool", () => ({ AgentsTool: () => null }))
vi.mock("@renderer/components/desktop/tools/workflows/workflow-tool", () => ({
  WorkflowTool: () => null,
}))
vi.mock("@renderer/components/desktop/tools/review/review-tool", () => ({ ReviewTool: () => null }))
vi.mock("@renderer/components/desktop/tools/side-chat/side-chat-panel", () => ({
  SideChatPanel: () => null,
  destroySideChat: vi.fn(),
}))
// The tab strip only presents actions. Exercise its real parent handlers with the real image panel,
// image hook, annotator and recovery queue; do not replace the image guard with a mock.
vi.mock("../utility-panel-tab-strip", () => ({
  EmptyUtilityPanelState: () => null,
  UtilityPanelTabStrip: (
    props: ComponentProps<typeof import("../utility-panel-tab-strip").UtilityPanelTabStrip>
  ) => {
    const other = props.tabs.find((tab) => tab.id === "agents-tab")!
    const image = props.tabs.find((tab) => tab.tool === "image")
    return (
      <nav>
        <button onClick={() => image && props.onCloseTab(image.id)}>close image</button>
        <button onClick={() => props.onSelect(other)}>select other</button>
        <button onClick={() => props.onCloseOtherTabs(other)}>close others</button>
        <button onClick={() => props.onCloseTabsToRight(other)}>close right</button>
        <button onClick={props.onClosePanel}>close panel</button>
        <button onClick={() => props.onAdd("agents")}>add tool</button>
      </nav>
    )
  },
}))
import { ImageViewer } from "@renderer/components/desktop/image-viewer/image-viewer"
void ImageViewer // Warm the real lazy module before React starts the panel.
import { UtilityPanel } from "../utility-panel"
import { useUtilityPanelController } from "../use-utility-panel-controller"
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let sequence = 0
let detachSessionEvents: (() => void) | undefined
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL() {
        return "blob:image"
      }
      static revokeObjectURL() {}
    }
  )
  resetDesktopSessionStore()
  useDesktopSessionStore.setState({
    attachmentSupport: {
      daemonSupported: true,
      interactionEnabled: true,
      limits: null,
      uploadModes: ["single"],
    },
  })
  resetBusinessDataFixture()
  Object.assign(window, { desktop: { ...window.desktop, businessData: businessDataFixture } })
  localStorage.clear()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  detachSessionEvents?.()
  detachSessionEvents = undefined
  sidebarQuery.disconnect("fixture released")
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function mount() {
  const sessionId = `image-leave-${++sequence}`
  const scopeId = `session:${sessionId}`
  const source = {
    kind: "memory" as const,
    id: "photo",
    name: "photo.png",
    bytes: new Uint8Array([7, 8, 9]).buffer,
    mediaType: "image/png",
  }
  const storageKey = await imageAnnotationKey(source.bytes)
  localStorage.setItem(
    storageKey,
    JSON.stringify([{ id: "one", x: 20, y: 10, width: 40, height: 30, comment: "A" }])
  )
  writeUtilityPanelRuntimeState(scopeId, {
    ...defaultUtilityPanelRuntimeState(),
    tabs: [
      { id: "agents-tab", tool: "agents", title: "Other" },
      { id: imageSourceKey(source), tool: "image", title: source.name, imageSource: source },
    ],
    activeTabId: imageSourceKey(source),
  })
  writeUtilityPanelViewStates({
    [scopeId]: { open: true, maximized: false, layout: { conversation: 60, utility: 40 } },
  })
  const beforeCollapseRef = { current: null as ((leave: () => void) => void) | null }
  let layout = { conversation: 60, utility: 40 }
  const pane = {
    current: {
      isCollapsed: () => layout.utility === 0,
      collapse: () => {
        layout = { conversation: 100, utility: 0 }
      },
      expand: () => {},
      resize: () => {},
      getSize: () => ({ asPercentage: layout.utility, inPixels: layout.utility * 10 }),
    },
  }
  const group = {
    current: {
      getLayout: () => layout,
      setLayout: (value: typeof layout) => {
        layout = value
        return value
      },
    },
  }
  function Panel() {
    const controller = useUtilityPanelController({
      activeSessionId: sessionId,
      selectedProjectId: null,
      sessionIds: [sessionId],
      defaultLayout: { conversation: 60, utility: 40 },
      collapsedLayout: { conversation: 100, utility: 0 },
      conversationPanelRef: pane as never,
      utilityPanelRef: pane as never,
      workspaceGroupRef: group as never,
      groupElementRef: { current: null },
      onCollapseSidebar: () => {},
      beforeCollapseRef,
    })
    return (
      <>
        <button onClick={() => controller.openTool("agents")}>external tool</button>
        <button onClick={controller.collapse}>controller collapse</button>
        <button onClick={controller.toggle}>controller toggle</button>
        <button
          onClick={() => {
            layout = { conversation: 100, utility: 0 }
            controller.handlePanelResize(0)
          }}
        >
          controller resize
        </button>
        <UtilityPanel
          scopeId={scopeId}
          open={controller.open}
          beforeCollapseRef={beforeCollapseRef}
          maximized={false}
          onToggleMaximized={() => {}}
          onClose={controller.collapse}
          fileOpenRequest={null}
          reviewOpenRequest={null}
          terminalOpenRequest={null}
          toolOpenRequest={controller.toolOpenRequest}
          onOpenFile={() => {}}
          onOpenReview={() => {}}
          onOpenTerminal={() => {}}
        />
      </>
    )
  }
  await act(async () => root.render(<Panel />))
  await vi.waitFor(async () => {
    await act(async () => {
      await delay(5)
    })
    expect(host.querySelector("img")).not.toBeNull()
  })
  const image = host.querySelector("img")!
  Object.defineProperties(image, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } })
  await act(async () => {
    image.dispatchEvent(new Event("load"))
    await delay(50)
  })
  await vi.waitFor(async () => {
    await act(async () => {
      await delay(5)
    })
    expect(host.querySelector<HTMLButtonElement>('[aria-label="添加批注"]')?.disabled).toBe(false)
  })
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="批注"]')!.click())
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[aria-label="定位批注 1"]')!.click()
    await delay(100)
  })
  expect(host.querySelector("textarea")).not.toBeNull()
  return {
    key: {
      kind: "image-annotations" as const,
      imageKey: storageKey.slice("vykor-image-annotations-v1:".length),
    },
    layout: () => layout,
  }
}
function edit(value: string) {
  const textarea = host.querySelector("textarea")!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
    textarea,
    value
  )
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

it("hands off the actual generated card to the panel and browses unmounted attachments without uploading", async () => {
  const sessionId = `image-gallery-${++sequence}`
  const scopeId = `session:${sessionId}`
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
  const message: DesktopSessionMessage = {
    id: "m1", sessionId, seq: 1, role: "assistant", metadata: {}, createdAt: 1, updatedAt: 1,
  }
  const native: DesktopGeneratedImageSessionPart = {
    id: "native", sessionId, messageId: message.id, seq: 2, type: "text", status: "completed",
    metadata: { generatedImage: true, modelGeneration: { generationId: "generation", attempt: 1, committed: true } }, mediaType: "image/png", sizeBytes: atob(png).length,
    createdAt: 1, updatedAt: 1,
  }
  const attachment: DesktopAttachmentSessionPart = {
    id: "ordinary", assetId: "ordinary-asset", sessionId, messageId: message.id, seq: 1,
    type: "attachment", status: "completed", displayName: "ordinary.png", mediaType: "image/png",
    sizeBytes: 4, intent: "vision", metadata: {}, createdAt: 1, updatedAt: 1,
  }
  const legacy: DesktopAttachmentSessionPart = {
    ...attachment, id: "legacy", assetId: "legacy-asset", seq: 3, displayName: "legacy.png",
    metadata: { source: "image_generation", toolUseId: "tool-use", hostImageGeneration: true },
  }
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL")
  const snapshot = emptySessionView(sessionId)
  snapshot.messages = [message]
  snapshot.parts = [attachment, native, legacy]
  const sessions = sidebarFixture(undefined, () => snapshot)
  const getMessagePart = vi.fn(async () => Response.json({ part: { ...native, output: png } }))
  const fixtureFetch = globalThis.fetch
  const bytes = Uint8Array.from(atob(png), value => value.charCodeAt(0)).buffer
  const readPreview = vi.fn(async (_assetId: string) => new Response(bytes))
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    const path = new URL(input).pathname
    if (path === "/capabilities") {
      const result = await (await fixtureFetch(input, options)).json()
      return Response.json({ ...result, features: { ...result.features, ordinarySessionPrompt: 3 } })
    }
    if (path === `/sessions/${sessionId}/messages/${message.id}/parts/${native.id}`) return getMessagePart()
    const match = /\/attachments\/([^/]+)(\/content)?$/.exec(path)
    if (match) return match[2] ? readPreview(match[1]!) : Response.json({ id: match[1], displayName: "ordinary.png",
      mediaType: "image/png", sizeBytes: bytes.byteLength, sha256: "a".repeat(64), status: "ready", createdAt: 1, updatedAt: 1 })
    return fixtureFetch(input, options)
  })
  const upload = vi.fn()
  Object.assign(window, { desktop: {
    ...window.desktop, sessions,
    attachments: { open: vi.fn(), saveAs: vi.fn() },
  } })
  useDesktopSessionStore.setState({
    activeSessionId: sessionId,
    daemonStatus: { phase: "ready", message: "connected", updatedAt: 1 },
  })
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  detachSessionEvents = detach
  vi.spyOn(sidebarQuery.connection!.attachments, "uploadDraft").mockImplementation(upload)
  await useDesktopSessionStore.getState().openSession(sessionId)

  function Chat({ showCard }: { showCard: boolean }) {
    const parts = [{ ...attachment }, { ...native }, { ...legacy }]
    const read = useDesktopSessionStore(state => state.sessionReadAccess)
    const access = useConversationImageScope(sessionId, parts, undefined, read ?? null)
    const controller = useUtilityPanelController({
      activeSessionId: sessionId, selectedProjectId: null, sessionIds: [sessionId],
      defaultLayout: { conversation: 60, utility: 40 },
      collapsedLayout: { conversation: 100, utility: 0 },
      conversationPanelRef: { current: null }, utilityPanelRef: { current: null },
      workspaceGroupRef: { current: null }, groupElementRef: { current: null },
      onCollapseSidebar: () => {},
    })
    return (
      <ImageViewerProvider onOpenImage={controller.openImage} scopeId={scopeId}>
        <ImageGalleryProvider access={access} getGallery={() =>
          collectConversationImageGallery([message], parts, scopeId, undefined, access)
        }>
          {showCard ? <GeneratedImageMessage unit={{ id: native.id, type: "image_generation", source: "model", part: parts[1] as typeof native }} /> : null}
        </ImageGalleryProvider>
        <UtilityPanel
          scopeId={scopeId} open={controller.open} maximized={false} onToggleMaximized={() => {}}
          onClose={controller.collapse} fileOpenRequest={null} reviewOpenRequest={null}
          terminalOpenRequest={null} toolOpenRequest={null} imageOpenRequest={controller.imageOpenRequest}
          onOpenFile={() => {}} onOpenReview={() => {}} onOpenTerminal={() => {}}
        />
      </ImageViewerProvider>
    )
  }
  await act(async () => root.render(<Chat showCard />))
  expect(getMessagePart).toHaveBeenCalledOnce()
  await act(async () => root.render(<Chat showCard />))
  expect(getMessagePart).toHaveBeenCalledTimes(1)
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  await act(async () => {
    button("查看图片 生成的图片").click()
    root.render(<Chat showCard={false} />)
  })
  await act(async () => { await delay(10) })
  expect(host.textContent).toContain("2 / 3")
  expect(host.querySelector('[aria-label="图片查看与批注"]')).not.toBeNull()
  expect(getMessagePart).toHaveBeenCalledTimes(1)
  expect(revokeObjectURL).not.toHaveBeenCalled()
  await act(async () => button("上一张图片").click())
  expect(readPreview).toHaveBeenLastCalledWith("ordinary-asset")
  await act(async () => button("下一张图片").click())
  expect(host.textContent).toContain("2 / 3")
  await act(async () => button("下一张图片").click())
  expect(readPreview).toHaveBeenLastCalledWith("legacy-asset")
  expect(host.textContent).toContain("3 / 3")
  expect(upload).not.toHaveBeenCalled()
  await act(async () => sidebarQuery.disconnect("original SDK authorization revoked"))
  expect(host.querySelector('[aria-label="图片查看与批注"]')).toBeNull()
  expect(host.textContent).toContain("图片来源已失效")
  detach()
  sidebarQuery.disconnect("cleanup")
})

it("revokes the original attachment preview on SDK reconnect and permits a newly authorized open", async () => {
  const sessionId = "saved-attachment"
  const snapshot = emptySessionView(sessionId, 2)
  snapshot.messages = [{ id: "user", sessionId, role: "user", seq: 1, metadata: {}, createdAt: 1, updatedAt: 1 }]
  snapshot.parts = [{
    id: "photo", assetId: "saved-asset", sessionId, messageId: "user", seq: 2,
    type: "attachment", status: "completed", displayName: "photo.png", mediaType: "image/png",
    sizeBytes: 4, intent: "vision", metadata: {}, createdAt: 1, updatedAt: 1,
  }]
  const sessions = sidebarFixture(undefined, () => snapshot)
  const fixtureFetch = globalThis.fetch
  const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="), value => value.charCodeAt(0)).buffer
  const readPreview = vi.fn(async () => new Response(bytes))
  let events!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    const path = new URL(input).pathname
    if (path === "/capabilities") {
      const result = await (await fixtureFetch(input, options)).json()
      return Response.json({ ...result, features: { ...result.features, ordinarySessionPrompt: 3 } })
    }
    if (path.endsWith("/attachments/saved-asset")) return Response.json({ id: "saved-asset", displayName: "photo.png",
      mediaType: "image/png", sizeBytes: bytes.byteLength, sha256: "a".repeat(64), status: "ready", createdAt: 1, updatedAt: 1 })
    if (path.endsWith("/attachments/saved-asset/content")) return readPreview()
    if (path !== "/events/stream") return fixtureFetch(input, options)
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      events = controller
      controller.enqueue(new TextEncoder().encode(": connected\n\n"))
    } }))
  })
  Object.assign(window, { desktop: { ...window.desktop, sessions, attachments: { open: vi.fn(), saveAs: vi.fn() } } })
  useDesktopSessionStore.setState({ daemonStatus: { phase: "ready", message: "connected", updatedAt: 1 } })
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)

  function Chat() {
    const view = useDesktopSessionStore(state => state.sessionView)
    const access = useDesktopSessionStore(state => state.sessionReadAccess)
    const [opened, setOpened] = useState<ImageSource>()
    if (!view) return null
    return <ImageViewerProvider onOpenImage={setOpened}>
      <ConversationScrollerProvider><ConversationScrollerViewport>
        <ConversationTranscript ordinaryImageAccess={access ?? null} messages={view.messages} parts={view.parts}
          runs={view.runs} running={false} canEditLastUserMessage={false} onEditLastUserMessage={() => {}}
          onCopyAssistantMessage={() => {}} onOpenFile={() => {}} canOpenReview={false}
          onOpenReview={() => {}} onOpenTerminal={() => {}} />
      </ConversationScrollerViewport></ConversationScrollerProvider>
      {opened && <ImageViewerPanel source={opened} scopeId={sessionId} />}
    </ImageViewerProvider>
  }
  sidebarQuery.connect(await sessions.readAccess())
  const detach = attachDesktopSessionEvents()
  detachSessionEvents = detach
  try {
    await useDesktopSessionStore.getState().openSession(sessionId)
    await act(async () => root.render(<Chat />))
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看图片 photo.png"]')!.click())
    const viewer = () => host.querySelector('[aria-label="图片查看与批注"]')
    expect(viewer()).not.toBeNull()
    expect(readPreview).toHaveBeenCalledOnce()
    await act(async () => events.close())
    expect(useDesktopSessionStore.getState().sessionView?.syncStatus).toBe("reconnecting")
    expect(viewer()).toBeNull()
    await act(() => vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionView?.syncStatus).toBe("connected")))
    expect(viewer()).toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看图片 photo.png"]')!.click())
    expect(viewer()).not.toBeNull()
    expect(readPreview).toHaveBeenCalledTimes(2)
    await act(async () => sidebarQuery.disconnect("ordinary credential revoked"))
    expect(viewer()).toBeNull()
  } finally {
    await act(async () => {
      detach()
      sidebarQuery.disconnect("cleanup")
    })
  }
})

async function click(label: string) {
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click()
  )
  await act(async () => {
    await delay(5)
  })
}
it.each([
  "close image",
  "select other",
  "close others",
  "close right",
  "close panel",
  "add tool",
  "controller collapse",
  "controller toggle",
  "controller resize",
  "external tool",
])("%s waits for persistence, retains the editor on failure and permits retry", async (action) => {
  const { key, layout } = await mount()
  const write = businessDataFixture.write.bind(businessDataFixture)
  let reject!: (error: Error) => void
  let attempts = 0
  const pending = new Promise<void>((_resolve, fail) => {
    reject = fail
  })
  vi.spyOn(businessDataFixture, "write").mockImplementation(async (...args) => {
    attempts++
    await pending
    return write(...args)
  })
  await act(async () => edit("B"))
  await vi.waitFor(() => expect(attempts).toBeGreaterThan(0))
  await click(action)
  expect(host.querySelector("textarea")?.value).toBe("B")
  if (action === "controller resize") expect(layout().utility).toBeGreaterThan(0)
  await act(async () => {
    reject(new Error("disk full"))
    await delay(5)
  })
  expect(host.querySelector("textarea")?.value).toBe("B")
  expect(host.textContent).toContain("批注草稿未能保存")
  vi.mocked(businessDataFixture.write).mockImplementation(write)
  await act(async () => edit("C"))
  await click(action)
  await vi.waitFor(() => expect(host.querySelector('[aria-label="图片查看与批注"]')).toBeNull())
  expect(businessDataSnapshot(key)[0].comment).toBe("C")
})

it.each(["close image", "close others", "controller resize"])(
  "%s persists an edit made during the departure wait",
  async (action) => {
    const { key } = await mount()
    const write = businessDataFixture.write.bind(businessDataFixture)
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let attempts = 0
    vi.spyOn(businessDataFixture, "write").mockImplementation(async (...args) => {
      if (++attempts === 1) await pending
      return write(...args)
    })
    await act(async () => edit("B"))
    await click(action)
    expect(host.querySelector("textarea")?.value).toBe("B")
    await act(async () => edit("A"))
    await act(async () => {
      release()
      await delay(5)
    })
    await vi.waitFor(() => expect(host.querySelector('[aria-label="图片查看与批注"]')).toBeNull())
    expect(businessDataSnapshot(key)[0].comment).toBe("A")
  }
)
