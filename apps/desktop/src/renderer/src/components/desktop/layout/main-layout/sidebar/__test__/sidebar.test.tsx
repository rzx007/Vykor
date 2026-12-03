// @vitest-environment jsdom

import { act, useState, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { createActivityState } from "@renderer/stores/desktop-session/activity-state"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { emptySessionView } from "@renderer/stores/desktop-session/store-test-fixtures"
import type { DesktopSessionRecord } from "@shared/session-types"
import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { SIDEBAR_SECTIONS_STORAGE_KEY } from "../sidebar-section-expansion"
import { Sidebar as DesktopSidebar } from "../sidebar"
import { SessionRow } from "../sidebar-session-groups"
import { SidebarNavigationButton } from "../sidebar-controls"
import { Clock3 } from "lucide-react"

vi.mock("@tanstack/react-router", () => ({
  useMatchRoute: () => () => false,
  useNavigate: () => vi.fn(async () => {}),
}))

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  motion: {
    div: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
      <div className={className}>{children}</div>
    ),
    ul: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
      <ul className={className}>{children}</ul>
    ),
  },
  useReducedMotion: () => false,
}))

vi.mock("@renderer/components/ui/scroll-area", () => ({
  ScrollArea: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}))

const sidebarMetrics = vi.hoisted(() => ({ renders: 0 }))
vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => {
    sidebarMetrics.renders++
    return {
      resolvedTheme: "light" as const,
      setPreference: vi.fn(),
    }
  },
}))

vi.mock("../../daemon-autostart-card", () => ({
  DaemonAutoStartCard: () => null,
}))

function Sidebar(
  props: Omit<
    ComponentProps<typeof DesktopSidebar>,
    "archiveMode" | "onArchiveModeChange" | "onNewConversation"
  >
) {
  const [archiveMode, setArchiveMode] = useState(false)
  return (
    <DesktopSidebar
      {...props}
      archiveMode={archiveMode}
      onArchiveModeChange={setArchiveMode}
      onNewConversation={() => {}}
    />
  )
}

describe("Sidebar collapsible sections and empty states", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)

    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        tray: { notify: vi.fn() },
      },
    })

    useDesktopSessionStore.setState({
      projects: [],
      sessions: [],
      archivedSessions: [],
      activeSessionId: null,
      loadStatus: "idle",
      activity: createActivityState(),
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
    vi.clearAllMocks()
  })

  it("keeps connection errors above the footer with collapsed details and a single pending retry", async () => {
    const descriptor = { baseUrl: "http://127.0.0.1:3210", connectionId: "fixture-connection" }
    const { sidebarScope, loadStatus, refreshSidebar } = useDesktopSessionStore.getState()
    let finishRetry!: () => void
    const retry = vi.fn(() => new Promise<void>(resolve => { finishRetry = resolve }))
    const recoveryButton = () => Array.from(container.querySelectorAll("button"))
      .find(button => button.textContent?.trim() === "重新授权会话列表")
    try {
      await act(async () => {
        sidebarQuery.connect(descriptor)
        useDesktopSessionStore.setState({
          loadStatus: "ready",
          sidebarScope: { projects: new Set(), sessions: new Set() },
          refreshSidebar: retry,
        })
        root.render(
          <Sidebar open onOpenSettings={vi.fn()} onOpenScheduled={vi.fn()} onOpenPlugins={vi.fn()}
            onOpenConversation={vi.fn()} onOpenNotes={vi.fn()} />
        )
      })
      expect(recoveryButton()).toBeUndefined()

      act(() => sidebarQuery.disconnect("后台连接已关闭，正在重新连接。"))
      expect(recoveryButton()).toBeUndefined()
      const banner = container.querySelector('[aria-label="后台连接状态"]')!
      expect(banner.textContent).toContain("暂时无法连接后台")
      const details = banner.querySelector("details")!
      expect(details.open).toBe(false)
      expect(details.textContent).toContain("后台连接已关闭，正在重新连接。")
      expect(banner.parentElement?.nextElementSibling?.querySelector('[aria-label="打开设置"]')).not.toBeNull()
      const retryButton = Array.from(banner.querySelectorAll("button")).find(button => button.textContent?.trim() === "重试")!
      act(() => { retryButton.click(); retryButton.click() })
      expect(retry).toHaveBeenCalledOnce()
      expect(retryButton.disabled).toBe(true)
      await act(async () => finishRetry())
      expect(retryButton.disabled).toBe(false)

      act(() => sidebarQuery.connect({ ...descriptor, connectionId: "replacement-connection" }))
      expect(container.querySelector('[role="status"]')).toBeNull()
    } finally {
      act(() => {
        sidebarQuery.disconnect("")
        useDesktopSessionStore.setState({ sidebarScope, loadStatus, refreshSidebar })
      })
    }
  })

  it("keeps same-title workbenches independently focusable next to the built-in navigation", () => {
    const first: DesktopExtensionEntry = {
      sourceKey: "local", pluginId: "first", id: "workbench", title: "工作台", placement: "main.page",
      navigation: { position: "sidebar", icon: "book-open" }, scope: "user", version: "1",
      packageDigest: "first", requiredCapabilities: ["desktop:render"], approvedCapabilities: ["desktop:render"],
    }
    const second = { ...first, pluginId: "second" }
    const onOpenWorkbench = vi.fn()
    const onOpenNotes = vi.fn()
    const renderEntries = (workbenches: DesktopExtensionEntry[]) => act(() => root.render(
      <Sidebar open onOpenSettings={vi.fn()} onOpenScheduled={vi.fn()} onOpenPlugins={vi.fn()}
        onOpenConversation={vi.fn()} onOpenNotes={onOpenNotes} workbenches={workbenches} onOpenWorkbench={onOpenWorkbench} />
    ))
    renderEntries([first, second])
    const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="工作台"]'))
    for (const button of buttons()) {
      button.focus()
      expect(document.activeElement).toBe(button)
      expect(button.tabIndex).toBe(0)
      act(() => button.click())
    }
    expect(onOpenWorkbench.mock.calls).toEqual([[first], [second]])
    renderEntries([second])
    expect(buttons()).toHaveLength(1)
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="便签"]')!.click())
    expect(onOpenNotes).toHaveBeenCalledOnce()
  })

  it("does not rerender the sidebar for text-only updates in a long running conversation", async () => {
    const view = emptySessionView("sidebar-stream")
    view.session.status = "running"
    view.session.workspaceMode = "outside_project"
    view.parts = Array.from({ length: 10000 }, (_, index) => ({
      id: `part-${index}`,
      sessionId: view.session.id,
      messageId: "reply",
      seq: index,
      type: "text",
      status: "completed",
      text: "历史消息",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }))
    useDesktopSessionStore.setState({
      sessions: [view.session],
      activeSessionId: view.session.id,
      sessionView: view,
    })
    await act(async () =>
      root.render(
        <Sidebar
          open
          onOpenSettings={() => {}}
          onOpenScheduled={() => {}}
          onOpenPlugins={() => {}}
          onOpenConversation={() => {}}
        />
      )
    )
    sidebarMetrics.renders = 0
    for (let index = 1; index <= 20; index++) {
      await act(async () =>
        useDesktopSessionStore.setState({
          sessionView: {
            ...view,
            cursor: index,
            parts: [
              ...view.parts.slice(0, -1),
              { ...view.parts.at(-1)!, text: "新增".repeat(index), status: "running" },
            ],
          },
        })
      )
    }
    console.info(
      JSON.stringify({
        scenario: "sidebar-text-stream",
        history: 10000,
        updates: 20,
        renders: sidebarMetrics.renders,
      })
    )
    expect(sidebarMetrics.renders).toBe(0)
    expect(container.querySelector('[aria-label*="正在运行"]')).not.toBeNull()
  })

  it("renders both sections expanded by default and shows empty state text", () => {
    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    const buttons = container.querySelectorAll("button")
    const projectSectionBtn = [...buttons].find((b) => b.textContent?.includes("项目"))
    const recentSectionBtn = [...buttons].find((b) => b.textContent?.includes("最近"))

    expect(projectSectionBtn).toBeTruthy()
    expect(projectSectionBtn?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("暂无项目")

    expect(recentSectionBtn).toBeTruthy()
    expect(recentSectionBtn?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("暂无最近会话")
  })

  it.each([
    { running: true, badge: 0 },
    { running: false, badge: 2 },
    { running: true, badge: 2 },
  ])("groups scheduled status indicators at the right edge: %o", ({ running, badge }) => {
    act(() =>
      root.render(
        <SidebarNavigationButton icon={Clock3} label="定时任务" running={running} badge={badge} />
      )
    )
    const button = container.querySelector("button")!
    const status = button.lastElementChild!
    expect(status.classList.contains("ml-auto")).toBe(true)
    expect(status.classList.contains("shrink-0")).toBe(true)
    expect(status.querySelectorAll('[data-slot="spinner"]')).toHaveLength(running ? 1 : 0)
    if (badge) {
      expect(status.textContent).toBe(String(badge))
      expect(
        status.querySelector("[data-slot='navigation-badge']")?.classList.contains("h-4")
      ).toBe(true)
    }
    if (running) expect(button.getAttribute("aria-label")).toContain("正在运行")
    if (badge) expect(button.getAttribute("aria-label")).toContain(`${badge} 个结果待查看`)
  })

  it("opens chat search from the sidebar search action", async () => {
    const onOpenSearch = vi.fn()
    await act(async () =>
      root.render(
        <Sidebar
          open
          onOpenSearch={onOpenSearch}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )
    const search = container.querySelector<HTMLButtonElement>('[aria-label="搜索"]')!
    await act(async () => search.click())
    expect(onOpenSearch).toHaveBeenCalledOnce()
  })

  it("replaces the pull request placeholder with an actionable notes entry", async () => {
    const onOpenNotes = vi.fn()
    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenNotes={onOpenNotes}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    const notes = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "便签"
    )
    expect(notes).toBeTruthy()
    expect(container.textContent).not.toContain("拉取请求")
    await act(async () => notes?.click())
    expect(onOpenNotes).toHaveBeenCalledOnce()
  })

  it("shows pending approval only outside the current chat, even after it has been read", () => {
    const session = channelSession()
    useDesktopSessionStore.setState({
      activity: {
        ...createActivityState(),
        sessions: {
          [session.id]: {
            session,
            executionState: "needs_input",
            attentionState: "read",
            activitySeq: 1,
            updatedAt: 1,
          },
        },
      },
    })
    const actions = {
      onOpen: vi.fn(),
      onRename: vi.fn(),
      onArchive: vi.fn(),
      onDelete: vi.fn(),
      onFork: vi.fn(),
    }
    act(() => root.render(<SessionRow session={session} active={false} actions={actions} />))
    expect(container.querySelector('[aria-label="等待处理"]')).not.toBeNull()
    act(() => root.render(<SessionRow session={session} active actions={actions} />))
    expect(container.querySelector('[aria-label="等待处理"]')).toBeNull()
    act(() => root.render(<SessionRow session={session} active={false} actions={actions} />))
    expect(container.querySelector('[aria-label="等待处理"]')).not.toBeNull()
    act(() => useDesktopSessionStore.setState({ activity: createActivityState() }))
    expect(container.querySelector('[aria-label="等待处理"]')).toBeNull()
  })

  it("can collapse and expand the projects section and saves state to localStorage", async () => {
    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    const projectSectionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("项目")
    )
    expect(projectSectionBtn).toBeTruthy()

    // Collapse projects
    await act(async () => {
      projectSectionBtn?.click()
    })

    expect(projectSectionBtn?.getAttribute("aria-expanded")).toBe("false")
    expect(container.textContent).not.toContain("暂无项目")
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY) ?? "{}")).toMatchObject({
      projects: false,
      recent: true,
    })

    // Expand projects again
    await act(async () => {
      projectSectionBtn?.click()
    })

    expect(projectSectionBtn?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("暂无项目")
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY) ?? "{}")).toMatchObject({
      projects: true,
      recent: true,
    })
  })

  it("can collapse and expand the recent section and saves state to localStorage", async () => {
    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    const recentSectionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("最近")
    )
    expect(recentSectionBtn).toBeTruthy()

    // Collapse recent
    await act(async () => {
      recentSectionBtn?.click()
    })

    expect(recentSectionBtn?.getAttribute("aria-expanded")).toBe("false")
    expect(container.textContent).not.toContain("暂无最近会话")
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY) ?? "{}")).toMatchObject({
      projects: true,
      recent: false,
    })

    // Expand recent again
    await act(async () => {
      recentSectionBtn?.click()
    })

    expect(recentSectionBtn?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("暂无最近会话")
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY) ?? "{}")).toMatchObject({
      projects: true,
      recent: true,
    })
  })

  it("keeps an active worktree session under its owning project", async () => {
    const projects = [
      { id: "first", name: "项目 A", path: "/workspace/a", lastOpenedAt: 1, available: true },
      { id: "owner", name: "项目 B", path: "/workspace/b", lastOpenedAt: 1, available: true },
    ]
    const session: DesktopSessionRecord = {
      id: "worktree-session",
      projectId: "owner",
      workspaceMode: "project",
      cwd: "/workspace/task-worktree",
      title: "独立目录中的任务",
      model: "m",
      status: "running",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    useDesktopSessionStore.setState({
      projects,
      sessions: [session],
      activeSessionId: session.id,
    })
    await act(async () =>
      root.render(
        <Sidebar
          open
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )

    const owner = container.querySelector<HTMLButtonElement>('button[title="/workspace/b"]')!
    expect(owner.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("独立目录中的任务")
    expect(
      container.querySelector('button[title="/workspace/a"]')?.getAttribute("aria-expanded")
    ).toBe("false")
    await act(async () => owner.click())
    expect(container.querySelector('[aria-label="项目 B，有会话正在运行"]')).not.toBeNull()
  })

  it("shows names without counts when project and recent sections are collapsed", async () => {
    const project = {
      id: "project-1",
      name: "项目 A",
      path: "/workspace/project-a",
      lastOpenedAt: 1,
      available: true,
    }
    const session = {
      id: "session-1",
      projectId: project.id,
      workspaceMode: "project" as const,
      cwd: project.path,
      title: "项目对话",
      model: "m",
      status: "idle" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    useDesktopSessionStore.setState({ projects: [project], sessions: [session] })
    await act(async () =>
      root.render(
        <Sidebar
          open
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )

    const projectSection = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("项目")
    )!
    const recentSection = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("最近")
    )!
    await act(async () => {
      projectSection.click()
      recentSection.click()
    })

    expect(projectSection.textContent).toBe("项目")
    expect(recentSection.textContent).toBe("最近")

    await act(async () => projectSection.click())
    const projectRow = container.querySelector<HTMLButtonElement>(
      'button[title="/workspace/project-a"]'
    )!
    await act(async () => projectRow.click())
    expect(projectRow.getAttribute("aria-label")).toBe("项目 A")
    expect(projectRow.textContent).toBe("项目 A")
  })

  it("keeps running indicators visible when sections and project rows are collapsed", async () => {
    const project = {
      id: "project-1",
      name: "项目 A",
      path: "/workspace/project-a",
      lastOpenedAt: 1,
      available: true,
    }
    const projectSession = {
      id: "project-session",
      projectId: project.id,
      workspaceMode: "project" as const,
      cwd: project.path,
      title: "项目运行中",
      model: "m",
      status: "idle" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    const recentSession = {
      id: "recent-session",
      workspaceMode: "outside_project" as const,
      cwd: "/workspace/outside",
      title: "最近运行中",
      model: "m",
      status: "idle" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    const running = (session: DesktopSessionRecord) => ({
      session,
      executionState: "running" as const,
      attentionState: "read" as const,
      activitySeq: 1,
      updatedAt: 1,
    })
    useDesktopSessionStore.setState({
      projects: [project],
      sessions: [projectSession, recentSession],
      activity: {
        ...createActivityState(),
        sessions: {
          [projectSession.id]: running(projectSession),
          [recentSession.id]: running(recentSession),
        },
      },
    })
    await act(async () =>
      root.render(
        <Sidebar
          open
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )

    const projectSection = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("项目")
    )!
    const recentSection = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("最近")
    )!
    await act(async () => {
      projectSection.click()
      recentSection.click()
    })
    expect(container.querySelector('[aria-label="项目，有会话正在运行"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="最近，有会话正在运行"]')).not.toBeNull()

    await act(async () => projectSection.click())
    const projectRow = container.querySelector<HTMLButtonElement>(
      'button[title="/workspace/project-a"]'
    )!
    await act(async () => projectRow.click())
    expect(container.querySelector('[aria-label="项目 A，有会话正在运行"]')).not.toBeNull()
  })

  function channelSession() {
    return {
      id: "channel-1",
      projectId: "project-1",
      workspaceMode: "outside_project" as const,
      cwd: "/data/channels/feishu/oc_1-abc",
      title: "帮我看下这个报错",
      model: "m",
      status: "idle" as const,
      metadata: { externalConversation: { connector: "feishu" } },
      createdAt: 1,
      updatedAt: 1,
    }
  }

  it("does not render the IM section when there are no channel sessions", () => {
    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    expect(container.textContent).not.toContain("IM 会话")
    expect(container.querySelector('[aria-label="刷新 IM 会话"]')).toBeNull()
  })

  it("renders channel sessions under the IM section, not in recent", () => {
    useDesktopSessionStore.setState({ sessions: [channelSession()] })

    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain("IM 会话")
    expect(container.textContent).toContain("飞书")
    // 标题只出现一次（IM 分区里），没有重复出现在「最近」。
    expect(container.textContent?.split("帮我看下这个报错")).toHaveLength(2)
    expect(container.textContent).toContain("暂无最近会话")
  })

  it("shows one running spinner in the existing right-side action position", () => {
    const session = channelSession()
    useDesktopSessionStore.setState({
      sessions: [session],
      activity: {
        ...createActivityState(),
        sessions: {
          [session.id]: {
            session,
            executionState: "running",
            attentionState: "read",
            activitySeq: 1,
            updatedAt: 1,
          },
        },
      },
    })

    act(() =>
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )

    const rightAction = container.querySelector<HTMLButtonElement>(
      '[aria-label="帮我看下这个报错 正在运行，打开更多操作"]'
    )
    expect(rightAction).not.toBeNull()
    expect(rightAction?.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1)
    expect(rightAction?.parentElement?.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1)
    expect(
      rightAction?.querySelector('[data-slot="spinner"]')?.classList.contains("animate-spin")
    ).toBe(true)
  })

  it("shows an accessible unread result and a Scheduled badge when the page is not mounted", () => {
    const current = channelSession()
    const onOpenConversation = vi.fn()
    useDesktopSessionStore.setState({
      sessions: [current],
      activity: {
        ...createActivityState(),
        initialized: true,
        cursor: 3,
        sessions: {
          [current.id]: {
            session: current,
            executionState: "failed",
            attentionState: "unread",
            activitySeq: 2,
            updatedAt: 2,
          },
        },
        scheduledRuns: {
          run: {
            taskId: "task",
            activitySeq: 3,
            updatedAt: 3,
            executionState: "completed",
            attentionState: "unread",
            run: {
              id: "run",
              taskId: "task",
              status: "succeeded",
              cause: "scheduled",
              scheduledFor: 1,
              unread: true,
              createdAt: 1,
              updatedAt: 3,
            },
          },
        },
      },
    })
    act(() =>
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={onOpenConversation}
        />
      )
    )
    const failureIndicator = container.querySelector<HTMLElement>('[aria-label="运行失败"]')
    expect(failureIndicator).not.toBeNull()
    expect(failureIndicator?.classList.contains("right-8")).toBe(true)
    expect(failureIndicator?.querySelector("svg")).toBeNull()
    expect(failureIndicator?.classList.contains("bg-destructive")).toBe(true)
    const sessionButton = failureIndicator?.closest("button")
    expect(sessionButton).not.toBeNull()
    act(() => sessionButton?.click())
    expect(onOpenConversation).toHaveBeenCalledWith(current.id)

    act(() => useDesktopSessionStore.getState().markActivitySessionRead(current.id))
    expect(container.querySelector('[aria-label="运行失败"]')).toBeNull()
    expect(container.querySelector('[aria-label="定时任务，1 个结果待查看"]')).not.toBeNull()
  })

  it("clears a seen interruption but keeps a pending-input indicator", () => {
    const session = channelSession()
    const interrupted = {
      session,
      executionState: "interrupted" as const,
      attentionState: "unread" as const,
      activitySeq: 2,
      updatedAt: 2,
    }
    useDesktopSessionStore.setState({
      sessions: [session],
      activity: {
        ...createActivityState(),
        sessions: { [session.id]: interrupted },
      },
    })
    act(() =>
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    )

    expect(container.querySelector('[aria-label="运行中断"]')).not.toBeNull()
    act(() => useDesktopSessionStore.getState().markActivitySessionRead(session.id))
    expect(container.querySelector('[aria-label="运行中断"]')).toBeNull()

    act(() =>
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          sessions: {
            ...state.activity.sessions,
            [session.id]: {
              ...state.activity.sessions[session.id],
              executionState: "needs_input",
            },
          },
        },
      }))
    )
    expect(container.querySelector('[aria-label="等待处理"]')).not.toBeNull()
  })

  it("does not render an IM refresh button and never refreshes on expand", async () => {
    const refreshBootstrap = vi.fn(async () => {})
    useDesktopSessionStore.setState({ sessions: [channelSession()], refreshBootstrap })

    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[aria-label="刷新 IM 会话"]')).toBeNull()

    // Activity 全局事件负责新会话，展开分区不再触发网络刷新。
    const imSectionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("IM 会话")
    )
    await act(async () => {
      imSectionBtn?.click()
    })
    await act(async () => {
      imSectionBtn?.click()
    })
    expect(refreshBootstrap).not.toHaveBeenCalled()
  })

  it("restores collapsed state from localStorage on initial render", () => {
    localStorage.setItem(
      SIDEBAR_SECTIONS_STORAGE_KEY,
      JSON.stringify({ projects: false, recent: false })
    )

    act(() => {
      root.render(
        <Sidebar
          open={true}
          onOpenSettings={vi.fn()}
          onOpenScheduled={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenConversation={vi.fn()}
        />
      )
    })

    const projectSectionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("项目")
    )
    const recentSectionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("最近")
    )

    expect(projectSectionBtn?.getAttribute("aria-expanded")).toBe("false")
    expect(recentSectionBtn?.getAttribute("aria-expanded")).toBe("false")
    expect(container.textContent).not.toContain("暂无项目")
    expect(container.textContent).not.toContain("暂无最近会话")
  })
})
