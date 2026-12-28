import { openBackgroundBrowserTab } from "./background-browser-tab"
import type { ImageLeaveGuard } from "./use-image-leave-guard"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { GroupImperativeHandle, Layout, PanelImperativeHandle } from "react-resizable-panels"

import { beginPanelToggleTransition } from "../panel-toggle-transition"
import { holdChatImagePreview } from "@renderer/components/desktop/image-viewer/use-chat-image-preview"
import type { DesktopGitDiffScope, DesktopGitReviewRequest } from "@shared/git-types"
import type { UtilityToolRequest } from "./utility-panel-tabs"
import type {
  AttachmentSource,
  ImageGallery,
  ImageOpenRequest,
  ImageSource,
} from "@renderer/components/desktop/image-viewer/image-source"
import {
  moveUtilityPanelScope,
  patchUtilityPanelViewState,
  readUtilityPanelViewState,
  readUtilityPanelViewStates,
  writeUtilityPanelViewStates,
} from "./utility-panel-repository"
import {
  shouldMoveDraftPanelToSession,
  utilityPanelScopeId,
  type UtilityPanelViewState,
  type UtilityPanelViewStates,
} from "./utility-panel-state"

type ScopedFileRequest = {
  id: number
  scopeId: string
  path: string
  line?: number
  localDirectory?: { id: string }
  attachment?: AttachmentSource
}

type ScopedTerminalRequest = {
  id: number
  scopeId: string
  terminalId: string
}

type ScopedToolRequest = {
  id: number
  scopeId: string
  tool: UtilityToolRequest
  taskId?: string
  url?: string
}

type ScopedReviewRequest = DesktopGitReviewRequest & {
  scopeId: string
}

type UseUtilityPanelControllerOptions = {
  activeSessionId: string | null
  selectedProjectId: string | null
  localDirectory?: { id: string }
  sessionIds: string[]
  defaultLayout: Layout
  collapsedLayout: Layout
  conversationPanelRef: RefObject<PanelImperativeHandle | null>
  utilityPanelRef: RefObject<PanelImperativeHandle | null>
  workspaceGroupRef: RefObject<GroupImperativeHandle | null>
  groupElementRef: RefObject<HTMLDivElement | null>
  onCollapseSidebar: () => void
  beforeCollapseRef?: RefObject<ImageLeaveGuard | null>
}

export type UtilityPanelController = {
  scopeId: string
  instanceKey: string
  open: boolean
  maximized: boolean
  visibleLayout: Layout
  fileOpenRequest: Omit<ScopedFileRequest, "scopeId"> | null
  terminalOpenRequest: Omit<ScopedTerminalRequest, "scopeId"> | null
  toolOpenRequest: Omit<ScopedToolRequest, "scopeId"> | null
  reviewOpenRequest: Omit<ScopedReviewRequest, "scopeId"> | null
  imageOpenRequest: ImageOpenRequest | null
  restore: (previousLayout?: Layout | null) => void
  collapse: () => void
  toggle: () => void
  toggleMaximized: () => void
  openFile: (path: string | AttachmentSource, line?: number, sessionId?: string) => void
  openBrowser: (url: string) => void
  openImage: (source: ImageSource, gallery?: ImageGallery, expectedPanelScopeId?: string) => void
  openReview: (path?: string, scope?: DesktopGitDiffScope, rootPath?: string) => void
  openTerminal: (terminalId: string) => void
  openAgentBrowser: (sessionId: string, mounted: boolean) => void
  openTool: (tool: UtilityToolRequest, taskId?: string) => void
  handleLayoutChanged: (layout: Layout) => void
  handlePanelResize: (sizeInPixels: number) => void
}

// Keep IDs alive for as long as the module-scoped utility runtime remembers them.
let toolRequestSequence = 0

function isOpenLayout(layout: Layout | null | undefined): layout is Layout {
  return Number(layout?.conversation) > 5 && Number(layout?.utility) > 5
}

export function useUtilityPanelController({
  activeSessionId,
  selectedProjectId,
  localDirectory,
  sessionIds,
  defaultLayout,
  collapsedLayout,
  conversationPanelRef,
  utilityPanelRef,
  workspaceGroupRef,
  groupElementRef,
  onCollapseSidebar,
  beforeCollapseRef,
}: UseUtilityPanelControllerOptions): UtilityPanelController {
  const [fileRequest, setFileRequest] = useState<ScopedFileRequest | null>(null)
  const [toolRequest, setToolRequest] = useState<ScopedToolRequest | null>(null)
  const sessionScope = utilityPanelScopeId(activeSessionId, selectedProjectId)
  const localScope = utilityPanelScopeId(null, selectedProjectId)
  const sessionFileRequested = activeSessionId && fileRequest?.scopeId === sessionScope &&
    fileRequest.localDirectory === localDirectory
  const scopeId = localDirectory && !sessionFileRequested ? localScope : sessionScope
  const [initialState] = useState(() => {
    const states = readUtilityPanelViewStates()
    return { states, view: readUtilityPanelViewState(states, scopeId) }
  })
  const panelStatesRef = useRef<UtilityPanelViewStates>(initialState.states)
  const activeScopeIdRef = useRef(scopeId)
  const pendingOpenScopeRef = useRef<string | null>(null)
  const previousActiveSessionIdRef = useRef(activeSessionId)
  const knownSessionIdsRef = useRef(new Set(sessionIds))
  const previousLayoutRef = useRef<Layout | null>(null)
  const lastOpenLayoutRef = useRef<Layout | null>(initialState.view.layout)
  const [instanceRevision, setInstanceRevision] = useState(0)
  const [stateScopeId, setStateScopeId] = useState(scopeId)
  const [open, setOpen] = useState(initialState.view.open)
  const [maximized, setMaximized] = useState(initialState.view.maximized)
  const [layout, setLayout] = useState<Layout | null>(initialState.view.layout)
  const [terminalRequest, setTerminalRequest] = useState<ScopedTerminalRequest | null>(null)
  const [reviewRequest, setReviewRequest] = useState<ScopedReviewRequest | null>(null)
  const [imageRequest, setImageRequest] = useState<(ImageOpenRequest & { scopeId: string }) | null>(
    null
  )
  useEffect(() => {
    if (!imageRequest || imageRequest.scopeId !== scopeId) {
      imageRequest?.releasePreview?.()
      return
    }
    return imageRequest.releasePreview
  }, [imageRequest, scopeId])

  const toggleTransitionCancelRef = useRef<(() => void) | null>(null)
  const deferredLayoutRef = useRef<{ scopeId: string; layout: Layout } | null>(null)
  const layoutFrameRef = useRef<number | null>(null)
  const cancelDeferredLayout = useCallback(() => {
    if (layoutFrameRef.current !== null) window.cancelAnimationFrame(layoutFrameRef.current)
    layoutFrameRef.current = null
    deferredLayoutRef.current = null
  }, [])
  const maximizedRef = useRef(maximized)
  // Set when a scope switch changes the maximized value, so the maximize effect
  // applies the stored layout without animating. Assumes a user maximize and a
  // scope switch are not batched into one render (the UI does not do this).
  const skipMaximizeTransitionRef = useRef(false)
  const appliedMaximizedRef = useRef(maximized)

  const runAnimatedLayoutChange = useCallback(
    (apply: () => void): void => {
      toggleTransitionCancelRef.current?.()
      toggleTransitionCancelRef.current = beginPanelToggleTransition(groupElementRef.current)
      apply()
    },
    [groupElementRef]
  )

  useEffect(
    () => () => {
      toggleTransitionCancelRef.current?.()
      toggleTransitionCancelRef.current = null
      cancelDeferredLayout()
    },
    [cancelDeferredLayout]
  )

  if (lastOpenLayoutRef.current === null) lastOpenLayoutRef.current = defaultLayout

  const persistActiveView = useCallback((patch: Partial<UtilityPanelViewState>): void => {
    const currentScopeId = activeScopeIdRef.current
    const nextStates = patchUtilityPanelViewState(panelStatesRef.current, currentScopeId, patch)
    panelStatesRef.current = nextStates
    writeUtilityPanelViewStates(nextStates)
  }, [])

  useEffect(() => {
    if (stateScopeId !== activeScopeIdRef.current) return
    persistActiveView({ open, maximized: open && maximized })
  }, [maximized, open, persistActiveView, stateScopeId])

  useLayoutEffect(() => {
    if (activeScopeIdRef.current === scopeId) return

    toggleTransitionCancelRef.current?.()
    toggleTransitionCancelRef.current = null
    cancelDeferredLayout()

    const previousScopeId = activeScopeIdRef.current
    const createdSessionFromDraft = shouldMoveDraftPanelToSession(
      previousActiveSessionIdRef.current,
      activeSessionId,
      knownSessionIdsRef.current
    )
    if (createdSessionFromDraft) {
      panelStatesRef.current = moveUtilityPanelScope(
        previousScopeId,
        scopeId,
        panelStatesRef.current
      )
      setInstanceRevision((current) => current + 1)
    }

    activeScopeIdRef.current = scopeId
    const storedView = readUtilityPanelViewState(panelStatesRef.current, scopeId)
    const nextView = pendingOpenScopeRef.current === scopeId ? { ...storedView, open: true } : storedView
    pendingOpenScopeRef.current = null
    const nextLayout = nextView.layout ?? defaultLayout
    lastOpenLayoutRef.current = nextLayout
    previousLayoutRef.current = null
    setStateScopeId(scopeId)
    setLayout(nextLayout)
    setOpen(nextView.open)
    skipMaximizeTransitionRef.current = nextView.maximized !== maximizedRef.current
    setMaximized(nextView.maximized)

    const frame = window.requestAnimationFrame(() => {
      const group = workspaceGroupRef.current
      if (nextView.maximized) {
        utilityPanelRef.current?.expand()
        conversationPanelRef.current?.collapse()
        group?.setLayout({ conversation: 0, utility: 100 })
        return
      }

      conversationPanelRef.current?.expand()
      if (nextView.open) {
        utilityPanelRef.current?.expand()
        group?.setLayout(nextLayout)
      } else {
        utilityPanelRef.current?.collapse()
        group?.setLayout(collapsedLayout)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [
    activeSessionId,
    cancelDeferredLayout,
    collapsedLayout,
    conversationPanelRef,
    defaultLayout,
    scopeId,
    utilityPanelRef,
    workspaceGroupRef,
  ])

  useEffect(() => {
    previousActiveSessionIdRef.current = activeSessionId
    knownSessionIdsRef.current = new Set(sessionIds)
  }, [activeSessionId, sessionIds])

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (groupElementRef.current?.hasAttribute("data-panel-animating")) return
      const utilitySize = utilityPanelRef.current?.getSize()
      if (!utilitySize) return
      setOpen((current) => {
        const nextOpen = utilitySize.inPixels > 1
        return current === nextOpen ? current : nextOpen
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [groupElementRef, utilityPanelRef])

  const restore = useCallback(
    (previousLayout?: Layout | null): void => {
      if (window.innerWidth < 1180) onCollapseSidebar()
      const group = workspaceGroupRef.current
      const panel = utilityPanelRef.current
      const nextLayout = isOpenLayout(previousLayout)
        ? previousLayout
        : (lastOpenLayoutRef.current ?? defaultLayout)
      if (panel?.isCollapsed() || previousLayout !== undefined) {
        runAnimatedLayoutChange(() => {
          panel?.expand()
          group?.setLayout(nextLayout)
        })
      }
      persistActiveView({ open: true })
      setOpen(true)
    },
    [
      defaultLayout,
      onCollapseSidebar,
      persistActiveView,
      runAnimatedLayoutChange,
      utilityPanelRef,
      workspaceGroupRef,
    ]
  )

  const collapse = useCallback((): boolean => {
    let committed = false
    const commit = () => {
      committed = true
      const currentLayout = workspaceGroupRef.current?.getLayout()
      if (isOpenLayout(currentLayout)) {
        lastOpenLayoutRef.current = currentLayout
        setLayout(currentLayout)
        persistActiveView({ layout: currentLayout })
      }
      previousLayoutRef.current = null
      persistActiveView({ open: false, maximized: false })
      setMaximized(false)
      setOpen(false)
      runAnimatedLayoutChange(() => {
        utilityPanelRef.current?.collapse()
      })
    }
    if (beforeCollapseRef?.current) beforeCollapseRef.current(commit)
    else commit()
    return committed
  }, [
    beforeCollapseRef,
    persistActiveView,
    runAnimatedLayoutChange,
    utilityPanelRef,
    workspaceGroupRef,
  ])

  const toggle = useCallback((): void => {
    const panel = utilityPanelRef.current
    if (!panel) {
      if (open) collapse()
      else restore()
      return
    }
    if (panel.isCollapsed()) restore()
    else collapse()
  }, [collapse, open, restore, utilityPanelRef])

  const toggleMaximized = useCallback((): void => {
    if (maximizedRef.current) {
      // 先保留目标比例，防止展开时的中间 resize 回调覆盖持久化记录。
      previousLayoutRef.current ??= lastOpenLayoutRef.current ?? defaultLayout
      maximizedRef.current = false
      persistActiveView({ maximized: false })
      setMaximized(false)
      return
    }

    const currentLayout = workspaceGroupRef.current?.getLayout()
    if (currentLayout?.conversation && currentLayout.utility) {
      previousLayoutRef.current = currentLayout
    }
    maximizedRef.current = true
    persistActiveView({ open: true, maximized: true })
    setOpen(true)
    setMaximized(true)
  }, [defaultLayout, persistActiveView, workspaceGroupRef])

  const openFile = useCallback(
    (file: string | AttachmentSource, line?: number, sessionId?: string): void => {
      const targetScope = sessionId ? utilityPanelScopeId(sessionId, null) : activeScopeIdRef.current
      if (targetScope === activeScopeIdRef.current) restore()
      else pendingOpenScopeRef.current = targetScope
      const target = typeof file === "string" ? { path: file } : { path: file.name, attachment: file }
      setFileRequest({ id: ++toolRequestSequence, scopeId: targetScope, ...target, line, localDirectory })
    },
    [localDirectory, restore]
  )

  const openImage = useCallback(
    (source: ImageSource, gallery?: ImageGallery, expectedPanelScopeId?: string): void => {
      if (expectedPanelScopeId && expectedPanelScopeId !== activeScopeIdRef.current) return
      restore()
      setImageRequest({
        id: ++toolRequestSequence,
        scopeId: activeScopeIdRef.current,
        source,
        gallery,
        releasePreview: holdChatImagePreview(source),
      })
    },
    [restore]
  )

  const openReview = useCallback(
    (path?: string, scope?: DesktopGitDiffScope, rootPath?: string): void => {
      restore()
      setReviewRequest({ id: Date.now(), scopeId: activeScopeIdRef.current, path, scope, rootPath })
    },
    [restore]
  )

  const openTerminal = useCallback(
    (terminalId: string): void => {
      restore()
      setTerminalRequest({ id: Date.now(), scopeId: activeScopeIdRef.current, terminalId })
    },
    [restore]
  )

  const openBrowser = useCallback(
    (url: string): void => {
      restore()
      setToolRequest({
        id: ++toolRequestSequence,
        scopeId: activeScopeIdRef.current,
        tool: "browser",
        url,
      })
    },
    [restore]
  )

  const openTool = useCallback(
    (tool: UtilityToolRequest, taskId?: string): void => {
      const openLocalFiles = tool === "files" && localDirectory
      const targetScope = openLocalFiles ? localScope : activeScopeIdRef.current
      if (targetScope === activeScopeIdRef.current) restore()
      else pendingOpenScopeRef.current = targetScope
      if (openLocalFiles) setFileRequest(null)
      setToolRequest({
        id: ++toolRequestSequence,
        scopeId: targetScope,
        tool,
        ...(tool === "agents" && taskId ? { taskId } : {}),
      })
    },
    [localDirectory, localScope, restore]
  )

  useEffect(() => {
    maximizedRef.current = maximized
  }, [maximized])

  useEffect(() => {
    const skip = skipMaximizeTransitionRef.current
    skipMaximizeTransitionRef.current = false
    // Only apply when the maximized value actually changed. This replaces a plain
    // mount guard so a StrictMode mount→cleanup→mount replay (which keeps refs) also
    // skips, without suppressing genuine toggles or scope switches.
    const changed = appliedMaximizedRef.current !== maximized
    appliedMaximizedRef.current = maximized
    if (skip) {
      toggleTransitionCancelRef.current?.()
      toggleTransitionCancelRef.current = null
      return
    }
    if (!changed) return

    const group = workspaceGroupRef.current
    if (!group) return

    runAnimatedLayoutChange(() => {
      window.requestAnimationFrame(() => {
        if (maximized) {
          if (utilityPanelRef.current?.isCollapsed()) {
            utilityPanelRef.current.expand()
          }
          conversationPanelRef.current?.collapse()
          group.setLayout({ conversation: 0, utility: 100 })
          return
        }

        conversationPanelRef.current?.expand()
        // 刷新或切换会话后没有本次最大化前的内存记录，回退到已保存的分栏比例。
        group.setLayout(previousLayoutRef.current ?? lastOpenLayoutRef.current ?? defaultLayout)
        previousLayoutRef.current = null
      })
    })
  }, [
    conversationPanelRef,
    defaultLayout,
    maximized,
    runAnimatedLayoutChange,
    utilityPanelRef,
    workspaceGroupRef,
  ])

  const openAgentBrowser = useCallback((sessionId: string, mounted: boolean) => {
    const target = utilityPanelScopeId(sessionId, null)
    if (mounted && target === activeScopeIdRef.current) {
      openTool("browser")
      return
    }
    openBackgroundBrowserTab(sessionId)
    const states = patchUtilityPanelViewState(panelStatesRef.current, target, { open: true })
    panelStatesRef.current = states
    writeUtilityPanelViewStates(states)
  }, [openTool])

  const handleLayoutChanged = useCallback(
    (nextLayout: Layout): void => {
      if (maximized || !isOpenLayout(nextLayout)) return
      lastOpenLayoutRef.current = nextLayout
      // 左侧开合也会改变本组宽度。分栏库继续实时布局，React 状态和存储只接收
      // 动画结束后的最终比例，避免每帧重建整个工作区并同步写 localStorage。
      if (groupElementRef.current?.closest("[data-panel-animating]")) {
        deferredLayoutRef.current = { scopeId: activeScopeIdRef.current, layout: nextLayout }
        if (layoutFrameRef.current === null) {
          const flush = () => {
            layoutFrameRef.current = null
            const pending = deferredLayoutRef.current
            if (!pending) return
            if (pending.scopeId !== activeScopeIdRef.current || maximizedRef.current) {
              deferredLayoutRef.current = null
              return
            }
            if (groupElementRef.current?.closest("[data-panel-animating]")) {
              layoutFrameRef.current = window.requestAnimationFrame(flush)
              return
            }
            deferredLayoutRef.current = null
            setLayout(pending.layout)
            persistActiveView({ layout: pending.layout })
          }
          layoutFrameRef.current = window.requestAnimationFrame(flush)
        }
        return
      }
      cancelDeferredLayout()
      setLayout(nextLayout)
      persistActiveView({ layout: nextLayout })
    },
    [cancelDeferredLayout, groupElementRef, maximized, persistActiveView]
  )

  const handlePanelResize = useCallback(
    (sizeInPixels: number): void => {
      // Widths during an explicit open/close are animation frames, not user intent.
      if (groupElementRef.current?.hasAttribute("data-panel-animating")) return
      const nextOpen = sizeInPixels > 1
      if (!nextOpen && open) {
        if (!collapse()) {
          // A drag already reduced the native panel to zero. Restore its width while saving.
          workspaceGroupRef.current?.setLayout(lastOpenLayoutRef.current ?? defaultLayout)
        }
      } else setOpen((current) => (current === nextOpen ? current : nextOpen))
    },
    [collapse, defaultLayout, groupElementRef, open, workspaceGroupRef]
  )

  return {
    scopeId,
    instanceKey: `${scopeId}:${instanceRevision}`,
    open,
    maximized,
    visibleLayout: layout ?? defaultLayout,
    fileOpenRequest: fileRequest?.scopeId === scopeId && fileRequest.localDirectory === localDirectory
      ? fileRequest
      : null,
    terminalOpenRequest: terminalRequest?.scopeId === scopeId ? terminalRequest : null,
    toolOpenRequest: toolRequest?.scopeId === scopeId ? toolRequest : null,
    reviewOpenRequest: reviewRequest?.scopeId === scopeId ? reviewRequest : null,
    imageOpenRequest: imageRequest?.scopeId === scopeId ? imageRequest : null,
    restore,
    collapse,
    toggle,
    toggleMaximized,
    openFile,
    openBrowser,
    openImage,
    openReview,
    openTerminal,
    openTool,
    openAgentBrowser,
    handleLayoutChanged,
    handlePanelResize,
  }
}
