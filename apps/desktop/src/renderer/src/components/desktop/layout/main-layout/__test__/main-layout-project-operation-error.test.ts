// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  getNearestEditorFromDOMNode,
} from "lexical"

import type { DesktopOperation, DesktopSessionState } from "@renderer/stores/desktop-session/types"
import type { DesktopSessionRecord } from "@shared/session-types"

const outletWorkspace = vi.hoisted(() => ({ last: null as unknown }))

vi.mock("@tanstack/react-router", async () => {
  const { useContext } = await import("react")
  const { MainLayoutContext } = await import("../main-layout-context")

  return {
    Outlet: () => {
      const workspace = useContext(MainLayoutContext)?.conversationWorkspace ?? null
      outletWorkspace.last = workspace
      return workspace
    },
    useNavigate: () => vi.fn(),
    useMatchRoute: () => () => false,
    useRouter: () => ({
      history: {
        back: vi.fn(),
        forward: vi.fn(),
        canGoBack: () => false,
        canGoForward: () => false,
      },
    }),
    useRouterState: () => 0,
  }
})

vi.mock("react-resizable-panels", async () => {
  const { useRef } = await import("react")
  return {
    Group: ({ children }: { children?: React.ReactNode }) => children,
    Panel: ({ children }: { children?: React.ReactNode }) => children,
    useGroupRef: () => useRef(null),
    usePanelRef: () => useRef(null),
  }
})

vi.mock(
  "@renderer/components/desktop/settings-page/navigation/settings-navigation",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@renderer/components/desktop/settings-page/navigation/settings-navigation")
    >()),
    defaultSettingsSection: "general",
  })
)
vi.mock("@renderer/components/desktop/open-with", () => ({ OpenWithSplitButton: () => null }))
vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({
    resolvedTheme: "light" as const,
    setPreference: vi.fn(),
  }),
}))
vi.mock("@renderer/components/desktop/shell/use-desktop-shortcuts", () => ({
  useDesktopShortcuts: () => undefined,
}))
vi.mock("@renderer/components/ui/panel-resize-handle", () => ({
  PanelResizeHandle: () => null,
}))
vi.mock("@renderer/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children?: React.ReactNode }) => children,
}))
vi.mock("@renderer/components/desktop/layout/window-chrome/title-bar", async () => {
  const { createElement } = await import("react")
  return {
    TitleBar: ({ onToggleSidebar }: { onToggleSidebar: () => void }) =>
      createElement("button", { "data-testid": "sidebar-toggle", onClick: onToggleSidebar }),
  }
})
vi.mock("@renderer/components/desktop/layout/window-chrome/use-desktop-window-chrome", () => ({
  useDesktopWindowChrome: () => ({
    isMaximized: false,
    zoomLevel: 1,
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    resetZoom: vi.fn(),
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
  }),
}))
vi.mock("@renderer/components/desktop/layout/main-layout/utility-panel", async () => ({
  UtilityPanel: () => null,
  useUtilityPanelController: (await import("../utility-panel/use-utility-panel-controller"))
    .useUtilityPanelController,
}))
vi.mock("@renderer/stores/desktop-session", async () => {
  const actual = await vi.importActual<typeof import("@renderer/stores/desktop-session")>(
    "@renderer/stores/desktop-session"
  )

  return { ...actual, attachDesktopSessionEvents: () => () => undefined }
})

import { MainLayout } from "../main-layout"
import { sidebarFixture } from "@renderer/stores/desktop-session/store-test-fixtures"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { isSessionPinned } from "@renderer/stores/desktop-session/helpers"
import {
  readUtilityPanelViewStates,
  writeUtilityPanelViewStates,
} from "../utility-panel/utility-panel-repository"

const initialStoreState = useDesktopSessionStore.getState()
let mountedRoot: Root | null = null
let mountedContainer: HTMLDivElement | null = null

beforeEach(() => {
  localStorage.removeItem("vykor.desktop.utility-panel-states")
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  Reflect.set(window, "desktop", {
    settings: { snapshot: vi.fn(async () => ({ showReasoning: false })) },
    browser: { onOpenRequest: () => () => undefined },
  })
  useDesktopSessionStore.setState(stateWith({}), true)
})

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount())
    mountedContainer?.remove()
    mountedRoot = null
    mountedContainer = null
  }
  useDesktopSessionStore.setState(initialStoreState, true)
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  sidebarQuery.disconnect("test finished")
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, "desktop")
})

function stateWith(overrides: Partial<DesktopSessionState>): DesktopSessionState {
  return {
    ...initialStoreState,
    appOperations: {},
    activeSessionId: null,
    applySessionUpdate: vi.fn(),
    archivedSessions: [],
    branch: null,
    branches: [],
    cancelQueuedPrompt: vi.fn(async () => undefined),
    checkoutBranch: vi.fn(async () => undefined),
    chooseProject: vi.fn(async () => undefined),
    createAndCheckoutBranch: vi.fn(async () => undefined),
    daemonStatus: { phase: "ready", message: "已连接", updatedAt: 1 },
    defaultModel: null,
    defaultPermissionMode: "ask",
    defaultProvider: null,
    deleteSession: vi.fn(async () => undefined),
    editLatestMessage: vi.fn(async () => undefined),
    forkSession: vi.fn(async () => ({}) as DesktopSessionState["forkSession"]),
    initialize: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => undefined),
    loadStatus: "idle",
    models: [],
    newConversationRuntime: {
      operations: {},
      pendingPromptEdit: null,
      pendingPromptSubmissions: {},
      queuedPromptActions: {},
    },
    openSession: vi.fn(async () => undefined),
    projectOperations: {},
    projects: [],
    promoteQueuedPrompt: vi.fn(async () => undefined),
    rebindProject: vi.fn(async () => undefined),
    refreshBootstrap: vi.fn(async () => undefined),
    refreshSelectedProjectGit: vi.fn(async () => false),
    removeProject: vi.fn(async () => undefined),
    renameProject: vi.fn(async () => undefined),
    renameSession: vi.fn(async () => undefined),
    replyPermission: vi.fn(async () => undefined),
    selectModel: vi.fn(async () => undefined),
    selectOutsideProject: vi.fn(),
    selectPermissionMode: vi.fn(async () => undefined),
    selectProject: vi.fn(async () => undefined),
    selectedModel: null,
    selectedPermissionMode: "ask",
    selectedProject: null,
    selectedProjectGit: false,
    selectedProjectGitCheckedAt: null,
    selectedProvider: null,
    sendMessage: vi.fn(async () => undefined),
    sessionRuntimes: {},
    sessions: [],
    sessionView: null,
    startNewConversation: vi.fn(),
    startConversationFrom: vi.fn(async () => undefined),
    startSession: vi.fn(async () => null),
    togglePinProject: vi.fn(async () => undefined),
    togglePinSession: vi.fn(async () => undefined),
    updateSessionModel: vi.fn(async () => undefined),
    updateSessionPermissionMode: vi.fn(async () => undefined),
    workspaceMode: "project",
    ...overrides,
  } as DesktopSessionState
}

function project(id: string, name: string): NonNullable<DesktopSessionState["selectedProject"]> {
  return { id, name, path: `D:\\${id}`, lastOpenedAt: 1, available: true }
}

function session(
  id: string,
  status: "idle" | "archived"
): NonNullable<DesktopSessionState["sessionView"]>["session"] {
  return {
    id,
    cwd: `D:\\${id}`,
    title: `${id} 会话`,
    model: "test-model",
    status,
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  }
}

function sessionView(
  id: string,
  status: "idle" | "archived"
): NonNullable<DesktopSessionState["sessionView"]> {
  return {
    cursor: 1,
    syncStatus: "connected",
    session: session(id, status),
    inputs: [],
    messages: [],
    parts: [],
    runs: [],
    tasks: [],
    permissions: [],
  }
}

function failedProjectOperation(projectId: string, error: string): DesktopOperation {
  return {
    id: `${projectId}:operation`,
    kind: "project-action" as const,
    phase: "failed" as const,
    sessionId: null,
    projectId,
    startedAt: 1,
    finishedAt: 2,
    error,
  }
}

function mountLayout(state: DesktopSessionState): HTMLDivElement {
  useDesktopSessionStore.setState(state, true)
  const container = document.createElement("div")
  document.body.append(container)
  mountedContainer = container
  mountedRoot = createRoot(container)

  act(() => {
    mountedRoot?.render(createElement(MainLayout))
  })

  return container
}

async function mountReadyLayout(state: DesktopSessionState): Promise<HTMLDivElement> {
  let container!: HTMLDivElement
  await act(async () => {
    container = mountLayout(state)
  })
  return container
}

describe("maximized workbench chat status integration", () => {
  it("restores the current chat from the status action without closing the workbench", async () => {
    const view = sessionView("status-chat", "idle")
    view.runs = [
      {
        id: "run",
        sessionId: view.session.id,
        status: "completed",
        startedAt: 1_000,
        finishedAt: 16_000,
        metadata: {},
        createdAt: 1_000,
        updatedAt: 16_000,
      },
    ]
    writeUtilityPanelViewStates({
      "session:status-chat": {
        open: true,
        maximized: true,
        layout: { conversation: 60, utility: 40 },
      },
    })
    let container!: HTMLDivElement
    await act(async () => {
      container = mountLayout(
        stateWith({ activeSessionId: view.session.id, sessionView: view, sessions: [view.session] })
      )
    })
    expect(container.querySelector('[aria-label="当前会话状态"]')).not.toBeNull()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="返回当前聊天"]')!.click())
    expect(container.querySelector('[aria-label="当前会话状态"]')).toBeNull()
    expect(readUtilityPanelViewStates()["session:status-chat"]).toEqual({
      open: true,
      maximized: false,
      layout: { conversation: 60, utility: 40 },
    })
    expect(container.querySelector("#message-composer")).not.toBeNull()
  })

  it("does not duplicate chat status in an ordinary split layout", async () => {
    const view = sessionView("status-chat", "idle")
    view.runs = [
      {
        id: "run",
        sessionId: view.session.id,
        status: "completed",
        startedAt: 1_000,
        finishedAt: 16_000,
        metadata: {},
        createdAt: 1_000,
        updatedAt: 16_000,
      },
    ]
    writeUtilityPanelViewStates({
      "session:status-chat": {
        open: true,
        maximized: false,
        layout: { conversation: 60, utility: 40 },
      },
    })
    let container!: HTMLDivElement
    await act(async () => {
      container = mountLayout(
        stateWith({ activeSessionId: view.session.id, sessionView: view, sessions: [view.session] })
      )
    })
    expect(container.querySelector('[aria-label="当前会话状态"]')).toBeNull()
  })
})

describe("sidebar toggle rendering", () => {
  it("keeps the workspace and offers the header new chat action only while the sidebar is collapsed", async () => {
    outletWorkspace.last = null
    const view = sessionView("sidebar-chat", "idle")
    const startNewConversation = vi.fn(async () => {})
    const selectProject = vi.fn(async () => {})
    const container = await mountReadyLayout(
      stateWith({
        activeSessionId: view.session.id,
        sessions: [view.session],
        sessionView: view,
        startNewConversation,
        selectProject,
      })
    )
    const workspaceBeforeToggle = outletWorkspace.last
    expect(workspaceBeforeToggle).not.toBeNull()
    const newChat = () =>
      container.querySelector<HTMLButtonElement>('header button[aria-label="新对话"]')
    const toggleSidebar = () =>
      act(() => {
        container.querySelector<HTMLButtonElement>("[data-testid='sidebar-toggle']")!.click()
      })

    expect(newChat()).toBeNull()
    toggleSidebar()
    expect(outletWorkspace.last).toBe(workspaceBeforeToggle)
    expect(newChat()).not.toBeNull()
    await act(async () => newChat()!.click())
    expect(startNewConversation).toHaveBeenCalledOnce()
    expect(selectProject).not.toHaveBeenCalled()
    toggleSidebar()
    expect(newChat()).toBeNull()
    expect(outletWorkspace.last).toBe(workspaceBeforeToggle)
  })
})

describe("MainLayout selected project operation error owner", () => {
  it("replaces the independent agent shortcut with the current chat summary", async () => {
    const view = sessionView("session-active", "idle")
    view.tasks = [
      {
        id: "task",
        sessionId: view.session.id,
        childSessionId: "child",
        type: "agent",
        status: "running",
        description: "Check code",
        cwd: view.session.cwd,
        metadata: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    let container!: HTMLDivElement
    await act(async () => {
      container = mountLayout(
        stateWith({
          activeSessionId: view.session.id,
          sessionView: view,
          sessions: [view.session],
          selectedProject: project("project-a", "项目 A"),
        })
      )
    })
    expect(container.querySelector('[aria-label="查看子智能体"]')).toBeNull()
    expect(container.querySelector('[aria-label="当前聊天的工作摘要"]')).not.toBeNull()
  })

  it("keeps an older bootstrap without attachment support on the text-only composer", () => {
    const container = mountLayout(
      stateWith({
        attachmentSupport: undefined as never,
        selectedProject: project("project-a", "项目 A"),
        projects: [project("project-a", "项目 A")],
      })
    )

    expect(container.textContent).not.toContain("开始使用")
    expect(container.querySelector('[aria-label="添加文件"]')).toBeNull()
  })

  it("shows the selected project failure while the active conversation is archived", async () => {
    const error = "归档会话中的项目操作失败"
    const selectedProject = project("project-a", "项目 A")
    const archivedSession = session("session-archived", "archived")
    const container = await mountReadyLayout(
      stateWith({
        activeSessionId: "session-archived",
        archivedSessions: [archivedSession],
        projects: [selectedProject],
        sessionView: sessionView("session-archived", "archived"),
        selectedProject,
        sessions: [archivedSession],
        projectOperations: {
          "project-a": {
            operation: failedProjectOperation("project-a", error),
          },
        },
      })
    )

    expect(container.textContent).toContain(error)
    expect(container.textContent?.split(error)).toHaveLength(2)
    expect(container.textContent).toContain("此会话已归档，只能查看历史内容")
    expect(container.textContent).not.toContain("开始使用")
  })

  it.each([
    ["an active conversation", "session-active"],
    ["a new conversation", null],
  ])("shows a selected project failure once for %s", async (_mode, activeSessionId) => {
    const error = "项目操作失败"
    const selectedProject = project("project-a", "项目 A")
    const activeSession = activeSessionId ? session(activeSessionId, "idle") : null
    const container = await mountReadyLayout(
      stateWith({
        activeSessionId,
        projects: [selectedProject],
        selectedProject,
        sessionView: activeSession ? sessionView(activeSession.id, "idle") : null,
        sessions: activeSession ? [activeSession] : [],
        projectOperations: {
          "project-a": {
            operation: failedProjectOperation("project-a", error),
          },
        },
      })
    )

    expect(container.textContent?.split(error)).toHaveLength(2)
    expect(container.textContent).not.toContain("开始使用")
    expect(
      container.querySelector(activeSession ? "h1" : "#new-conversation-composer")
    ).not.toBeNull()
  })

  it("updates the mounted layout from project A's error to project B's error", () => {
    const projectA = project("project-a", "项目 A")
    const projectB = project("project-b", "项目 B")
    const container = mountLayout(
      stateWith({
        projects: [projectA, projectB],
        selectedProject: projectA,
        projectOperations: {
          "project-a": {
            operation: failedProjectOperation("project-a", "项目 A 操作失败"),
          },
          "project-b": {
            operation: failedProjectOperation("project-b", "项目 B 操作失败"),
          },
        },
      })
    )

    expect(container.textContent).toContain("项目 A 操作失败")
    expect(container.textContent).not.toContain("项目 B 操作失败")

    act(() => {
      useDesktopSessionStore.setState({ selectedProject: projectB })
    })

    expect(container.textContent).not.toContain("项目 A 操作失败")
    expect(container.textContent).toContain("项目 B 操作失败")
    expect(container.textContent?.split("项目 B 操作失败")).toHaveLength(2)
  })
})

describe("desktop slash command actions", () => {
  async function mountChat(
    overrides: Partial<DesktopSessionState> = {},
    api: Record<string, unknown> = {}
  ) {
    const view = sessionView("slash-chat", "idle")
    Object.assign(window.desktop, { sessions: api })
    let container!: HTMLDivElement
    await act(async () => {
      container = mountLayout(
        stateWith({
          activeSessionId: view.session.id,
          sessionView: view,
          sessions: [view.session],
          ...overrides,
        })
      )
    })
    return { container, view }
  }

  async function mountChatWithWrite(
    overrides: Partial<DesktopSessionState>,
    metadata: DesktopSessionRecord["metadata"] = {},
  ) {
    const sessionId = "slash-chat"
    const view = sessionView(sessionId, "idle")
    const record = { ...view.session, metadata }
    view.session = record
    const sessions = sidebarFixture(undefined, () => view)
    const readRequest = globalThis.fetch
    const credential = await sessions.connect()
    const writes: { path: string; body: Record<string, unknown> }[] = []
    vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/capabilities") {
        const capabilities = await (await readRequest(url, options)).json()
        return Response.json({ ...capabilities, features: { ...capabilities.features, ordinarySessionOperations: 1 } })
      }
      if (path === "/session-sidebar/composer-catalog") return Response.json({ commands: [], plugins: [] })
      if (options?.method === "POST") {
        expect(new Headers(options.headers).get("authorization")).toBeNull()
        const body = JSON.parse(String(options.body))
        writes.push({ path, body })
        if (path === `/sessions/${sessionId}/configuration`) return Response.json({
          session: { ...record, metadata: { runtime: { approvalMode: "full_access", workMode: body.workMode } } },
        })
        if (path === `/sessions/${sessionId}/pin`) return Response.json({
          session: { ...record, metadata: { desktop: { pinnedAt: body.pinned ? 2 : 0 } } },
        })
      }
      return readRequest(url, options)
    })
    Object.assign(window.desktop, { sessions })
    sidebarQuery.connect(credential)
    await initialStoreState.openSession(sessionId)
    const access = useDesktopSessionStore.getState().sessionReadAccess
    expect(access?.sessionID).toBe(sessionId)
    const { container } = await mountChat({ sessionReadAccess: access, sessionView: view, sessions: [record], ...overrides }, sessions)
    return { container, writes }
  }

  async function runSlash(container: HTMLDivElement, id: string): Promise<void> {
    const editor = getNearestEditorFromDOMNode(container.querySelector('[role="textbox"]')!)!
    await act(async () => {
      editor.update(
        () => {
          const text = $createTextNode(`/${id}`)
          $getRoot().clear().append($createParagraphNode().append(text))
          text.selectEnd()
        },
        { discrete: true }
      )
    })
    const option = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (button) => button.textContent?.includes(`/${id}`)
    )
    expect(option).toBeTruthy()
    await act(async () => {
      option!.click()
    })
  }

  it("resumes a previous read-only conversation through the session setting action", async () => {
    const { container, writes } = await mountChatWithWrite({
      resumeLegacyPlanSession: initialStoreState.resumeLegacyPlanSession,
      selectedPermissionMode: "full_access",
    }, { runtime: { approvalMode: "full_access", workMode: "plan" } })
    const resume = container.querySelector<HTMLButtonElement>('[aria-label="恢复执行"]')
    expect(resume).not.toBeNull()
    expect(writes).toEqual([])
    await act(async () => resume!.click())
    expect(container.querySelector('[aria-label="恢复执行"]')).toBeNull()
    expect(useDesktopSessionStore.getState().selectedPermissionMode).toBe("full_access")
    expect(writes).toEqual([{
      path: "/sessions/slash-chat/configuration", body: { libraryID: "fixture-library", workMode: "execute" },
    }])
  })

  it.each([
    { scheduledTask: { taskId: "task", scheduledRunId: "run" } },
    { childId: "agent", origin: "child_session" },
  ])("keeps a managed read-only conversation without a resume action (%j)", async (metadata) => {
    const { container, writes } = await mountChatWithWrite({}, {
      runtime: { approvalMode: "ask", workMode: "plan" },
      ...metadata,
    })
    expect(container.querySelector('[aria-label="恢复执行"]')).toBeNull()
    expect(writes).toEqual([])
  })

  it("pins and unpins the current chat without submitting a prompt", async () => {
    const { container, writes } = await mountChatWithWrite({ togglePinSession: initialStoreState.togglePinSession })
    await runSlash(container, "pin")
    expect(isSessionPinned(useDesktopSessionStore.getState().sessions[0]!)).toBe(true)
    await runSlash(container, "pin")
    expect(isSessionPinned(useDesktopSessionStore.getState().sessions[0]!)).toBe(false)
    expect(writes).toEqual([true, false].map(pinned => ({
      path: "/sessions/slash-chat/pin", body: { libraryID: "fixture-library", pinned },
    })))
  })

  it("opens the existing rename dialog with the current title", async () => {
    const { container } = await mountChat()
    await runSlash(container, "rename")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("重命名会话")
    expect(document.querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe(
      "slash-chat 会话"
    )
  })

  it("starts a blank chat using the current configuration", async () => {
    const { container } = await mountChat(
      { startConversationFrom: initialStoreState.startConversationFrom },
      {
        close: async () => {},
      }
    )
    await runSlash(container, "new")
    expect(useDesktopSessionStore.getState().activeSessionId).toBeNull()
    expect(useDesktopSessionStore.getState().selectedModel).toBe("test-model")
    expect(container.querySelector("#new-conversation-composer")).not.toBeNull()
  })
})
