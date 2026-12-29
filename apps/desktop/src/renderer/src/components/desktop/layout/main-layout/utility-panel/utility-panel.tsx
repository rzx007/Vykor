import {
  usePluginApps,
  usePluginAppPages,
} from "@renderer/components/desktop/shell/plugin-apps/provider"
import {
  PluginAppPanel,
  PluginAppCatalog,
  PluginAppCloseDialog,
} from "@renderer/components/desktop/shell/plugin-apps/panel"
import type * as React from "react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { SessionViewAnchor, useSessionViews } from "../../../shell/desktop-extensions/session-views"
import { useDesktopExtensions } from "../../../shell/desktop-extensions/context"

import type { BrowserToolTab } from "@renderer/components/desktop/tools/browser/browser-tool"
import { BrowserPageSlot, useRetainBrowserPages } from "@renderer/components/desktop/tools/browser/browser-page-layer"
import { patchUtilityPanelBrowserTab } from "./utility-panel-repository"
import type { UtilityToolRequest } from "./utility-panel-tabs"
import { FilesTool } from "@renderer/components/desktop/tools/files/files-tool"
import { SessionFiles } from "@renderer/components/desktop/tools/files/session-files"
import { AttachmentDocumentPanel } from "@renderer/components/desktop/conversation-page/message/attachments/attachment-document-panel"
import { toLocalFileUrl } from "@renderer/components/desktop/tools/browser/browser-navigation"
import { getFileIcon } from "@renderer/components/desktop/tools/files/file-icons"
import {
  mergeFileViewerTabs,
  type FileViewerTab,
} from "@renderer/components/desktop/tools/files/file-viewer"
import { SideChatPanel } from "@renderer/components/desktop/tools/side-chat/side-chat-panel"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@renderer/components/ui/alert-dialog"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import { Button } from "@renderer/components/ui/button"
import { ReviewTool } from "@renderer/components/desktop/tools/review/review-tool"
import type { DesktopGitReviewRequest } from "@shared/git-types"
import { TerminalTool } from "@renderer/components/desktop/tools/terminal/terminal-tool"
import { AgentsTool } from "@renderer/components/desktop/tools/agents/agents-tool"
import { WorkflowTool } from "@renderer/components/desktop/tools/workflows/workflow-tool"
import type {
  TerminalPanelCommand,
  TerminalSessionTabInfo,
} from "@renderer/components/desktop/tools/terminal/terminal-tool"
import { useActiveWorkspaceIsGit } from "@renderer/hooks/use-active-workspace-is-git"
import { cn } from "@renderer/lib/utils"
import {
  selectActiveSessionRecord,
  selectActiveWorkspaceProject,
  useDesktopSessionStore,
} from "@renderer/stores/desktop-session"
import { isAgentUsingBrowser, useAgentBrowserTab } from "@renderer/components/desktop/tools/browser/browser-agent-activity"
import { parseAttachmentDocumentPath, prepareFileOpenRequest, sessionFileOpenPath } from "./file-open-request"
import {
  readPersistedUtilityFileTabs,
  writePersistedUtilityFileTabs,
} from "./utility-panel-repository"
import { createBrowserTab, type PersistedFileTabsByScope } from "./utility-panel-state"
import { EmptyUtilityPanelState, UtilityPanelTabStrip } from "./utility-panel-tab-strip"
import {
  utilityToolMeta,
  utilityToolOrder,
  type UtilityTab,
  type UtilityTool,
} from "./utility-panel-tabs"
import { useUtilityPanelRuntime } from "./use-utility-panel-runtime"
import { useImageLeaveGuard, type ImageLeaveGuard } from "./use-image-leave-guard"
import { useUtilityPanelClose } from "./use-utility-panel-close"
import { ImageViewerPanel } from "@renderer/components/desktop/image-viewer/image-viewer-panel"
import {
  imagePreviewKey,
  imageSourceAccess,
  imageSourceKey,
  type AttachmentSource,
  type ImageOpenRequest,
} from "@renderer/components/desktop/image-viewer/image-source"

type UtilityPanelProps = {
  scopeId: string
  open: boolean
  maximized: boolean
  conversationSelected?: boolean
  onSelectConversation?: (selected: boolean) => void
  onToggleMaximized: () => void
  onClose: () => void
  beforeCollapseRef?: React.RefObject<ImageLeaveGuard | null>
  fileOpenRequest: { id: number; path: string; line?: number; attachment?: AttachmentSource } | null
  reviewOpenRequest: DesktopGitReviewRequest | null
  terminalOpenRequest: { id: number; terminalId: string } | null
  toolOpenRequest: { id: number; tool: UtilityToolRequest; taskId?: string; url?: string } | null
  imageOpenRequest?: ImageOpenRequest | null
  onOpenFile: (path: string, line?: number) => void
  onOpenReview: (
    path?: string,
    scope?: import("@shared/git-types").DesktopGitDiffScope,
    rootPath?: string
  ) => void
  onOpenTerminal: (terminalId: string) => void
  onOpenAgents?: (taskId: string) => void
}

const filesTabId = "files-tab"
const unavailableTerminalTabId = "terminal-tab:unavailable"

export function UtilityPanel({
  scopeId,
  open,
  maximized,
  conversationSelected = false,
  onSelectConversation,
  onToggleMaximized,
  onClose,
  beforeCollapseRef,
  fileOpenRequest,
  reviewOpenRequest,
  terminalOpenRequest,
  toolOpenRequest,
  imageOpenRequest,
  onOpenFile,
  onOpenReview,
  onOpenTerminal,
  onOpenAgents,
}: UtilityPanelProps): React.JSX.Element {
  const workflowAgentTasks = useDesktopSessionStore((state) => state.sessionView?.tasks)
  const pluginApps = usePluginApps()
  const extensions = useSessionViews()
  const catalog = useDesktopExtensions()?.snapshot
  const appPages = usePluginAppPages()
  const {
    state: {
      tabs,
      browserTabs,
      fileTabs,
      fileProjectPath,
      activeFilePath,
      loadingFilePath,
      activeTabId,
      terminalMounted,
      handledFileRequestId,
      handledToolRequestId,
      handledImageRequestId,
      handledTerminalRequestId,
      handledAppRequestId,
    },
    fileTabsRef,
    closeOrdinaryTabs,
    setTabs,
    setBrowserTabs,
    setFileTabs,
    setFileProjectPath,
    setActiveFilePath,
    setLoadingFilePath,
    setActiveTabId,
    setTerminalMounted,
    setHandledFileRequestId,
    setHandledToolRequestId,
    setHandledImageRequestId,
    setHandledTerminalRequestId,
    setHandledAppRequestId,
  } = useUtilityPanelRuntime(scopeId)
  useRetainBrowserPages(scopeId, browserTabs.map((tab) => tab.id), isConversationBusy)
  const [terminalCommands, setTerminalCommands] = useState<TerminalPanelCommand[]>([])
  const imageNavigationGuardRef = useRef<
    ((keyboard?: boolean) => boolean | Promise<boolean>) | null
  >(null)
  const latestImageRequest = useRef(imageOpenRequest)
  useLayoutEffect(() => {
    latestImageRequest.current = imageOpenRequest
    return () => { latestImageRequest.current = null }
  }, [imageOpenRequest])

  const leaveImage = useImageLeaveGuard(imageNavigationGuardRef, scopeId, activeTabId, open)
  useLayoutEffect(() => {
    if (!beforeCollapseRef) return
    beforeCollapseRef.current = leaveImage
    return () => {
      if (beforeCollapseRef.current === leaveImage) beforeCollapseRef.current = null
    }
  }, [beforeCollapseRef, leaveImage])

  useEffect(() => {
    if (!imageOpenRequest || handledImageRequestId === imageOpenRequest.id) return
    const timer = window.setTimeout(() => {
      leaveImage(() => {
        if (latestImageRequest.current !== imageOpenRequest) return
        setHandledImageRequestId(imageOpenRequest.id)
        const source = imageOpenRequest.source
        if (imageSourceAccess(source)?.isCurrent(source) === false) return
        const gallery = imageOpenRequest.gallery?.sources.some(
          (item) => imageSourceKey(item) === imageSourceKey(source)
        )
          ? imageOpenRequest.gallery
          : undefined
        const id = gallery ? `image-gallery:${gallery.id}`
          : source.kind === "tool-read" ? imagePreviewKey(source) : imageSourceKey(source)
        const imageTab: UtilityTab = {
          id,
          tool: "image",
          title: source.name,
          imageSource: source,
          ...(gallery ? { imageGallery: gallery } : {}),
        }
        setTabs((current) =>
          current.some((tab) => tab.id === id)
            ? current.map((tab) => (tab.id === id ? imageTab : tab))
            : [...current, imageTab]
        )
        setActiveTabId(id)
      }, () => {
        // Consume blocked requests; retries require another explicit open action.
        if (latestImageRequest.current === imageOpenRequest) setHandledImageRequestId(imageOpenRequest.id)
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [
    imageOpenRequest,
    handledImageRequestId,
    setTabs,
    setActiveTabId,
    setHandledImageRequestId,
    leaveImage,
  ])
  useEffect(() => {
    if (imageOpenRequest && handledImageRequestId === imageOpenRequest.id) {
      imageOpenRequest.releasePreview?.()
    }
  }, [imageOpenRequest, handledImageRequestId, activeTabId])
  const terminalCommandSequenceRef = useRef(0)
  const handledReviewRequestRef = useRef<number | null>(null)
  const [persistedFileTabs, setPersistedFileTabs] = useState<PersistedFileTabsByScope>(
    readPersistedUtilityFileTabs
  )
  const workspaceProject = useDesktopSessionStore(selectActiveWorkspaceProject)
  const conversationTitle = useDesktopSessionStore((state) => selectActiveSessionRecord(state)?.title)
  const sessionCwd = useDesktopSessionStore((state) => selectActiveSessionRecord(state)?.cwd)
  const inSession = scopeId.startsWith("session:")
  const [localFileScope, setLocalFileScope] = useState<string>()
  const showSessionFiles = inSession && localFileScope !== scopeId
  const selectedProjectPath = inSession && (!workspaceProject || workspaceProject.localOnly)
    ? sessionCwd
    : workspaceProject?.path
  const fileRequestRoot = inSession ? sessionCwd ?? selectedProjectPath : selectedProjectPath
  const fileRequestOwner = useRef<{ id: number; rootPath: string | undefined | null } | null>(null)
  const fileRequestMatchesRoot =
    fileRequestOwner.current?.id !== fileOpenRequest?.id ||
    fileRequestOwner.current?.rootPath === selectedProjectPath
  useLayoutEffect(() => {
    if (!fileOpenRequest) return
    if (fileRequestOwner.current?.id !== fileOpenRequest.id) {
      fileRequestOwner.current = { id: fileOpenRequest.id, rootPath: selectedProjectPath }
    } else if (fileRequestOwner.current.rootPath !== selectedProjectPath) {
      fileRequestOwner.current.rootPath = null
    }
  }, [fileOpenRequest, selectedProjectPath])
  const attachmentRequest = useMemo(
    (): AttachmentSource | undefined => {
      if (!fileOpenRequest) return
      if (fileOpenRequest.attachment) return fileOpenRequest.attachment
      const path = parseAttachmentDocumentPath(fileOpenRequest.path)
      return path ? { kind: "attachment", ...path } : undefined
    },
    [fileOpenRequest]
  )
  const sessionFilePath = showSessionFiles && fileOpenRequest && fileRequestMatchesRoot && !attachmentRequest
    ? sessionFileOpenPath(fileOpenRequest.path, sessionCwd)
    : undefined
  const preparedFileOpenRequest = useMemo(
    () => fileOpenRequest && fileRequestMatchesRoot && !attachmentRequest
      ? prepareFileOpenRequest(fileOpenRequest.path, selectedProjectPath, fileRequestRoot)
      : null,
    [fileOpenRequest, fileRequestMatchesRoot, selectedProjectPath, fileRequestRoot, attachmentRequest]
  )
  const resolvedFileOpenRequest = useMemo(
    () =>
      fileOpenRequest && preparedFileOpenRequest && !preparedFileOpenRequest.browserUrl
        ? { ...fileOpenRequest, path: preparedFileOpenRequest.openPath }
        : null,
    [fileOpenRequest, preparedFileOpenRequest]
  )
  const activeSessionId = useDesktopSessionStore((state) => state.activeSessionId)
  const activeWorkspaceIsGit = useActiveWorkspaceIsGit()
  const selectedProjectAvailable = workspaceProject?.available ?? false
  const availableTools =
    activeWorkspaceIsGit === true
      ? utilityToolOrder
      : utilityToolOrder.filter((tool) => tool !== "review")
  const savedFiles = persistedFileTabs[scopeId]
  const persistedFileState = selectedProjectPath && savedFiles?.rootPath === selectedProjectPath
    ? savedFiles
    : undefined
  const fileStateVisible = fileProjectPath === (selectedProjectPath ?? null)
  const visibleFileTabs = fileTabs.filter(
    (tab) => (tab.projectPath ?? null) === (selectedProjectPath ?? null)
  )
  const storedVisibleTabs = tabs.filter(
    (tab) =>
      (!tab.projectPath || tab.projectPath === selectedProjectPath) &&
      (activeWorkspaceIsGit === true || tab.tool !== "review")
  )
  const appTabs: UtilityTab[] = appPages
    .filter((page) => page.controller.state.source.sessionId === activeSessionId && page.controller.state.surface?.placement !== "conversation.view")
    .map((page) => ({ id: "plugin-app:" + page.id, tool: "plugin-app", title: page.title }))
  const extensionTabs: UtilityTab[] = (extensions?.views ?? [])
    .filter(view => view.sessionId === activeSessionId && view.entry.placement === "tools.panel")
    .map(view => ({ id: "desktop-extension:" + view.id, tool: "desktop-extension", title: view.entry.title }))
  useLayoutEffect(() => {
    const readTabs = tabs.filter(tab => tab.imageSource?.kind === "tool-read")
    if (!readTabs.length) return
    const closeExpired = () => {
      const expired = readTabs.filter(({ imageSource: source }) =>
        source?.kind === "tool-read" && !source.access.isCurrent(source)
      ).map(tab => tab.id)
      if (expired.length) closeOrdinaryTabs({
        type: "closeOrdinaryTabs", tabIds: expired, selectedProjectPath,
        appTabIds: [...appTabs, ...extensionTabs].map(tab => tab.id),
      })
    }
    const listeners = readTabs.map(({ imageSource: source }) =>
      source?.kind === "tool-read" ? source.access.subscribe(closeExpired) : undefined
    )
    closeExpired()
    return () => { for (const unsubscribe of listeners) unsubscribe?.() }
  }, [tabs, selectedProjectPath, appTabs, extensionTabs, closeOrdinaryTabs])
  const panelOptions = extensions?.sessionId === activeSessionId && catalog?.online ? catalog.entries
    .filter(entry => entry.placement === "tools.panel")
    .map(entry => ({ id: JSON.stringify([entry.pluginId, entry.id]), title: entry.title, open: () => leaveImage(() => extensions!.open(entry)) })) : []
  const visibleTabs = [...storedVisibleTabs, ...appTabs, ...extensionTabs]
  const visibleActiveFilePath =
    fileStateVisible || visibleTabs.some((tab) => tab.filePath === activeFilePath)
      ? activeFilePath
      : null
  const visibleLoadingFilePath =
    fileStateVisible || visibleTabs.some((tab) => tab.filePath === loadingFilePath)
      ? loadingFilePath
      : null
  // Background results may add a tab; a panel request selects the frame to show.
  const activeTab = visibleTabs.find((tab) => tab.id === activeTabId) ?? storedVisibleTabs[0]
  const agentUsingBrowser = useDesktopSessionStore((state) => isAgentUsingBrowser(state.sessionView, state.activeSessionId))
  const agentTabId = useAgentBrowserTab(agentUsingBrowser, activeTab?.tool === "browser" ? activeTab.id : undefined)
  const panelRequest = extensions?.panelRequest
  const handledExtensionRequest = useRef<typeof panelRequest>(null)
  useEffect(() => {
    if (!panelRequest || panelRequest === handledExtensionRequest.current || panelRequest.sessionId !== activeSessionId) return
    handledExtensionRequest.current = panelRequest
    leaveImage(() => setActiveTabId("desktop-extension:" + panelRequest.id))
  }, [activeSessionId, leaveImage, panelRequest, setActiveTabId])
  const retainedSource = activeTab?.imageSource ?? activeTab?.attachment
  const retainedImageSessionId = open && retainedSource
    ? imageSourceAccess(retainedSource)?.sessionId
    : undefined
  const appPanelRequest = pluginApps?.panelRequest
  useEffect(() => {
    if (
      !appPanelRequest ||
      appPanelRequest.sessionId !== activeSessionId ||
      appPanelRequest.sequence === handledAppRequestId
    )
      return
    setHandledAppRequestId(appPanelRequest.sequence)
    leaveImage(() => setActiveTabId("plugin-app:" + appPanelRequest.pageId))
  }, [
    appPanelRequest,
    activeSessionId,
    handledAppRequestId,
    setActiveTabId,
    setHandledAppRequestId,
    leaveImage,
  ])
  const activeApp =
    activeTab?.tool === "plugin-app"
      ? appPages.find((page) => "plugin-app:" + page.id === activeTab.id)
      : undefined
  const terminalCommand = terminalCommands[0] ?? null
  const pendingTerminalOpenRequest =
    terminalOpenRequest?.id !== handledTerminalRequestId ? terminalOpenRequest : null
  const pendingTerminal =
    Boolean(pendingTerminalOpenRequest) ||
    terminalCommands.some((command) => command.type === "ensure" || command.type === "create")

  useEffect(() => {
    if (!fileOpenRequest || handledFileRequestId === fileOpenRequest.id) return
    if (!attachmentRequest && (
      !preparedFileOpenRequest || preparedFileOpenRequest.placeholderPath || (!showSessionFiles && preparedFileOpenRequest.browserUrl)
    )) return
    const timer = window.setTimeout(() => {
      setHandledFileRequestId(fileOpenRequest.id)
      if (attachmentRequest) {
        if (attachmentRequest.access?.isCurrent(attachmentRequest) === false) return
        const id = `attachment:${JSON.stringify([attachmentRequest.access?.id, attachmentRequest.assetId])}`
        leaveImage(() => {
          setTabs((current) =>
            current.some((tab) => tab.id === id) ? current : [...current, {
              id, tool: "attachment", title: attachmentRequest.name,
              attachment: attachmentRequest,
            }]
          )
          setActiveTabId(id)
        })
        return
      }
      leaveImage(() =>
        setTabs((current) => {
          const existing = current.find((tab) => tab.id === filesTabId || (!showSessionFiles && tab.tool === "files"))
          if (existing) {
            setActiveTabId(existing.id)
            return current
          }
          setActiveTabId(filesTabId)
          return [...current, { id: filesTabId, tool: "files", title: utilityToolMeta.files.label }]
        })
      )
    }, 0)
    return () => window.clearTimeout(timer)
  }, [
    attachmentRequest,
    fileOpenRequest,
    showSessionFiles,
    handledFileRequestId,
    preparedFileOpenRequest,
    setActiveTabId,
    setHandledFileRequestId,
    setTabs,
    leaveImage,
  ])

  useEffect(() => {
    if (!pendingTerminalOpenRequest) return
    const timer = window.setTimeout(() => setTerminalMounted(true), 0)
    return () => window.clearTimeout(timer)
  }, [setTerminalMounted, pendingTerminalOpenRequest])

  useEffect(() => {
    if (activeWorkspaceIsGit !== true) return
    if (!reviewOpenRequest || handledReviewRequestRef.current === reviewOpenRequest.id) return
    handledReviewRequestRef.current = reviewOpenRequest.id
    const timer = window.setTimeout(() => {
      const id = toolTabId("review")
      leaveImage(() =>
        setTabs((current) => {
          const existing = current.find((tab) => tab.id === id)
          if (existing) {
            setActiveTabId(existing.id)
            return current
          }
          setActiveTabId(id)
          return [...current, { id, tool: "review", title: utilityToolMeta.review.label }]
        })
      )
    }, 0)
    return () => window.clearTimeout(timer)
  }, [reviewOpenRequest, activeWorkspaceIsGit, setActiveTabId, setTabs, leaveImage])

  useEffect(() => {
    if (activeWorkspaceIsGit === true) return
    const timer = window.setTimeout(() => {
      setTabs((current) => {
        if (!current.some((tab) => tab.tool === "review")) return current
        const nextTabs = current.filter((tab) => tab.tool !== "review")
        if (activeTabId === toolTabId("review")) setActiveTabId(nextTabs[0]?.id ?? "")
        return nextTabs
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [activeTabId, activeWorkspaceIsGit, setActiveTabId, setTabs])

  const openBrowserTab = useCallback(
    (url: string | null = null, title = "新标签页"): void => {
      const id = `browser-tab-${Date.now()}-${Math.random().toString(16).slice(2)}`
      const tab = createBrowserTab(id, url, title)
      setBrowserTabs((current) => [...current, tab])
      setTabs((current) => [...current, { id, tool: "browser", title: tab.title }])
      setActiveTabId(id)
    },
    [setActiveTabId, setBrowserTabs, setTabs]
  )

  useEffect(() => {
    if (
      showSessionFiles || !fileOpenRequest ||
      handledFileRequestId === fileOpenRequest.id ||
      !preparedFileOpenRequest?.browserUrl
    )
      return
    const { browserUrl, openPath } = preparedFileOpenRequest
    const timer = window.setTimeout(() => {
      setHandledFileRequestId(fileOpenRequest.id)
      leaveImage(() => openBrowserTab(browserUrl, openPath.split("/").pop()))
    }, 0)
    return () => window.clearTimeout(timer)
  }, [
    showSessionFiles,
    fileOpenRequest,
    handledFileRequestId,
    openBrowserTab,
    preparedFileOpenRequest,
    leaveImage,
    setHandledFileRequestId,
  ])

  const addTab = useCallback(
    (tool: UtilityTool): void => {
      if (tool === "terminal") {
        setTerminalMounted(true)
        if (!selectedProjectPath || !selectedProjectAvailable) {
          const id = unavailableTerminalTabId
          setTabs((current) =>
            current.some((tab) => tab.id === id)
              ? current
              : [...current, { id, tool, title: utilityToolMeta.terminal.label }]
          )
          setActiveTabId(id)
          return
        }
        setTerminalCommands((commands) => [
          ...commands,
          {
            id: ++terminalCommandSequenceRef.current,
            type: "create",
          },
        ])
        return
      }

      if (tool === "browser") {
        openBrowserTab()
        return
      }

      if (tool === "files") {
        setFileProjectPath(selectedProjectPath ?? null)
        setTabs((current) => {
          const emptyFilesTab = current.find((tab) => tab.id === filesTabId)
          if (emptyFilesTab) {
            setActiveTabId(emptyFilesTab.id)
            return current
          }
          const existingFileTab =
            current.find(
              (tab) =>
                tab.tool === "files" &&
                tab.filePath &&
                tab.filePath === activeFilePath &&
                tab.projectPath === selectedProjectPath
            ) ??
            current.find(
              (tab) =>
                tab.tool === "files" && tab.filePath && tab.projectPath === selectedProjectPath
            )
          if (existingFileTab) {
            setActiveTabId(existingFileTab.id)
            return current
          }
          setActiveTabId(filesTabId)
          return [...current, { id: filesTabId, tool, title: utilityToolMeta.files.label }]
        })
        return
      }

      const id = toolTabId(tool)
      setTabs((current) => {
        const existing = current.find((tab) => tab.id === id)
        if (existing) {
          setActiveTabId(existing.id)
          return current
        }
        setActiveTabId(id)
        return [...current, { id, tool, title: utilityToolMeta[tool].label }]
      })
    },
    [
      activeFilePath,
      openBrowserTab,
      selectedProjectAvailable,
      selectedProjectPath,
      setActiveTabId,
      setFileProjectPath,
      setTabs,
      setTerminalCommands,
      setTerminalMounted,
    ]
  )

  useEffect(() => {
    if (!toolOpenRequest || handledToolRequestId === toolOpenRequest.id) return
    const timer = window.setTimeout(() => {
      setHandledToolRequestId(toolOpenRequest.id)
      leaveImage(() => {
        if (toolOpenRequest.tool === "browser" && toolOpenRequest.url)
          openBrowserTab(toolOpenRequest.url)
        else addTab(toolOpenRequest.tool)
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [
    addTab,
    openBrowserTab,
    handledToolRequestId,
    setHandledToolRequestId,
    toolOpenRequest,
    leaveImage,
  ])

  function persistFileTabs(paths: string[], activePath: string | null): void {
    if (!selectedProjectPath) return
    setPersistedFileTabs((current) => {
      const nextState = { ...current }
      if (paths.length === 0) {
        delete nextState[scopeId]
      } else {
        nextState[scopeId] = {
          rootPath: selectedProjectPath,
          activePath,
          paths: paths.slice(0, 12),
        }
      }
      writePersistedUtilityFileTabs(nextState)
      return nextState
    })
  }

  const close = useUtilityPanelClose({
    scopeId,
    activeSessionId,
    selectedProjectPath,
    tabs,
    appTabIds: [...appTabs, ...extensionTabs].map((tab) => tab.id),
    closeExtension: id => extensions?.close(id.slice("desktop-extension:".length)),
    pluginApps,
    setFileTabs,
    closeOrdinaryTabs,
    persistFileTabs,
    beforeClose: (ids, preferred, commit, blocked) => {
      if (
        activeTab?.tool === "image" &&
        (ids.includes(activeTab.id) || (preferred && preferred !== activeTab.id))
      )
        leaveImage(commit, blocked)
      else commit()
    },
    closeTerminals: (terminalIds) =>
      setTerminalCommands((current) => [
        ...current,
        { id: ++terminalCommandSequenceRef.current, type: "close", terminalIds },
      ]),
  })
  // 以实际剩余标签为准，取消保存或销毁确认时保持原来的页面。
  const previousTabCount = useRef(visibleTabs.length)
  const panelRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const previous = previousTabCount.current
    previousTabCount.current = visibleTabs.length
    if (!open || pendingTerminal || previous <= visibleTabs.length) return
    if (visibleTabs.length === 0) {
      if (maximized) onSelectConversation?.(true)
      else onClose()
      const editor = document.getElementById("message-composer")
      requestAnimationFrame(() => {
        if (editor?.isConnected) editor.focus({ preventScroll: true })
      })
    } else if (document.activeElement === document.body) {
      panelRef.current?.querySelector<HTMLElement>('[data-tab][aria-pressed="true"]')?.focus()
    }
  }, [maximized, onClose, onSelectConversation, open, pendingTerminal, visibleTabs.length])

  const closeTabs = close.closeTabs
  const closeTab = (tabId: string): void => closeTabs([tabId])
  const fileCloseError = close.request?.phase === "files" ? close.request.error : null
  const sideChatCloseError = close.request?.phase === "side-chat" ? close.request.error : null
  const savingBeforeClose = close.request?.phase === "files" && close.request.busy
  const closingSideChat = close.request?.phase === "side-chat" && close.request.busy

  const selectTabNow = (tab: UtilityTab): void => {
    if (tab.tool === "files" && tab.filePath) setLocalFileScope(scopeId)
    setActiveTabId(tab.id)
    if (tab.filePath) {
      setActiveFilePath(tab.filePath)
      persistFileTabs(
        visibleFileTabs
          .filter((item) => item.preview.scope !== "extra-root")
          .map((item) => item.preview.path),
        visibleFileTabs.some(
          (item) => item.preview.path === tab.filePath && item.preview.scope !== "extra-root"
        )
          ? tab.filePath
          : null
      )
    }
  }

  const selectTab = (tab: UtilityTab): void => {
    onSelectConversation?.(false)
    if (tab.id === activeTab?.id) return
    leaveImage(() => selectTabNow(tab))
  }

  const startFileTab = (path: string): void => {
    const id = fileTabId(path, selectedProjectPath)
    setTabs((current) =>
      placeFileTab(current, {
        id,
        tool: "files",
        title: fileNameFromPath(path),
        filePath: path,
        fileIcon: getFileIcon(path),
        projectPath: selectedProjectPath,
      })
    )
    setFileProjectPath(selectedProjectPath ?? null)
    setActiveTabId(id)
    setActiveFilePath(path)
  }

  const upsertFileTab = (nextFileTab: FileViewerTab): void => {
    const nextProject = selectedProjectPath ?? null
    const id = fileTabId(nextFileTab.preview.path, selectedProjectPath)
    const nextTabs = mergeFileViewerTabs(fileTabsRef.current, nextFileTab, nextProject)
    fileTabsRef.current = nextTabs
    setFileProjectPath(nextProject)
    setFileTabs(nextTabs)
    setTabs((current) =>
      placeFileTab(current, {
        id,
        tool: "files",
        title: nextFileTab.preview.name,
        filePath: nextFileTab.preview.path,
        fileIcon: getFileIcon(nextFileTab.preview.path),
        fileType: nextFileTab.type,
        projectPath: selectedProjectPath,
      })
    )
    setActiveTabId(id)
    setActiveFilePath(nextFileTab.preview.path)
    persistFileTabs(
      nextTabs
        .filter(
          (tab) => (tab.projectPath ?? null) === nextProject && tab.preview.scope !== "extra-root"
        )
        .map((tab) => tab.preview.path),
      nextFileTab.preview.scope === "extra-root" ? null : nextFileTab.preview.path
    )
  }

  const updateBrowserTab = (tabId: string, patch: Partial<BrowserToolTab>): void => {
    setBrowserTabs((current) =>
      current.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab))
    )
    if (patch.title) {
      setTabs((current) =>
        current.map((tab) => (tab.id === tabId ? { ...tab, title: patch.title ?? tab.title } : tab))
      )
    }
  }

  const upsertTerminalTab = (session: TerminalSessionTabInfo, activate: boolean): void => {
    const id = terminalTabId(session.id)
    setTabs((current) => {
      if (current.some((tab) => tab.id === id)) {
        return current.map((tab) => (tab.id === id ? { ...tab, title: session.title } : tab))
      }
      return [
        ...current.filter((tab) => tab.id !== unavailableTerminalTabId),
        {
          id,
          tool: "terminal",
          title: session.title,
          terminalId: session.id,
          projectPath: selectedProjectPath,
        },
      ]
    })
    if (activate) leaveImage(() => setActiveTabId(id))
  }

  const removeTerminalTab = (terminalId: string): void => {
    const id = terminalTabId(terminalId)
    setTabs((current) => {
      if (!current.some((tab) => tab.id === id)) return current
      const nextTabs = current.filter((tab) => tab.id !== id)
      if (nextTabs.length === 0) {
        setActiveTabId("")
        return []
      }
      if (activeTabId === id) {
        const previousIndex = current.findIndex((tab) => tab.id === id)
        const nextActive = nextTabs[Math.max(0, previousIndex - 1)] ?? nextTabs[0]
        setActiveTabId(nextActive.id)
        if (nextActive.filePath) setActiveFilePath(nextActive.filePath)
      }
      return nextTabs
    })
  }

  const hydrateTerminalTabs = (sessions: TerminalSessionTabInfo[]): void => {
    setTabs((current) => {
      const others = current.filter(
        (tab) =>
          tab.tool !== "terminal" || (tab.projectPath && tab.projectPath !== selectedProjectPath)
      )
      const terminalTabs = sessions.map((session) => ({
        id: terminalTabId(session.id),
        tool: "terminal" as const,
        title: session.title,
        terminalId: session.id,
        projectPath: selectedProjectPath,
      }))
      return [...others.filter((tab) => tab.id !== unavailableTerminalTabId), ...terminalTabs]
    })
  }

  const handleActiveTerminalChange = (terminalId: string | null): void => {
    if (terminalId) leaveImage(() => setActiveTabId(terminalTabId(terminalId)))
  }

  const closeOtherTabs = (tab: UtilityTab): void => {
    if (activeTab?.tool !== "image") selectTabNow(tab)
    closeTabs(
      visibleTabs.filter((item) => item.id !== tab.id).map((item) => item.id),
      tab.id
    )
  }

  const closeTabsToRight = (tab: UtilityTab): void => {
    const index = visibleTabs.findIndex((item) => item.id === tab.id)
    if (index < 0) return
    if (activeTab?.tool !== "image") selectTabNow(tab)
    closeTabs(
      visibleTabs.slice(index + 1).map((item) => item.id),
      tab.id
    )
  }

  return (
    <aside
      ref={panelRef}
      onKeyDownCapture={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "w" &&
          !conversationSelected && activeTab?.filePath
        ) {
          event.preventDefault()
          event.stopPropagation()
          closeTab(activeTab.id)
        }
      }}
      aria-hidden={!open}
      className={cn(
        "h-full min-h-0 w-full overflow-hidden bg-conversation transition-opacity duration-150 ease-out",
        open ? "border-l opacity-100" : "pointer-events-none opacity-0"
      )}
    >
      <div className="flex h-full min-w-[320px] flex-col">
        <AlertDialog
          open={close.request?.phase === "files"}
          onOpenChange={(open) => {
            if (!open) close.cancel()
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>保存文件修改？</AlertDialogTitle>
              <AlertDialogDescription>关闭的文件包含未保存的修改。</AlertDialogDescription>
            </AlertDialogHeader>
            {fileCloseError ? (
              <p role="alert" className="text-xs text-destructive">
                {fileCloseError}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={savingBeforeClose}>取消</AlertDialogCancel>
              <Button
                variant="ghost"
                disabled={savingBeforeClose}
                onClick={() => void close.confirmFiles(false)}
              >
                不保存
              </Button>
              <Button disabled={savingBeforeClose} onClick={() => void close.confirmFiles(true)}>
                {savingBeforeClose ? "正在保存…" : "保存"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog
          open={close.request?.phase === "side-chat"}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) close.cancel()
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>关闭并销毁侧边聊天？</AlertDialogTitle>
              <AlertDialogDescription>
                将停止此临时聊天的运行，并清除消息和草稿，关闭后无法恢复。主聊天不受影响；附件、工作流和已保存的长期记忆仍保留。
              </AlertDialogDescription>
            </AlertDialogHeader>
            {sideChatCloseError ? (
              <Alert variant="destructive">
                <AlertDescription>{sideChatCloseError}</AlertDescription>
              </Alert>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={closingSideChat}>取消</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={closingSideChat}
                onClick={() => void close.confirmSideChat()}
              >
                {closingSideChat ? "正在销毁…" : "关闭并销毁"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <PluginAppCloseDialog
          open={close.request?.phase === "apps"}
          busy={!!close.request?.busy}
          error={close.request?.phase === "apps" ? close.request.error : undefined}
          onCancel={close.cancel}
          onConfirm={() => void close.confirmApp()}
        />
        <UtilityPanelTabStrip
          extensions={panelOptions}
          scopeId={scopeId}
          tabs={visibleTabs}
          browserTabs={browserTabs}
          agentTabId={agentTabId}
          activeTab={activeTab}
          availableTools={availableTools}
          maximized={maximized}
          conversationTitle={conversationTitle}
          conversationSelected={conversationSelected}
          onConversation={() => leaveImage(() => onSelectConversation?.(true))}
          onAdd={(tool) => leaveImage(() => {
            onSelectConversation?.(false)
            addTab(tool)
          })}
          onSelect={selectTab}
          onCloseTab={closeTab}
          onCloseOtherTabs={closeOtherTabs}
          onCloseTabsToRight={closeTabsToRight}
          onToggleMaximized={conversationSelected && !visibleTabs.length ? onClose : onToggleMaximized}
          onClosePanel={() => (beforeCollapseRef ? onClose() : leaveImage(onClose))}
        />
        {extensions?.openError?.placement === "tools.panel" && <p role="alert" className="px-3 py-2 text-xs text-destructive">{extensions.openError.message}</p>}

        <div inert={conversationSelected} className="relative min-h-0 flex-1 bg-conversation">
          {open && activeTab?.tool === "desktop-extension" && <SessionViewAnchor id={activeTab.id.slice("desktop-extension:".length)} />}
          {activeTab?.tool === "plugin-app" &&
            (activeTab.id.startsWith("plugin-app:") ? (
              activeApp && <PluginAppPanel key={activeApp.id} page={activeApp} visible={open} />
            ) : (
              <PluginAppCatalog
                sessionId={activeSessionId}
                onSelect={(id) => setActiveTabId("plugin-app:" + id)}
              />
            ))}
          {open && activeTab?.tool === "image" && activeTab.imageSource && (
            <ImageViewerPanel
              key={activeTab.id}
              source={activeTab.imageSource}
              scopeId={scopeId}
              gallery={activeTab.imageGallery}
              navigationGuardRef={imageNavigationGuardRef}
              onNavigate={(direction) => {
                if (!close.isCurrentContext()) return
                setTabs((current) =>
                  current.map((tab) => {
                    if (tab.id !== activeTab.id || !tab.imageGallery || !tab.imageSource) return tab
                    const index = tab.imageGallery.sources.findIndex(
                      (item) => imageSourceKey(item) === imageSourceKey(tab.imageSource!)
                    )
                    const source =
                      index < 0 ? undefined : tab.imageGallery.sources[index + direction]
                    return source ? { ...tab, imageSource: source, title: source.name } : tab
                  })
                )
              }}
            />
          )}
          {!activeTab && !pendingTerminal && (
            <EmptyUtilityPanelState
              extensions={panelOptions}
              availableTools={availableTools}
              onAdd={(tool) => leaveImage(() => addTab(tool))}
            />
          )}
          {browserTabs.map((tab) => (
            <BrowserPageSlot
              key={tab.id}
              tab={tab}
              scopeId={scopeId}
              agentOperating={tab.id === agentTabId}
              active={activeTab?.id === tab.id}
              visible={open && !conversationSelected && activeTab?.id === tab.id}
              onUpdate={(patch) => updateBrowserTab(tab.id, patch)}
              onDetachedUpdate={(patch) => patchUtilityPanelBrowserTab(scopeId, tab.id, patch)}
            />
          ))}
          {open && activeTab?.tool === "attachment" && activeTab.attachment && (
            <AttachmentDocumentPanel key={activeTab.id} source={activeTab.attachment} />
          )}
          {visibleTabs.some((tab) => tab.tool === "files") && <div className={cn("h-full min-h-0 flex-col", activeTab?.tool === "files" ? "flex" : "hidden")}>
            {inSession && <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1">
              <Button size="sm" variant={showSessionFiles ? "secondary" : "ghost"} onClick={() => setLocalFileScope(undefined)}>
                会话文件
              </Button>
              <Button size="sm" variant={showSessionFiles ? "ghost" : "secondary"} onClick={() => {
                setLocalFileScope(scopeId)
                if (showSessionFiles && preparedFileOpenRequest?.browserUrl && handledFileRequestId === fileOpenRequest?.id)
                  setHandledFileRequestId(null)
              }}>
                本机浏览
              </Button>
            </div>}
            <div className="min-h-0 flex-1">
            {showSessionFiles ? <>
              {fileOpenRequest && fileRequestMatchesRoot && !attachmentRequest && !sessionFilePath &&
                <p role="status" className="px-3 py-2 text-sm">此路径无法从会话工作区读取。若文件在本机，可以切换到「本机浏览」。</p>}
              <SessionFiles sessionID={scopeId.slice("session:".length)}
                requestedPath={sessionFilePath} />
            </> : <FilesTool
              key={selectedProjectPath}
              scopeId={scopeId}
              rootPath={selectedProjectPath}
              projectName={workspaceProject?.localOnly && inSession ? undefined : workspaceProject?.name}
              tabs={visibleFileTabs}
              activePath={visibleActiveFilePath}
              loadingPath={visibleLoadingFilePath}
              onActivePathChange={setActiveFilePath}
              onLoadingPathChange={setLoadingFilePath}
              onOpenFileStart={startFileTab}
              onFileOpened={upsertFileTab}
              onFileUpdated={(preview) => {
                if (!close.isCurrentContext()) return
                setFileTabs((current) =>
                  current.map((tab) =>
                    tab.projectPath === selectedProjectPath && tab.preview.path === preview.path
                      ? { ...tab, preview }
                      : tab
                  )
                )
              }}
              restoreActivePath={persistedFileState?.activePath ?? null}
              restorePaths={persistedFileState?.paths ?? []}
              openRequest={resolvedFileOpenRequest}
              onOpenWebDocument={(rootPath, path) =>
                openBrowserTab(
                  toLocalFileUrl(rootPath, path),
                  path.replace(/\\/g, "/").split("/").pop()
                )
              }
            />}
            </div>
          </div>}
          {terminalMounted && (
            <TerminalTool
              active={!conversationSelected && activeTab?.tool === "terminal"}
              activeTerminalId={activeTab?.terminalId ?? null}
              openRequest={pendingTerminalOpenRequest}
              onOpenRequestSettled={setHandledTerminalRequestId}
              command={terminalCommand}
              onSessionUpsert={upsertTerminalTab}
              onSessionRemove={removeTerminalTab}
              onSessionsHydrate={hydrateTerminalTabs}
              onActiveTerminalChange={handleActiveTerminalChange}
              onCommandSettled={(commandId) =>
                setTerminalCommands((current) =>
                  current.filter((command) => command.id !== commandId)
                )
              }
            />
          )}
          {activeTab?.tool === "review" && (
            <ReviewTool scopeId={scopeId} openRequest={reviewOpenRequest} />
          )}
          {activeSessionId && tabs.some((tab) => tab.tool === "side-chat") ? (
            <SideChatPanel
              key={`side-chat:${activeSessionId}`}
              sourceId={activeSessionId}
              active={open && !conversationSelected && activeTab?.tool === "side-chat"}
              retainedImageSessionId={retainedImageSessionId}
              focusRequest={toolOpenRequest?.tool === "side-chat" ? toolOpenRequest.id : undefined}
              onOpenFile={onOpenFile}
              canOpenReview={activeWorkspaceIsGit === true}
              onOpenReview={onOpenReview}
              onOpenTerminal={onOpenTerminal}
            />
          ) : null}
          {tabs.some((tab) => tab.tool === "agents") ? (
            <AgentsTool
              key={`agents:${activeSessionId ?? "no-session"}`}
              openRequest={toolOpenRequest?.tool === "agents" ? toolOpenRequest : null}
              active={open && !conversationSelected && activeTab?.tool === "agents"}
              retainedImageSessionId={retainedImageSessionId}
              onOpenFile={onOpenFile}
              canOpenReview={activeWorkspaceIsGit === true}
              onOpenReview={onOpenReview}
              onOpenTerminal={onOpenTerminal}
            />
          ) : null}
          {activeTab?.tool === "workflows" && open ? (
            <WorkflowTool
              active
              agentTasks={workflowAgentTasks}
              onOpenFile={onOpenFile}
              onOpenAgents={onOpenAgents ?? (() => addTab("agents"))}
              onOpenReview={(path, rootPath) => onOpenReview(path, "uncommitted", rootPath)}
            />
          ) : null}
        </div>
      </div>
    </aside>
  )
}

function fileTabId(path: string, projectPath?: string): string {
  return `file-tab:${projectPath ?? "no-project"}:${path}`
}

function placeFileTab(current: UtilityTab[], fileTab: UtilityTab): UtilityTab[] {
  const existingIndex = current.findIndex((tab) => tab.id === fileTab.id)
  if (existingIndex >= 0) {
    return current.map((tab, index) =>
      index === existingIndex
        ? {
            ...tab,
            title: fileTab.title,
            fileIcon: fileTab.fileIcon ?? tab.fileIcon,
            fileType: fileTab.fileType ?? tab.fileType,
            filePath: fileTab.filePath,
            projectPath: fileTab.projectPath,
          }
        : tab
    )
  }

  const emptyIndex = current.findIndex((tab) => tab.id === filesTabId)
  if (emptyIndex >= 0) {
    return current.map((tab, index) => (index === emptyIndex ? fileTab : tab))
  }

  return [...current, fileTab]
}

function toolTabId(tool: UtilityTool): string {
  return tool === "files" ? filesTabId : `${tool}-tab`
}

function terminalTabId(terminalId: string): string {
  return `terminal-tab:${terminalId}`
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

function isConversationBusy(scopeId: string): boolean {
  const sessionId = scopeId.replace(/^session:/, "")
  const state = useDesktopSessionStore.getState().activity.sessions[sessionId]?.executionState
  return state === "running" || state === "needs_input"
}
