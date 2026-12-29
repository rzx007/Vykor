import { BrowserPageLayer } from "@renderer/components/desktop/tools/browser/browser-page-layer"
import type { AttachmentSource } from "@renderer/components/desktop/image-viewer/image-source"
import type { ImageLeaveGuard } from "./utility-panel/use-image-leave-guard"
import type { ConversationSearchTarget } from "../../conversation-page/transcript/conversation-find-model"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Outlet, useNavigate, useRouter, useRouterState } from "@tanstack/react-router"
import {
  Group,
  Panel,
  type Layout,
  type LayoutChangedMeta,
  useGroupRef,
  usePanelRef,
} from "react-resizable-panels"

import { ConversationPane } from "@renderer/components/desktop/conversation-page"
import {
  usePluginAppPanelState,
  usePluginAppPanelRequest,
} from "@renderer/components/desktop/shell/plugin-apps/provider"
import { appendSideChatQuote } from "@renderer/components/desktop/tools/side-chat/side-chat-panel"
import { ScopedOperationError } from "@renderer/components/desktop/conversation-page/session/scoped-operation-errors"
import { defaultSettingsSection } from "@renderer/components/desktop/settings-page/navigation/settings-navigation"
import { useDesktopShortcuts } from "@renderer/components/desktop/shell/use-desktop-shortcuts"
import { DesktopSearchDialog } from "@renderer/components/desktop/search/desktop-search-dialog"
import { PanelResizeHandle } from "@renderer/components/ui/panel-resize-handle"
import { useActiveWorkspaceIsGit } from "@renderer/hooks/use-active-workspace-is-git"
import type { DesktopGitDiffScope } from "@shared/git-types"
import type { DesktopProject } from "@shared/session-types"
import { cn } from "@renderer/lib/utils"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  selectActiveSessionId,
  selectProjectOperationError,
  selectSessions,
} from "@renderer/stores/desktop-session/selectors"
import { TitleBar } from "../window-chrome/title-bar"
import { useDesktopWindowChrome } from "../window-chrome/use-desktop-window-chrome"
import { MainLayoutContext } from "./main-layout-context"
import { beginPanelToggleTransition } from "./panel-toggle-transition"
import {
  SIDEBAR_MAX_WIDTH_PX,
  SIDEBAR_MIN_WIDTH_PX,
  persistSidebarWidthPx,
  resolveSidebarDefaultWidthPx,
  shouldPersistSidebarWidth,
} from "./sidebar/sidebar-width"
import { Sidebar } from "./sidebar/sidebar"
import { UtilityPanel, useUtilityPanelController } from "./utility-panel"
import { useSessionViews } from "../../shell/desktop-extensions/session-views"
import { useDesktopExtensions } from "../../shell/desktop-extensions/context"
import { ConversationStatus } from "./conversation-status/conversation-status"
import { ImageViewerProvider } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import { MessageLinkOpening } from "@renderer/components/desktop/conversation-page/message/markdown/message-link-opening"
import { WorkflowProvider } from "@renderer/components/desktop/tools/workflows/workflow-provider"

const resizeTargetMinimumSize = { fine: 12, coarse: 28 }
const conversationMinimumWidth = 350
const utilityMinimumWidth = 320
const workspaceMinimumWidth = conversationMinimumWidth + utilityMinimumWidth
const defaultWorkspaceLayout: Layout = { conversation: 50, utility: 50 }
const collapsedWorkspaceLayout: Layout = { conversation: 100, utility: 0 }

export function MainLayout(): React.JSX.Element {
  const navigate = useNavigate()
  const router = useRouter()
  const extensions = useDesktopExtensions()
  const workbenches = extensions?.snapshot?.online && !extensions.catalogError
    ? extensions.snapshot.entries.filter(entry => entry.placement === "main.page" && entry.navigation?.position === "sidebar")
    : []
  const historyIndex = useRouterState({
    select: (state) => state.location.state.__TSR_index,
  })
  const startNewConversation = useDesktopSessionStore((state) => state.startNewConversation)
  const selectProject = useDesktopSessionStore((state) => state.selectProject)
  const chooseProject = useDesktopSessionStore((state) => state.chooseProject)
  const sessions = useDesktopSessionStore(selectSessions)
  const activeSessionId = useDesktopSessionStore(selectActiveSessionId)
  const workflowRevision = useDesktopSessionStore((state) => state.sessionView?.workflowRevision ?? 0)
  const workflowSyncStatus = useDesktopSessionStore((state) =>
    state.sessionView?.session.id === state.activeSessionId
      ? state.sessionView.syncStatus
      : "reconnecting"
  )
  const selectedProjectId = useDesktopSessionStore((state) => state.selectedProject?.id ?? null)
  const localDirectory = useDesktopSessionStore((state) =>
    state.selectedProject?.localOnly ? state.selectedProject : undefined
  )
  const selectedProjectOperationError = useDesktopSessionStore((state) =>
    selectProjectOperationError(state, state.selectedProject?.id ?? null)
  )
  const activeWorkspaceIsGit = useActiveWorkspaceIsGit()
  const refreshSelectedProjectGit = useDesktopSessionStore(
    (state) => state.refreshSelectedProjectGit
  )
  const sessionIds = useMemo(() => sessions.map((session) => session.id), [sessions])
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarArchiveMode, setSidebarArchiveMode] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [messageSearchTarget, setMessageSearchTarget] = useState<ConversationSearchTarget>()
  const consumeMessageSearchTarget = useCallback(() => setMessageSearchTarget(undefined), [])
  const sidebarPanelRef = usePanelRef()
  const conversationPanelRef = usePanelRef()
  const utilityPanelRef = usePanelRef()
  const outerGroupRef = useGroupRef()
  const workspaceGroupRef = useGroupRef()
  const contentRef = useRef<HTMLDivElement>(null)
  const workspaceTopShadowRef = useRef<HTMLDivElement>(null)
  const outerGroupElementRef = useRef<HTMLDivElement | null>(null)
  const innerGroupElementRef = useRef<HTMLDivElement | null>(null)
  const sidebarTransitionCancelRef = useRef<(() => void) | null>(null)
  const [sidebarDefaultSizePx] = useState(resolveSidebarDefaultWidthPx)
  const [sidebarMasked, setSidebarMasked] = useState(false)
  const syncSidebarContentWidth = useCallback((): void => {
    const size = sidebarPanelRef.current?.getSize()
    if (size && size.inPixels > 1) {
      contentRef.current?.style.setProperty("--sidebar-content-width", `${size.inPixels}px`)
    }
  }, [sidebarPanelRef])
  const { isMaximized, zoomLevel, zoomIn, zoomOut, resetZoom, minimize, toggleMaximize, close } =
    useDesktopWindowChrome()
  const collapseSidebar = useCallback((): void => {
    sidebarTransitionCancelRef.current?.()
    sidebarTransitionCancelRef.current = beginPanelToggleTransition(outerGroupElementRef.current)
    setSidebarMasked(true)
    sidebarPanelRef.current?.collapse()
  }, [sidebarPanelRef])
  const beforeUtilityCollapseRef = useRef<ImageLeaveGuard | null>(null)
  const utilityPanel = useUtilityPanelController({
    beforeCollapseRef: beforeUtilityCollapseRef,
    activeSessionId,
    localDirectory,
    selectedProjectId,
    sessionIds,
    defaultLayout: defaultWorkspaceLayout,
    collapsedLayout: collapsedWorkspaceLayout,
    conversationPanelRef,
    utilityPanelRef,
    workspaceGroupRef,
    groupElementRef: innerGroupElementRef,
    onCollapseSidebar: collapseSidebar,
  })
  const {
    collapse: collapseUtilityPanel,
    conversationSelected,
    selectConversation,
    fileOpenRequest,
    handleLayoutChanged: handleUtilityLayoutChanged,
    handlePanelResize: handleUtilityPanelResize,
    imageOpenRequest,
    instanceKey: utilityPanelInstanceKey,
    reviewOpenRequest,
    scopeId: utilityPanelScopeId,
    terminalOpenRequest,
    toggleMaximized: toggleUtilityMaximized,
    toolOpenRequest,
  } = utilityPanel
  const panelOpen = utilityPanel.open
  const utilityMaximized = utilityPanel.maximized
  const visiblePanelLayout = utilityPanel.visibleLayout
  const togglePanel = utilityPanel.toggle
  const openWorkspaceFile = utilityPanel.openFile
  const openMessageFile = useCallback(
    (path: string | AttachmentSource, line?: number) => openWorkspaceFile(path, line, activeSessionId ?? undefined),
    [activeSessionId, openWorkspaceFile]
  )
  const openReview = utilityPanel.openReview
  const openTerminal = utilityPanel.openTerminal
  const openUtilityTool = utilityPanel.openTool
  const openWorkflowPanel = useCallback(() => openUtilityTool("workflows"), [openUtilityTool])
  const appPanelRequest = usePluginAppPanelRequest()
  usePluginAppPanelState(activeSessionId, panelOpen)
  const extensionPanel = useSessionViews()?.panelRequest
  const handledExtensionPanel = useRef<typeof extensionPanel>(null)
  useEffect(() => {
    if (!extensionPanel || handledExtensionPanel.current === extensionPanel || extensionPanel.sessionId !== activeSessionId) return
    handledExtensionPanel.current = extensionPanel
    utilityPanel.restore()
  }, [extensionPanel, activeSessionId, utilityPanel.restore])
  const handledAppPanelRequest = useRef(0)
  useEffect(() => {
    if (!appPanelRequest || handledAppPanelRequest.current === appPanelRequest.sequence) return
    handledAppPanelRequest.current = appPanelRequest.sequence
    if (appPanelRequest.sessionId === activeSessionId) utilityPanel.restore()
  }, [appPanelRequest, activeSessionId, utilityPanel.restore])

  useEffect(
    () => window.desktop.browser.onOpenRequest((sessionId) =>
      utilityPanel.openAgentBrowser(sessionId, Boolean(innerGroupElementRef.current))
    ),
    [utilityPanel.openAgentBrowser, innerGroupElementRef]
  )

  useEffect(
    () => () => {
      sidebarTransitionCancelRef.current?.()
      sidebarTransitionCancelRef.current = null
    },
    []
  )

  const handleOuterLayoutChanged = useCallback(
    (_layout: Layout, meta: LayoutChangedMeta): void => {
      const size = sidebarPanelRef.current?.getSize()
      if (!size || !shouldPersistSidebarWidth(meta, size.inPixels)) return
      persistSidebarWidthPx(size.inPixels)
    },
    [sidebarPanelRef]
  )

  const toggleSidebar = useCallback((): void => {
    const panel = sidebarPanelRef.current
    if (!panel) {
      setSidebarOpen((current) => !current)
      return
    }

    const collapsing = !panel.isCollapsed()
    sidebarTransitionCancelRef.current?.()
    sidebarTransitionCancelRef.current = beginPanelToggleTransition(
      outerGroupElementRef.current,
      collapsing ? undefined : syncSidebarContentWidth
    )
    setSidebarMasked(collapsing)
    if (collapsing) {
      panel.collapse()
    } else {
      panel.expand()
    }
  }, [sidebarPanelRef, syncSidebarContentWidth])

  const openConversationRoute = useCallback(
    (
      destination: string | null | undefined,
      match?: { messageId: string; query: string }
    ): void => {
      const sessionId = destination === undefined ? activeSessionId : destination
      setMessageSearchTarget(sessionId && match ? { sessionId, ...match } : undefined)
      if (sessionId) {
        void navigate({
          to: "/conversation/$sessionId",
          params: { sessionId },
        })
      } else {
        void navigate({ to: "/" })
      }
    },
    [activeSessionId, navigate]
  )

  const startNewConversationRoute = useCallback((): void => {
    void startNewConversation().then(() => navigate({ to: "/" }))
  }, [navigate, startNewConversation])

  const beginSidebarConversation = useCallback(
    (project?: DesktopProject): void => {
      setSidebarArchiveMode(false)
      void startNewConversation().then(() => {
        if (project) void selectProject(project).catch(() => undefined)
        openConversationRoute(null)
      })
    },
    [openConversationRoute, selectProject, startNewConversation]
  )

  const showCurrentConversation = useCallback((): void => {
    openConversationRoute(undefined)
  }, [openConversationRoute])

  const requestOpenReview = useCallback(
    (path?: string, scope?: DesktopGitDiffScope, rootPath?: string): void => {
      if (!rootPath) void refreshSelectedProjectGit({ force: true })
      openReview(path, scope, rootPath)
    },
    [openReview, refreshSelectedProjectGit]
  )

  const activeSessionIndex = sessions.findIndex((session) => session.id === activeSessionId)
  const previousSession = activeSessionIndex > 0 ? sessions[activeSessionIndex - 1] : null
  const nextSession =
    activeSessionIndex >= 0 && activeSessionIndex < sessions.length - 1
      ? sessions[activeSessionIndex + 1]
      : null

  const openPreviousSession = useCallback((): void => {
    if (previousSession) openConversationRoute(previousSession.id)
  }, [openConversationRoute, previousSession])

  const openNextSession = useCallback((): void => {
    if (nextSession) openConversationRoute(nextSession.id)
  }, [nextSession, openConversationRoute])

  useDesktopShortcuts({
    searchChats: () => {
      if (!searchOpen && document.querySelector('[role="dialog"][aria-modal="true"]')) return
      setSearchOpen((value) => !value)
    },
    newConversation: () => {
      setSearchOpen(false)
      startNewConversationRoute()
    },
    chooseProject: () => {
      setSearchOpen(false)
      showCurrentConversation()
      void chooseProject()
    },
    closeConversation: () => {
      if (activeSessionId) startNewConversationRoute()
    },
    quit: () => void window.desktop.app.quit(),
    toggleSidebar,
    togglePanel,
    openBrowser: () => openUtilityTool("browser"),
    openFiles: () => {
      setSearchOpen(false)
      openUtilityTool("files")
    },
    openTerminal: () => openUtilityTool("terminal"),
    previousSession: openPreviousSession,
    nextSession: openNextSession,
    goBack: () => router.history.back(),
    goForward: () => router.history.forward(),
    zoomIn,
    zoomOut,
    resetZoom,
  })

  const renderPage = (sidebar: React.ReactNode): React.JSX.Element => (
    <div
      ref={contentRef}
      className="relative min-h-0 flex-1 overflow-visible"
      style={
        {
          "--sidebar-content-width": `${sidebarDefaultSizePx}px`,
        } as React.CSSProperties
      }
    >
      <div
        ref={workspaceTopShadowRef}
        aria-hidden="true"
        className="workspace-top-shadow pointer-events-none absolute top-0 right-0 z-20 h-px"
        style={
          {
            "--sidebar-width": `${sidebarDefaultSizePx}px`,
            left: "calc(var(--sidebar-width) + 1px)",
          } as React.CSSProperties
        }
      />
      <Group
        id="desktop-shell"
        groupRef={outerGroupRef}
        orientation="horizontal"
        className="h-full min-h-0"
        elementRef={outerGroupElementRef}
        resizeTargetMinimumSize={resizeTargetMinimumSize}
        onLayoutChanged={handleOuterLayoutChanged}
      >
        <Panel
          id="sidebar"
          panelRef={sidebarPanelRef}
          defaultSize={sidebarDefaultSizePx}
          minSize={SIDEBAR_MIN_WIDTH_PX}
          maxSize={SIDEBAR_MAX_WIDTH_PX}
          collapsedSize={0}
          collapsible
          groupResizeBehavior="preserve-pixel-size"
          className="h-full min-h-0 overflow-hidden"
          style={{ overflow: "hidden" }}
          onResize={(size) => {
            // 宽度变量只用于顶部阴影，避免让整片工作区逐帧重算样式。
            workspaceTopShadowRef.current?.style.setProperty(
              "--sidebar-width",
              `${size.inPixels}px`
            )
            // During an explicit open/close the sidebar content is held at its expanded
            // width so it gets clipped by the shrinking panel instead of reflowing under
            // the pointer; only live pointer/keyboard resizes update the content width.
            // A collapsed panel (width 0) or an in-flight toggle must not resize the
            // content, otherwise a window resize while collapsed would blank the sidebar.
            if (
              size.inPixels > 1 &&
              !outerGroupElementRef.current?.hasAttribute("data-panel-animating")
            ) {
              contentRef.current?.style.setProperty("--sidebar-content-width", `${size.inPixels}px`)
            }
            const nextOpen = size.inPixels > 1
            setSidebarOpen((current) => (current === nextOpen ? current : nextOpen))
          }}
        >
          <div
            className="relative h-full shrink-0"
            style={{ width: "var(--sidebar-content-width)" }}
          >
            {sidebar}
            <div
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-0 z-20 bg-linear-to-l from-background/60 to-transparent transition-opacity duration-200 ease-out",
                sidebarMasked ? "opacity-100" : "opacity-0"
              )}
            />
          </div>
        </Panel>
        <PanelResizeHandle label="调整侧边栏宽度" groupRef={outerGroupRef} />
        <Panel
          id="workspace"
          minSize={workspaceMinimumWidth}
          className="h-full min-h-0"
          style={{ overflow: "visible" }}
        >
          <section className="border-workspace flex h-full min-w-0 overflow-hidden rounded-tl-lg border-t border-l bg-conversation shadow-workspace">
            <Outlet />
          </section>
        </Panel>
      </Group>
    </div>
  )

  const renderConversationWorkspace = useCallback(
    (): React.JSX.Element => (
      <div className="relative h-full min-h-0 w-full">
        <Group
          id="desktop-workspace"
          groupRef={workspaceGroupRef}
          elementRef={innerGroupElementRef}
          orientation="horizontal"
          className="relative isolate h-full min-h-0 w-full [container-type:inline-size]"
          resizeTargetMinimumSize={resizeTargetMinimumSize}
          defaultLayout={panelOpen ? visiblePanelLayout : collapsedWorkspaceLayout}
          onLayoutChanged={handleUtilityLayoutChanged}
        >
          <Panel
            id="conversation"
            panelRef={conversationPanelRef}
            defaultSize="100%"
            minSize={conversationMinimumWidth}
            collapsedSize={0}
            collapsible
            className="relative h-full min-h-0"
            style={{ overflow: "visible" }}
          >
            <div
              className={conversationSelected
                ? "absolute bottom-0 left-0 top-14 z-30 w-[100cqw] overflow-hidden bg-conversation"
                : "h-full overflow-hidden"}
              inert={utilityMaximized && !conversationSelected}
            >
              <ConversationPane
                searchTarget={messageSearchTarget}
                onSearchTargetConsumed={consumeMessageSearchTarget}
                panelOpen={panelOpen}
                onTogglePanel={togglePanel}
                onOpenFile={openMessageFile}
                canOpenReview={activeWorkspaceIsGit === true}
                onOpenReview={requestOpenReview}
                onOpenTerminal={openTerminal}
                onOpenApps={() => openUtilityTool("plugin-app")}
                onOpenAgents={(taskId) => openUtilityTool("agents", taskId)}
              />
            </div>
          </Panel>
          <PanelResizeHandle
            key={utilityPanelScopeId}
            label="调整工具面板宽度"
            groupRef={workspaceGroupRef}
            disabled={utilityMaximized}
            onReset={utilityPanel.restore}
          />
          <Panel
            id="utility"
            panelRef={utilityPanelRef}
            defaultSize={panelOpen ? `${visiblePanelLayout.utility ?? 50}%` : 0}
            minSize={utilityMinimumWidth}
            maxSize="70%"
            collapsedSize={0}
            collapsible
            disabled={!panelOpen}
            groupResizeBehavior="preserve-pixel-size"
            className="relative h-full min-h-0"
            style={{ overflow: "visible" }}
            onResize={(size) => {
              handleUtilityPanelResize(size.inPixels)
            }}
          >
            <div className="utility-layer" data-expanded={utilityMaximized}>
              <UtilityPanel
                conversationSelected={conversationSelected}
                onSelectConversation={selectConversation}
                onOpenAgents={(taskId) => openUtilityTool("agents", taskId)}
                key={utilityPanelInstanceKey}
                scopeId={utilityPanelScopeId}
                open={panelOpen}
                maximized={utilityMaximized}
                onToggleMaximized={toggleUtilityMaximized}
                onClose={collapseUtilityPanel}
                beforeCollapseRef={beforeUtilityCollapseRef}
                fileOpenRequest={fileOpenRequest}
                reviewOpenRequest={reviewOpenRequest}
                terminalOpenRequest={terminalOpenRequest}
                toolOpenRequest={toolOpenRequest}
                imageOpenRequest={imageOpenRequest}
                onOpenFile={openWorkspaceFile}
                onOpenReview={requestOpenReview}
                onOpenTerminal={openTerminal}
              />
            </div>
          </Panel>
        </Group>
        <ConversationStatus
          visible={panelOpen && utilityMaximized && !conversationSelected}
          onRestore={toggleUtilityMaximized}
        />
      </div>
    ),
    [
      messageSearchTarget,
      consumeMessageSearchTarget,
      activeWorkspaceIsGit,
      conversationPanelRef,
      innerGroupElementRef,
      openTerminal,
      openMessageFile,
      openWorkspaceFile,
      openUtilityTool,
      panelOpen,
      requestOpenReview,
      togglePanel,
      utilityMaximized,
      conversationSelected,
      selectConversation,
      collapseUtilityPanel,
      fileOpenRequest,
      handleUtilityLayoutChanged,
      handleUtilityPanelResize,
      imageOpenRequest,
      utilityPanelInstanceKey,
      reviewOpenRequest,
      utilityPanelScopeId,
      utilityPanel.restore,
      terminalOpenRequest,
      toggleUtilityMaximized,
      toolOpenRequest,
      utilityPanelRef,
      visiblePanelLayout,
      workspaceGroupRef,
    ]
  )
  const conversationWorkspace = useMemo(
    () => renderConversationWorkspace(),
    [renderConversationWorkspace]
  )

  return (
    <WorkflowProvider
      sessionId={activeSessionId}
      revision={workflowRevision}
      syncStatus={workflowSyncStatus}
      onOpen={openWorkflowPanel}
    >
      <ImageViewerProvider onOpenImage={utilityPanel.openImage} scopeId={utilityPanelScopeId}>
        <MessageLinkOpening scopeId={utilityPanelScopeId} onOpenBrowser={utilityPanel.openBrowser}>
          <main className="glass-shell-surface relative flex h-screen min-h-0 flex-col overflow-hidden bg-shell text-foreground">
            <TitleBar
              sidebarOpen={sidebarOpen}
              panelOpen={panelOpen}
              isMaximized={isMaximized}
              hasActiveSession={Boolean(activeSessionId)}
              canGoBack={router.history.canGoBack()}
              canGoForward={historyIndex < router.history.length - 1}
              canOpenPreviousSession={Boolean(previousSession)}
              canOpenNextSession={Boolean(nextSession)}
              zoomLevel={zoomLevel}
              onGoBack={() => router.history.back()}
              onGoForward={() => router.history.forward()}
              onNewConversation={startNewConversationRoute}
              onChooseProject={() => {
                showCurrentConversation()
                void chooseProject()
              }}
              onCloseConversation={startNewConversationRoute}
              onOpenPreviousSession={openPreviousSession}
              onOpenNextSession={openNextSession}
              onToggleSidebar={toggleSidebar}
              onTogglePanel={togglePanel}
              onOpenUtilityTool={openUtilityTool}
              onZoomIn={zoomIn}
              onZoomOut={zoomOut}
              onResetZoom={resetZoom}
              onMinimize={minimize}
              onToggleMaximize={toggleMaximize}
              onClose={close}
            />
            {selectedProjectOperationError ? (
              <div className="absolute inset-x-4 top-12 z-40 mx-auto w-full max-w-190">
                <ScopedOperationError error={selectedProjectOperationError} />
              </div>
            ) : null}
            <MainLayoutContext.Provider
              value={{
                conversationWorkspace,
                headerNewConversation: sidebarOpen ? undefined : () => beginSidebarConversation(),
                openFile: openMessageFile,
                startNewConversation: startNewConversationRoute,
                openSideChat: (sourceId, text) => {
                  if (sourceId !== activeSessionId) return
                  appendSideChatQuote(sourceId, text)
                  openUtilityTool("side-chat")
                },
              }}
            >
              {renderPage(
                <Sidebar
                  open={sidebarOpen}
                  archiveMode={sidebarArchiveMode}
                  onArchiveModeChange={setSidebarArchiveMode}
                  onNewConversation={beginSidebarConversation}
                  onOpenSearch={() => setSearchOpen(true)}
                  onOpenNotes={() => void navigate({ to: "/notes" })}
                  onOpenScheduled={() => void navigate({ to: "/scheduled" })}
                  onOpenPlugins={() => void navigate({ to: "/plugins" })}
                  workbenches={workbenches}
                  onOpenWorkbench={entry => void extensions?.open(entry)}
                  onOpenConversation={openConversationRoute}
                  onOpenSettings={() =>
                    void navigate({
                      to: "/settings/$section",
                      params: { section: defaultSettingsSection },
                    })
                  }
                />
              )}
              <BrowserPageLayer />
            </MainLayoutContext.Provider>
            <DesktopSearchDialog
              open={searchOpen}
              onOpenChange={setSearchOpen}
              onOpenConversation={(session, match) => openConversationRoute(session.id, match)}
              onNewConversation={startNewConversationRoute}
              onChooseProject={() => {
                showCurrentConversation()
                void chooseProject()
              }}
              onSearchFiles={() => openUtilityTool("files")}
              onOpenSettings={(section) =>
                void navigate({ to: "/settings/$section", params: { section } })
              }
            />
          </main>
        </MessageLinkOpening>
      </ImageViewerProvider>
    </WorkflowProvider>
  )
}
