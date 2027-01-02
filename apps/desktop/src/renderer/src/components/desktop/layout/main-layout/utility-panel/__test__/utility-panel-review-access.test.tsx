// @vitest-environment jsdom

import { act, createElement, useState } from "react"
import type * as React from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopSessionPart, DesktopSessionView } from "@shared/session-types"

import { BrowserPageLayer } from "@renderer/components/desktop/tools/browser/browser-page-layer"
import { resetWorkspaceGitProbeCacheForTests } from "@renderer/lib/workspace-git-probe"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { emptySessionView } from "@renderer/stores/desktop-session/store-test-fixtures"

vi.mock("@renderer/components/desktop/tools/review/review-tool", async () => {
  const { createElement: h } = await import("react")
  return { ReviewTool: () => h("div", { "data-testid": "review-tool" }) }
})

vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({ resolvedTheme: "light" }),
}))

import { UtilityPanel } from "../utility-panel"
import { ChangedFilesSummary } from "@renderer/components/desktop/conversation-page/message/blocks/assistant-message"
import { FileButton } from "@renderer/components/desktop/conversation-page/message/markdown/streamdown-renderers"
import { PluginAppController } from "@renderer/components/desktop/shell/plugin-apps/controller"
import type { ResidentAppPage } from "@renderer/components/desktop/shell/plugin-apps/page-manager"
import {
  mount as appMount,
} from "@renderer/components/desktop/shell/plugin-apps/__test__/fixtures.test-support"
const appFixture = vi.hoisted(() => ({ pages: [] as ResidentAppPage[] }))
vi.mock("@renderer/components/desktop/shell/plugin-apps/provider", () => ({ usePluginApps: () => null, usePluginAppPages: () => appFixture.pages }))
import {
  readUtilityPanelRuntimeState,
  writeUtilityPanelRuntimeState,
} from "../utility-panel-repository"
import { defaultUtilityPanelRuntimeState } from "../use-utility-panel-runtime"
import { useCodePreviewDrafts } from "@renderer/components/desktop/tools/editor/code-preview-drafts"
import { imageSourceKey } from "@renderer/components/desktop/image-viewer/image-source"
import type { AttachmentSource, ConversationImageAccess } from "@renderer/components/desktop/image-viewer/image-source"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

// 图片编辑器自身另有集成测试；这里验证真实 panel 的标签和会话缓存。
type ImagePanelProps = React.ComponentProps<typeof import("@renderer/components/desktop/image-viewer/image-viewer-panel").ImageViewerPanel>
const imagePanel = vi.hoisted(() => ({ props: null as ImagePanelProps | null, guard: vi.fn(() => true) }))
vi.mock("@renderer/components/desktop/image-viewer/image-viewer-panel", async () => {
  const { useLayoutEffect } = await import("react")
  return { ImageViewerPanel: (props: ImagePanelProps) => {
    imagePanel.props = props
    useLayoutEffect(() => {
      const ref = props.navigationGuardRef
      if (ref) ref.current = imagePanel.guard
      return () => { if (ref?.current === imagePanel.guard) ref.current = null }
    }, [props.navigationGuardRef])
    return null
  } }
})

const initialStoreState = useDesktopSessionStore.getState()
const panelMetrics = vi.hoisted(() => ({ renders: 0 }))
vi.mock("../use-utility-panel-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../use-utility-panel-runtime")>()
  return {
    ...actual,
    useUtilityPanelRuntime(scopeId: string) {
      panelMetrics.renders++
      return actual.useUtilityPanelRuntime(scopeId)
    },
  }
})
vi.hoisted(() => {
  // Importing the native terminal probes Canvas; this suite does not use a terminal.
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext
  HTMLElement.prototype.getAnimations ??= () => []
})
let mountedRoot: Root | null = null
let mountedContainer: HTMLDivElement | null = null

it.each([1000, 10000])(
  "keeps the utility panel idle during 20 text updates across %i historical parts",
  async (count) => {
    let metadataReads = 0
    const view = emptySessionView("panel-stream")
    view.session.status = "running"
    view.parts = Array.from({ length: count }, (_, index): DesktopSessionPart => ({
      id: `history-${index}`,
      sessionId: view.session.id,
      messageId: `message-${index}`,
      seq: index,
      type: "text",
      status: "completed",
      text: "历史消息",
      get metadata() {
        metadataReads++
        return {}
      },
      createdAt: 1,
      updatedAt: 1,
    }))
    const tail: DesktopSessionPart = {
      id: "tail",
      sessionId: view.session.id,
      messageId: "reply",
      seq: count,
      type: "text",
      status: "running",
      text: "",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    view.parts.push(tail)
    useDesktopSessionStore.setState({
      activeSessionId: view.session.id,
      sessionView: view,
      selectedProject: null,
    })
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {},
    })
    mountedContainer = document.createElement("div")
    document.body.append(mountedContainer)
    mountedRoot = createRoot(mountedContainer)
    await act(async () =>
      mountedRoot!.render(
          <UtilityPanel
            scopeId={`session:panel-perf-${count}`}
            open
            maximized={false}
            onToggleMaximized={() => {}}
            onClose={() => {}}
            fileOpenRequest={null}
            reviewOpenRequest={null}
            terminalOpenRequest={null}
            toolOpenRequest={null}
            onOpenFile={() => {}}
            onOpenReview={() => {}}
            onOpenTerminal={() => {}}
          />
      )
    )
    await settle()
    const focusedAction = mountedContainer.querySelector<HTMLButtonElement>("button")!
    focusedAction.focus()
    metadataReads = 0
    panelMetrics.renders = 0
    const start = performance.now()
    for (let index = 1; index <= 20; index++) {
      await act(async () =>
        useDesktopSessionStore.setState({
          sessionView: {
            ...view,
            cursor: index,
            parts: [...view.parts.slice(0, -1), { ...tail, text: "新增".repeat(index) }],
          },
        })
      )
    }
    console.info(
      JSON.stringify({
        scenario: "panel-text-stream",
        history: count,
        updates: 20,
        metadataReads,
        renders: panelMetrics.renders,
        elapsedMs: performance.now() - start,
      })
    )
    expect(metadataReads).toBe(0)
    expect(panelMetrics.renders).toBe(0)
    expect(document.activeElement).toBe(focusedAction)
  }
)

beforeEach(() => {
  appFixture.pages = []
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  useDesktopSessionStore.setState(initialStoreState, true)
  resetWorkspaceGitProbeCacheForTests()
})

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount())
    mountedContainer?.remove()
    mountedRoot = null
    mountedContainer = null
  }
  sidebarQuery.disconnect("test ended")
  useDesktopSessionStore.setState(initialStoreState, true)
  resetWorkspaceGitProbeCacheForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
})

function installProbe(
  isRepository: (options: { path: string }) => Promise<{ isRepository: boolean; rootPath: null }>
): ReturnType<typeof vi.fn> {
  const probe = vi.fn(isRepository)
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: { git: { isRepository: probe } },
  })
  return probe
}

function installDaemonProbe(
  isRepository: NonNullable<SidebarConnection["platform"]>["development"]["isRepository"]
) {
  const nativeProbe = installProbe(async () => ({ isRepository: false, rootPath: null }))
  const connection = sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", connectionId: "review-panel" })
  const daemonProbe = vi.spyOn(connection.platform!.development, "isRepository").mockImplementation(isRepository)
  return { daemonProbe, nativeProbe }
}

function outsideProjectSessionView(id = "s1", cwd = "D:/repo"): DesktopSessionView {
  const view = emptySessionView(id)
  return {
    ...view,
    session: { ...view.session, cwd, workspaceMode: "outside_project" },
  }
}

function useOutsideProjectSession(cwd: string, sessionId = "s1"): void {
  useDesktopSessionStore.setState({
    selectedProject: null,
    selectedProjectGit: false,
    activeSessionId: sessionId,
    sessionView: outsideProjectSessionView(sessionId, cwd),
  })
}

function useLocalDirectory(): void {
  useDesktopSessionStore.setState({
    activeSessionId: null,
    sessionView: null,
    selectedProject: {
      id: "local:plain-dir", name: "plain-dir", path: "D:/plain-dir",
      localOnly: true, available: true, lastOpenedAt: 0,
    },
  })
}

function scopedDocumentFixture(sessionId: string, target: Pick<ConversationImageAccess, "agent" | "sideChatParentId"> = {}) {
  const controller = new AbortController()
  let current = true
  const listeners = new Set<() => void>()
  const getScoped = vi.fn(async () => ({ id: "report-id", displayName: "report.pdf", mediaType: "application/pdf",
    sizeBytes: 4, status: "ready", sha256: "a".repeat(64), createdAt: 1, updatedAt: 1 }))
  const downloadScoped = vi.fn(async () => new Response(new ArrayBuffer(4)))
  const connection = { signal: controller.signal, attachments: { getScoped, downloadScoped } } as unknown as SidebarConnection
  const source: AttachmentSource = {
    kind: "attachment", assetId: "report-id", name: "report.pdf", sessionId,
    access: { ...target, id: "scope:" + sessionId, sessionId,
      attachmentRead: { connection, signal: controller.signal },
      isCurrent: () => current && !controller.signal.aborted,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
  }
  return { source, getScoped, downloadScoped, revoke() {
    current = false
    controller.abort()
    for (const notify of listeners) notify()
  } }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

function mountPanel(
  scopeId: string,
  overrides: Partial<React.ComponentProps<typeof UtilityPanel>> = {},
  Panel: React.ComponentType<React.ComponentProps<typeof UtilityPanel>> = UtilityPanel
): HTMLDivElement {
  const container = document.createElement("div")
  document.body.append(container)
  mountedContainer = container
  mountedRoot = createRoot(container)

  act(() => {
    mountedRoot?.render(
      <>
        <Panel
          scopeId={scopeId}
          open
          maximized={false}
          onToggleMaximized={vi.fn()}
          onClose={vi.fn()}
          fileOpenRequest={null}
          reviewOpenRequest={null}
          terminalOpenRequest={null}
          toolOpenRequest={null}
          onOpenFile={vi.fn()}
          onOpenReview={vi.fn()}
          onOpenTerminal={vi.fn()}
          {...overrides}
        />
        <BrowserPageLayer />
      </>
    )
  })

  return container
}

describe("UtilityPanel review tool access", () => {
  it.each(["missing.html", "missing.svg"])("shows the browser error page for missing %s", async (name) => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    const path = `C:/Users/ruanz/.answer-me-with-html/pages/${name}`
    Object.assign(window.desktop, {
      browser: { updateTab: vi.fn().mockResolvedValue(undefined) },
      workspace: {
        listFiles: vi.fn(async () => ({ rootPath: "D:/plain-dir", entries: [] })),
        readFile: vi.fn(),
      },
    })
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    useLocalDirectory()
    const scopeId = `draft:missing-${name}`
    mountPanel(scopeId, { fileOpenRequest: { id: 1, path } })
    await settle()
    await settle()
    const state = readUtilityPanelRuntimeState(scopeId)!
    expect(state.tabs.find(tab => tab.id === state.activeTabId)?.tool).toBe("browser")
    const webview = mountedContainer!.querySelector("webview")!
    expect(webview.getAttribute("src")).toBe(`file:///${path}`)
    Object.assign(webview, { getURL: () => `file:///${path}`, getTitle: () => "", canGoBack: () => false, canGoForward: () => false })
    const event = Object.assign(new Event("did-fail-load"), { isMainFrame: true, errorCode: -6, errorDescription: "ERR_FILE_NOT_FOUND", validatedURL: `file:///${path}` })
    await act(async () => webview.dispatchEvent(event))
    expect(mountedContainer?.textContent).toContain("找不到本地文件")
  })

  it.each(["不支持预览该路径。", "不支持预览该路径 C:/ENOENT/report.txt"])("shows denied non-web file reads: %s", async (reason) => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    Object.assign(window.desktop, {
      browser: { updateTab: vi.fn().mockResolvedValue(undefined) },
      workspace: {
        listFiles: vi.fn(async () => ({ rootPath: "D:/plain-dir", entries: [] })),
        readFile: vi.fn().mockRejectedValue(new Error(reason)),
      },
    })
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    useOutsideProjectSession("D:/plain-dir")
    const scopeId = reason.includes("ENOENT") ? "session:denied-html-enoent-name" : "session:denied-html"
    mountPanel(scopeId, { fileOpenRequest: { id: 1, path: "C:/protected/report.txt" } })
    await settle()
    expect(window.desktop.workspace.readFile).not.toHaveBeenCalled()
    const local = Array.from(mountedContainer!.querySelectorAll("button")).find(button => button.textContent === "本机浏览")!
    await act(async () => local.click())
    await settle()
    expect(readUtilityPanelRuntimeState(scopeId)!.browserTabs).toEqual([])
    expect(mountedContainer?.textContent).toContain("不支持预览该路径")
  })

  it("opens a message web URL in a browser tab in the current scope", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    Object.assign(window.desktop, { browser: { updateTab: vi.fn().mockResolvedValue(undefined) } })
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
      }
    )
    useOutsideProjectSession("D:/plain-dir")
    const scopeId = "session:message-web-link"
    const url = "https://example.com/docs?q=1#section"
    mountPanel(scopeId, { toolOpenRequest: { id: 1, tool: "browser", url } })
    await settle()
    const state = readUtilityPanelRuntimeState(scopeId)!
    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0]?.tool).toBe("browser")
    expect(state.activeTabId).toBe(state.tabs[0]?.id)
    expect(state.browserTabs[0]?.url).toBe(url)
  })

  it.each([
    ["C:/outside/report.html", "C:/outside/report.html"],
    ["reports/report.html", "D:/plain-dir/reports/report.html"],
    ["images/diagram.svg", "D:/plain-dir/images/diagram.svg"],
    ["../report.HTM", "D:/report.HTM"],
  ])("opens %s directly in a browser tab", async (path, absolutePath) => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    const name = absolutePath.split("/").pop()!
    const format = name.endsWith("svg") ? "SVG" : "HTML"
    const readFile = vi.fn(async () => ({
      path: absolutePath, name, language: format === "SVG" ? "xml" : "html", size: 14,
      binary: false, content: format === "SVG" ? "<svg />" : "<p>report</p>", scope: "extra-root",
      relativePath: name, rootLabel: "项目外文件", previewBytes: null,
      mediaType: null, imagePreviewError: null,
    }))
    Object.assign(window.desktop, {
      browser: { updateTab: vi.fn().mockResolvedValue(undefined) },
      workspace: {
        listFiles: vi.fn(async () => ({ rootPath: "D:/plain-dir", entries: [] })),
        readFile,
      },
    })
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
    useLocalDirectory()
    const scopeId = `draft:html-file:${path}`
    mountPanel(scopeId, { fileOpenRequest: {
      id: 1, path,
    } })
    await settle()
    await settle()
    const state = readUtilityPanelRuntimeState(scopeId)!
    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0]).toMatchObject({ tool: "browser", title: name })
    expect(state.activeTabId).toBe(state.tabs[0].id)
    expect(state.browserTabs).toHaveLength(1)
    expect(readFile).not.toHaveBeenCalled()
    expect(mountedContainer?.querySelector("webview")?.getAttribute("src")).toBe(`file:///${absolutePath}`)
    expect(mountedContainer?.querySelector(`[aria-label="查看 ${format} 源码"]`)).toBeNull()
  })

  it("keeps a session file request when the parent rerenders before its open timer runs", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    const projectPath = "D:/repo"
    const project = { id: "project", name: "repo", path: projectPath, available: true, lastOpenedAt: 0 }
    const view = emptySessionView("s1")
    const listFiles = vi.fn(async () => ({ rootPath: projectPath, entries: [] }))
    const readFile = vi.fn(async () => ({
      path: "task/report.txt", name: "report.txt", language: "text", size: 6,
      binary: false, content: "report", scope: "project",
      relativePath: "task/report.txt", rootLabel: "", previewBytes: null,
      mediaType: null, imagePreviewError: null,
    }))
    Object.assign(window.desktop, {
      browser: { updateTab: vi.fn().mockResolvedValue(undefined) },
      workspace: {
        listFiles,
        readFile,
      },
    })
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
    useDesktopSessionStore.setState({
      selectedProject: project,
      activeSessionId: view.session.id,
      sessionView: { ...view, session: { ...view.session, projectId: project.id, cwd: "D:/repo/task" } },
    })
    const scopeId = "session:s1"
    writeUtilityPanelRuntimeState(scopeId, {
      ...defaultUtilityPanelRuntimeState(),
      tabs: [{ id: "files-tab", tool: "files", title: "文件" }],
      activeTabId: "files-tab",
    })
    mountPanel(scopeId)
    await settle()
    const local = Array.from(mountedContainer!.querySelectorAll("button")).find(button => button.textContent === "本机浏览")!
    await act(async () => local.click())
    await settle()

    const props: React.ComponentProps<typeof UtilityPanel> = {
      scopeId, open: true, maximized: false,
      onToggleMaximized: vi.fn(), onClose: vi.fn(),
      fileOpenRequest: { id: 1, path: "report.txt" },
      reviewOpenRequest: null, terminalOpenRequest: null, toolOpenRequest: null,
      onOpenFile: vi.fn(), onOpenReview: vi.fn(), onOpenTerminal: vi.fn(),
    }
    vi.useFakeTimers()
    try {
      act(() => mountedRoot!.render(createElement(UtilityPanel, props)))
      // The request is queued, but no timer has run before this unrelated parent update.
      act(() => mountedRoot!.render(createElement(UtilityPanel, { ...props, maximized: true })))
      await act(async () => vi.runAllTimersAsync())

      expect(listFiles).toHaveBeenCalledWith({ rootPath: projectPath })
      expect(readFile).toHaveBeenCalledWith({ rootPath: projectPath, path: "D:/repo/task/report.txt" })
      expect(readUtilityPanelRuntimeState(scopeId)?.fileTabs).toEqual([
        expect.objectContaining({ preview: expect.objectContaining({ content: "report", scope: "project" }) }),
      ])
      expect(mountedContainer?.querySelector("webview")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([{ agent: { parentSessionID: "parent", taskID: "agent" } }, { sideChatParentId: "parent" }])(
    "reads an auxiliary document in its original view and removes it on revocation (%j)", async target => {
      installProbe(async () => ({ isRepository: false, rootPath: null }))
      useDesktopSessionStore.setState({ activeSessionId: "parent" })
      const { source, getScoped, downloadScoped, revoke } = scopedDocumentFixture("child", target)
      const container = mountPanel("session:parent-" + ("agent" in target ? "agent" : "side-chat"), {
        fileOpenRequest: { id: 1, path: source.name, attachment: source },
      })
      await settle()
      await settle()
      const expected = { assetID: "report-id", sessionID: "child", ...("agent" in target ? { agent: target.agent } : {}) }
      expect(getScoped).toHaveBeenCalledExactlyOnceWith(expected, { signal: expect.any(AbortSignal) })
      expect(downloadScoped).toHaveBeenCalledExactlyOnceWith(expected, { signal: expect.any(AbortSignal) })
      expect(container.querySelector('iframe[title="report.pdf 文档内容"]')).not.toBeNull()
      await act(async () => revoke())
      expect(container.querySelector('iframe[title="report.pdf 文档内容"]')).toBeNull()
    })
  it.each([
    { workspaceMode: "project", entry: "message", path: "C:/outside/report.md", readPath: "C:/outside/report.md" },
    { workspaceMode: "outside_project", entry: "changes", path: "../outside/report.md", readPath: "D:/missing/../outside/report.md" },
    { workspaceMode: "project", entry: "message", path: "../outside/report.html", browserUrl: "file:///D:/outside/report.html" },
  ] as const)("previews $path from $entry in $workspaceMode mode after choosing local browsing", async (scenario) => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    const cwd = "D:/missing"
    const path = scenario.path
    const readFile = vi.fn(async () => ({
      path: "C:/outside/report.md", name: "report.md", language: "markdown", size: 14,
      binary: false, content: "outside report", scope: "extra-root",
      relativePath: "report.md", rootLabel: "项目外文件", previewBytes: null,
      mediaType: null, imagePreviewError: null,
    }))
    const listFiles = vi.fn().mockRejectedValue(new Error("目录无法读取"))
    Object.assign(window.desktop, {
      browser: { updateTab: vi.fn().mockResolvedValue(undefined) },
      workspace: { listFiles, readFile },
    })
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    const sessionId = `external-file-${scenario.workspaceMode}-${path}`
    const scopeId = `session:${sessionId}`
    const view = emptySessionView(sessionId)
    useDesktopSessionStore.setState({
      selectedProject: null,
      activeSessionId: sessionId,
      sessionView: { ...view, session: { ...view.session, cwd, workspaceMode: scenario.workspaceMode } },
    })
    const onOpenReview = vi.fn()
    function PanelWithFileEntry(props: React.ComponentProps<typeof UtilityPanel>) {
      const [request, setRequest] = useState<typeof props.fileOpenRequest>(null)
      const onOpenFile = (path: string) => setRequest({ id: 1, path })
      return <>
        {scenario.entry === "message"
          ? <FileButton path={path} onOpenFile={onOpenFile}>{path}</FileButton>
          : <ChangedFilesSummary files={[{ path, additions: 0, deletions: 0, hasStats: false }]}
              canOpenReview onOpenFile={onOpenFile} onOpenReview={onOpenReview} />}
        <UtilityPanel {...props} fileOpenRequest={request} />
      </>
    }
    const container = mountPanel(scopeId, {}, PanelWithFileEntry)
    const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!
    const entry = [...container.querySelectorAll("button")].find(item => item.title === path || item.title === `打开 ${path}`)
    expect(entry).toBeDefined()
    await act(async () => entry!.click())
    await settle()
    expect(onOpenReview).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    expect(listFiles).not.toHaveBeenCalled()
    expect(container.querySelector("webview")).toBeNull()
    expect(container.textContent).toContain("此路径无法从会话工作区读取")
    await act(async () => button("本机浏览").click())
    await settle()
    if ("browserUrl" in scenario) {
      expect(readFile).not.toHaveBeenCalled()
      expect(readUtilityPanelRuntimeState(scopeId)?.browserTabs).toEqual([
        expect.objectContaining({ url: scenario.browserUrl }),
      ])
      expect(container.querySelector("webview")?.getAttribute("src")).toBe(scenario.browserUrl)
    } else {
      expect(listFiles).toHaveBeenCalledExactlyOnceWith({ rootPath: cwd })
      expect(readFile).toHaveBeenCalledExactlyOnceWith({ rootPath: cwd, path: scenario.readPath })
      expect(readUtilityPanelRuntimeState(scopeId)?.fileTabs).toEqual([
        expect.objectContaining({ preview: expect.objectContaining({ content: "outside report", scope: "extra-root" }) }),
      ])
      expect(container.querySelector("article.desktop-markdown-preview")?.textContent).toContain("outside report")
      expect(container.textContent).toContain("目录无法读取")
    }
  })

  it("previews document attachments when the project directory is unavailable", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    const sessionId = "missing-directory-attachment"
    useDesktopSessionStore.setState({
      selectedProject: null,
      activeSessionId: sessionId,
      sessionView: outsideProjectSessionView(sessionId, "D:/missing"),
    })
    const listFiles = vi.fn(async () => { throw new Error("目录已移动") })
    const readFile = vi.fn()
    const { source, getScoped, downloadScoped } = scopedDocumentFixture(sessionId)
    Object.assign(window.desktop, {
      workspace: { listFiles, readFile },
    })
    const container = mountPanel(`session:${sessionId}`, {
      fileOpenRequest: { id: 1, path: "attachment://report-id/report.pdf", attachment: source },
    })
    await settle()
    await settle()

    expect(getScoped).toHaveBeenCalledExactlyOnceWith({ assetID: "report-id", sessionID: sessionId }, { signal: expect.any(AbortSignal) })
    expect(downloadScoped).toHaveBeenCalledOnce()
    expect(container.querySelector('iframe[title="report.pdf 文档内容"]')).not.toBeNull()
    expect(listFiles).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it("discards an old file read when the root changes in the same panel", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
    const project = { id: "repo", name: "repo", path: "D:/old", available: true, lastOpenedAt: 0 }
    const scopeId = "draft:repo"
    let finish!: (value: import("@shared/workspace-types").WorkspaceReadFileResult) => void
    const readFile = vi.fn(() => new Promise<import("@shared/workspace-types").WorkspaceReadFileResult>(
      (resolve) => { finish = resolve }
    ))
    Object.assign(window.desktop, {
      workspace: { listFiles: async ({ rootPath }: { rootPath: string }) => ({ rootPath, entries: [] }), readFile },
    })
    useDesktopSessionStore.setState({ selectedProject: project, activeSessionId: null, sessionView: null })
    mountPanel(scopeId, { fileOpenRequest: { id: 1, path: "a.txt" } })
    await settle()
    expect(readFile).toHaveBeenCalledExactlyOnceWith({ rootPath: "D:/old", path: "a.txt" })
    await act(async () => useDesktopSessionStore.setState({ selectedProject: { ...project, path: "D:/new" } }))
    await settle()
    await act(async () => finish({
      path: "a.txt", relativePath: "a.txt", name: "a.txt", language: "text", size: 3,
      content: "old", binary: false, scope: "project", rootLabel: "",
      previewBytes: null, mediaType: null, imagePreviewError: null,
    }))
    expect(readFile).toHaveBeenCalledTimes(1)
    expect(readUtilityPanelRuntimeState(scopeId)?.fileTabs).toEqual([])
  })

  it("restores file tabs only for the directory that recorded them", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    })
    const projectPath = "D:/new"
    const scopeId = "draft:repo"
    const readFile = vi.fn()
    Object.assign(window.desktop, {
      workspace: {
        listFiles: async () => ({ rootPath: projectPath, entries: [{ path: "a.txt", type: "file" }] }),
        readFile,
      },
    })
    useDesktopSessionStore.setState({
      selectedProject: { id: "repo", name: "repo", path: projectPath, available: true, lastOpenedAt: 0 },
      activeSessionId: null,
      sessionView: null,
    })
    localStorage.setItem("vykor.desktop.file-tabs", JSON.stringify({
      [scopeId]: { rootPath: "D:/old", activePath: "a.txt", paths: ["a.txt"] },
    }))
    try {
      writeUtilityPanelRuntimeState(scopeId, {
        ...defaultUtilityPanelRuntimeState(),
        tabs: [{ id: "files-tab", tool: "files", title: "文件" }],
        activeTabId: "files-tab",
      })
      mountPanel(scopeId)
      await settle()
      expect(readFile).not.toHaveBeenCalled()
    } finally {
      localStorage.removeItem("vykor.desktop.file-tabs")
    }
  })

  it.each(["cancel", "discard", "save", "failure"])(
    "protects an inactive dirty file on close: %s",
    async (action) => {
      installProbe(async () => ({ isRepository: false, rootPath: null }))
      const projectPath = "D:/plain-dir"
      useOutsideProjectSession(projectPath)
      const scopeId = `session:dirty-close-${action}`
      const key = JSON.stringify([scopeId, projectPath, "a.ts"])
      const preview = {
        path: "a.ts",
        name: "a.ts",
        language: "typescript",
        content: "original",
        size: 8,
        binary: false,
        scope: "project" as const,
        relativePath: "a.ts",
        rootLabel: "project",
        previewBytes: null,
        mediaType: null,
        imagePreviewError: null,
      }
      const writeFile = vi.fn(async () => ({ ...preview, content: "draft" }))
      if (action === "failure") writeFile.mockRejectedValue(new Error("文件已被其他程序修改"))
      Object.assign(window.desktop, { workspace: { writeFile } })
      writeUtilityPanelRuntimeState(scopeId, {
        ...defaultUtilityPanelRuntimeState(),
        tabs: [
          {
            id: "image",
            tool: "image",
            title: "image.png",
            imageSource: { kind: "attachment", assetId: "image", name: "image.png" },
          },
          { id: "file", tool: "files", title: "a.ts", filePath: "a.ts", projectPath },
        ],
        fileTabs: [{ preview, type: "code", projectPath }],
        fileProjectPath: projectPath,
        activeFilePath: "a.ts",
        activeTabId: "image",
      })
      useCodePreviewDrafts.getState().begin(key, "original", preview)
      useCodePreviewDrafts.getState().change(key, "draft")
      const container = mountPanel(scopeId)
      await settle()
      expect(container.querySelector('[aria-label="未保存"]')).not.toBeNull()
      // 文件 tab 与文件树复用同一套 SVG 图标。
      expect(container.querySelector('button[title="a.ts"] use')?.getAttribute("href")).toContain(
        "vykor-tree-icons-"
      )
      await act(async () =>
        container.querySelectorAll<HTMLButtonElement>('button[aria-label="关闭标签"]')[1]!.click()
      )
      await settle()
      expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
        "保存文件修改？"
      )
      const label = action === "cancel" ? "取消" : action === "discard" ? "不保存" : "保存"
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
      ].find((button) => button.textContent === label)!
      await act(async () => button.click())
      await settle()
      const kept = action === "cancel" || action === "failure"
      expect(readUtilityPanelRuntimeState(scopeId)?.tabs.some((tab) => tab.id === "file")).toBe(
        kept
      )
      expect(useCodePreviewDrafts.getState().drafts[key]?.content).toBe(kept ? "draft" : undefined)
      if (action === "save" || action === "failure")
        expect(writeFile).toHaveBeenCalledWith({
          rootPath: projectPath,
          path: "a.ts",
          originalContent: "original",
          content: "draft",
        })
      else expect(writeFile).not.toHaveBeenCalled()
      if (action === "failure")
        expect(document.querySelector('[role="alert"]')?.textContent).toContain("已被其他程序修改")
      await act(async () => useCodePreviewDrafts.getState().discard(key))
    }
  )
  it("deduplicates an attachment image by identity and removes it through the normal tab close action", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    useOutsideProjectSession("D:/plain-dir")
    const scopeId = "session:image-tabs"
    const source = { kind: "attachment" as const, assetId: "one", name: "image.png" }
    const container = mountPanel(scopeId, { imageOpenRequest: { id: 1, source } })
    await settle()
    const renderRequest = (id: number) =>
      mountedRoot!.render(
        createElement(UtilityPanel, {
          scopeId,
          open: true,
          maximized: false,
          onToggleMaximized: vi.fn(),
          onClose: vi.fn(),
          fileOpenRequest: null,
          reviewOpenRequest: null,
          terminalOpenRequest: null,
          toolOpenRequest: null,
          imageOpenRequest: { id, source },
          onOpenFile: vi.fn(),
          onOpenReview: vi.fn(),
          onOpenTerminal: vi.fn(),
        })
      )
    await act(async () => renderRequest(2))
    await settle()
    expect(readUtilityPanelRuntimeState(scopeId)!.tabs).toEqual([
      { id: imageSourceKey(source), tool: "image", title: "image.png", imageSource: source },
    ])
    expect(container.querySelector(".utility-tab-strip")?.textContent).toContain("image.png")
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="关闭标签"]')!.click()
    )
    await settle()
    expect(readUtilityPanelRuntimeState(scopeId)!.tabs).toEqual([])
  })

  it("browses a gallery in one tab and consumes blocked external image opens", async () => {
    installProbe(async () => ({ isRepository: false, rootPath: null }))
    useOutsideProjectSession("D:/plain-dir")
    imagePanel.guard.mockReturnValue(true)
    const scopeId = "session:gallery-tabs"
    const sources = ["one", "two", "three"].map((assetId) => ({ kind: "attachment" as const, assetId, name: assetId + ".png" }))
    const gallery = { id: "conversation:side", sources, composerScope: "session:side" }
    const request = { id: 1, source: sources[0]!, gallery }
    const container = mountPanel(scopeId, { imageOpenRequest: request })
    await settle()
    expect(imagePanel.props?.gallery).toBe(gallery)
    const navigate = imagePanel.props!.onNavigate!
    // Two fast arrows must advance relative to the live tab, rather than a stale render index.
    await act(async () => { navigate(1); navigate(1) })
    await settle()
    expect(imagePanel.props?.source).toBe(sources[2])
    expect(readUtilityPanelRuntimeState(scopeId)!.tabs).toHaveLength(1)
    expect(container.querySelector(".utility-tab-strip")?.textContent).toContain("three.png")
    const renderRequest = () => mountedRoot!.render(createElement(UtilityPanel, {
      scopeId, open: true, maximized: false, onToggleMaximized: vi.fn(), onClose: vi.fn(),
      fileOpenRequest: null, reviewOpenRequest: null, terminalOpenRequest: null, toolOpenRequest: null,
      imageOpenRequest: { id: 2, source: sources[0]!, gallery },
      onOpenFile: vi.fn(), onOpenReview: vi.fn(), onOpenTerminal: vi.fn(),
    }))
    imagePanel.guard.mockReturnValue(false)
    await act(async () => renderRequest())
    await settle()
    expect(imagePanel.props?.source).toBe(sources[2])
    imagePanel.guard.mockReturnValue(true)
    await act(async () => renderRequest())
    await settle()
    expect(imagePanel.props?.source).toBe(sources[2])
    expect(readUtilityPanelRuntimeState(scopeId)!.handledImageRequestId).toBe(2)
  })
  it("offers the review tool once the probe reports a repository", async () => {
    const { daemonProbe, nativeProbe } = installDaemonProbe(async () => ({ isRepository: true, rootPath: "D:/repo-one" }))
    useOutsideProjectSession("D:/repo-one")

    const container = mountPanel("session:review-access-git")
    await settle()

    expect(daemonProbe).toHaveBeenCalledExactlyOnceWith({ sessionId: "s1" }, { signal: expect.any(AbortSignal) })
    expect(nativeProbe).not.toHaveBeenCalled()
    expect(container.textContent).toContain("审阅")
  })

  it("opens and activates the review tab when the probe reports a repository", async () => {
    installDaemonProbe(async () => ({ isRepository: true, rootPath: "D:/repo-one" }))
    useOutsideProjectSession("D:/repo-one")

    const container = mountPanel("session:review-open-git", {
      reviewOpenRequest: { id: 1 },
    })
    await settle()

    expect(container.querySelector('[data-testid="review-tool"]')).not.toBeNull()
    expect(container.textContent).toContain("审阅")
    expect(readUtilityPanelRuntimeState("session:review-open-git")?.activeTabId).toBe("review-tab")
  })

  it("removes an open review tab when the active workspace is no longer a repository", async () => {
    const { daemonProbe } = installDaemonProbe(async ({ sessionId }) => ({
      isRepository: sessionId === "s1",
      rootPath: sessionId === "s1" ? "D:/repo-one" : null,
    }))
    useOutsideProjectSession("D:/repo-one")

    const scopeId = "session:review-close-transition"
    const container = mountPanel(scopeId, { reviewOpenRequest: { id: 1 } })
    await settle()
    expect(container.querySelector('[data-testid="review-tool"]')).not.toBeNull()

    await act(async () => {
      useOutsideProjectSession("D:/plain-dir", "s2")
    })
    await settle()

    expect(daemonProbe).toHaveBeenLastCalledWith({ sessionId: "s2" }, { signal: expect.any(AbortSignal) })
    expect(container.querySelector('[data-testid="review-tool"]')).toBeNull()
    expect(container.textContent).not.toContain("审阅")
    expect(readUtilityPanelRuntimeState(scopeId)?.tabs.some((tab) => tab.tool === "review")).toBe(
      false
    )
  })

  it("hides the review tool when the probe reports a non-repository", async () => {
    const { daemonProbe, nativeProbe } = installDaemonProbe(async () => ({ isRepository: false, rootPath: null }))
    useOutsideProjectSession("D:/plain-dir")

    const container = mountPanel("session:review-access-no-git")
    await settle()

    expect(daemonProbe).toHaveBeenCalledExactlyOnceWith({ sessionId: "s1" }, { signal: expect.any(AbortSignal) })
    expect(nativeProbe).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain("审阅")
  })

  it("does not open the review tab when the probe reports a non-repository", async () => {
    installDaemonProbe(async () => ({ isRepository: false, rootPath: null }))
    useOutsideProjectSession("D:/plain-dir")

    const scopeId = "session:review-request-no-git"
    const container = mountPanel(scopeId, { reviewOpenRequest: { id: 1 } })
    await settle()

    expect(container.querySelector('[data-testid="review-tool"]')).toBeNull()
    expect(container.textContent).not.toContain("审阅")
    expect(readUtilityPanelRuntimeState(scopeId)?.tabs.some((tab) => tab.tool === "review")).toBe(
      false
    )
  })

  it("hides the review tool while the probe is still pending", () => {
    installDaemonProbe(() => new Promise(() => {}))
    useOutsideProjectSession("D:/repo-one")

    const container = mountPanel("session:review-access-unknown")

    expect(container.textContent).not.toContain("审阅")
  })
})

it.each([
  { modes: undefined }, { modes: [] }, { modes: ["inline"] }, { modes: ["fullscreen"] }, { modes: ["inline", "fullscreen"] },
] as const)("keeps current-session application tabs reachable with display modes $modes", async ({ modes }) => {
  useDesktopSessionStore.setState({ activeSessionId: "original", sessionView: emptySessionView("original"), selectedProject: null })
  Object.defineProperty(window, "desktop", { configurable: true, value: {} })
  const foreignMount = { ...appMount, state: { ...appMount.state, source: { ...appMount.state.source, sessionId: "another" } } }
  appFixture.pages = [
    { id: "mount", title: "MODE_ELIGIBILITY_APP", controller: new PluginAppController(appMount, {} as never, async () => false), modes: modes ? [...modes] : undefined },
    { id: "foreign", title: "FOREIGN_SESSION_APP", controller: new PluginAppController(foreignMount, {} as never, async () => false), modes: ["inline"] },
  ]
  const container = mountPanel("session:mode-eligibility")
  await settle()
  expect(container.textContent).toContain("MODE_ELIGIBILITY_APP")
  expect(container.textContent).not.toContain("FOREIGN_SESSION_APP")
})
