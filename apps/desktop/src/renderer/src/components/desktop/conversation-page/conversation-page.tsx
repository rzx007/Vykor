import { AppendPromptContext, appendPrompt, historicalPrompt } from "./composer/composer-history"
import { ConversationFind } from "./transcript/conversation-find"
import { ComposerExtensions } from "../shell/desktop-extensions/composer-extensions"
import { ConversationExtensionTabs, SessionHeaderActions, TranscriptExtensionTarget } from "../shell/desktop-extensions/session-entries"
import { SessionViewAnchor, useSessionViews } from "../shell/desktop-extensions/session-views"
import { submitConversationDraft } from "./session/submit-conversation-draft"
import { pluginAppModelContexts } from "../shell/plugin-apps/plugin-app-model-context"
import { MoreHorizontal, PanelRight, SquarePen } from "lucide-react"
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useNavigate } from "@tanstack/react-router"

import { OpenWithSplitButton } from "@renderer/components/desktop/open-with"
import { MainLayoutContext } from "@renderer/components/desktop/layout/main-layout/main-layout-context"
import { SideChatSelectionActions } from "@renderer/components/desktop/tools/side-chat/side-chat-selection-actions"
import { useComputerAppPermissionId } from "@renderer/components/desktop/tools/computer/computer-interaction"
import {
  ConversationScroller as MessageScroller,
  ConversationScrollerButton as MessageScrollerButton,
  ConversationScrollerContent as MessageScrollerContent,
  ConversationScrollerProvider as MessageScrollerProvider,
  ConversationScrollerViewport as MessageScrollerViewport,
} from "./transcript/conversation-scroller"
import { Spinner } from "@renderer/components/ui/spinner"
import { MessagePluginCatalog } from "./message/blocks/plugin-mention-icon"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select"
import { cn } from "@renderer/lib/utils"
import {
  areDesktopAttachmentsSendable,
  disabledDesktopAttachmentSupport,
} from "@shared/attachment-types"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { usesDirectSessionRead } from "@renderer/stores/desktop-session/session-observation"
import {
  NEW_CONVERSATION_SCOPE,
  selectDraftAttachments,
  selectDraftDocument,
  sessionComposerScope,
} from "@renderer/stores/desktop-session/composer-draft-state"
import {
  composerDocument,
  selectComposerDocumentText,
  type ComposerDocument,
} from "@renderer/stores/desktop-session/composer-document"
import {
  selectActiveSessionOpening,
  selectActiveSessionRecord,
  selectActiveSessionComposerError,
  selectActiveSessionPermissionReplies,
  selectActiveSessionPromptSubmissions,
  selectActiveSessionQueuedPromptActions,
  selectActiveSessionSending,
  selectActiveSessionInterrupting,
  selectCommandCatalogCwd,
  selectNewConversationError,
  selectNewConversationSending,
  selectActiveWorkspaceProject,
} from "@renderer/stores/desktop-session/selectors"
import { Composer } from "./composer/composer"
import { pluginMentionsEnabled } from "./composer/plugin-mentions-feature"
import { GoalBanner } from "./composer/goal-banner"
import {
  emptyGoalComposer,
  selectGoalObjective,
} from "@renderer/stores/desktop-session/goal-actions"
import { followUpFeedback, PendingPromptQueue, queuedPrompts } from "./transcript/pending-prompt-queue"
import { mergeSessionOptimisticTranscript } from "./transcript/optimistic-transcript"
import type { ComposerPickerCommand } from "./composer/composer-picker"
import { toComposerCommands } from "./composer/composer-command-catalog"
import { toComposerSkills } from "./composer/composer-picker-model"
import { useComposerCatalog } from "./composer/use-composer-catalog"
import { ordinarySessionWrite } from "@renderer/stores/desktop-session/ordinary-operation"
import type { ComposerSkill } from "./composer/rich-prompt-input"
import { HeaderIconButton } from "./composer/controls"
import { resolveEffortTiers } from "./composer/effort-picker"
import { isSessionPinned } from "@renderer/stores/desktop-session/helpers"
import { NewConversationStart } from "./session/new-conversation-start"
import { PermissionStack } from "./message/blocks/permission-stack"
import { requiresPermissionReply } from "./message/blocks/permission-presentation"
import { ProjectInfoButton } from "./session/project-info-popover"
import { SessionSummaryPopover } from "./session/session-summary-popover"
import { SessionMoreMenu } from "./session/session-more-menu"
import { useSessionActionDialogs } from "./session/session-action-dialogs"
import { ScopedOperationError } from "./session/scoped-operation-errors"
import { ConversationTranscriptSkeletonOverlay } from "./transcript/conversation-transcript-skeleton"
import { ConversationPreviewRail } from "./transcript/conversation-preview-rail"
import { ConversationTranscript } from "./transcript/transcript"
import { readSessionHandoff } from "./message/blocks/session-handoff-card"
import { useShowReasoning } from "./shared/use-show-reasoning"
import { useTaskLocation } from "./session/use-task-location"
import { openConversationTextMenu } from "./shared/conversation-text-actions"
import type { AddToComposerEventDetail, ConversationPaneProps } from "./shared/types"
import { resolveScrollerAgentStatus } from "./transcript/scroller-agent-status"
import { resolveModelLabel, stopChatOnEscape } from "./shared/utils"
import { isDesktopObservableSession } from "./shared/session-observation"

function HeaderNewConversationButton(): React.JSX.Element | null {
  const start = useContext(MainLayoutContext)?.headerNewConversation
  return start ? (
    <HeaderIconButton label="新对话" onClick={start}>
      <SquarePen strokeWidth={1.75} />
    </HeaderIconButton>
  ) : null
}

function ConversationPane({
  panelOpen,
  searchTarget,
  onSearchTargetConsumed,
  onTogglePanel,
  onOpenFile,
  canOpenReview,
  onOpenReview,
  onOpenTerminal,
  onOpenApps,
  onOpenAgents,
}: ConversationPaneProps): React.JSX.Element {
  const [validation, setComposerValidationError] = useState<{ owner: string; message: string } | null>(null)
  const [statusOpen, setStatusOpen] = useState(false)
  const extensionViews = useSessionViews()
  const navigate = useNavigate()
  const messageViewportRef = useRef<HTMLDivElement>(null)
  const activeSessionId = useDesktopSessionStore((state) => state.activeSessionId)
  const sessionView = useDesktopSessionStore((state) => state.sessionView)
  const sessionReadAccess = useDesktopSessionStore((state) => state.sessionReadAccess)
  const openHandoffSession = useCallback(
    (sessionId: string) => navigate({ to: "/conversation/$sessionId", params: { sessionId } }),
    [navigate]
  )
  const handoffSource = readSessionHandoff(sessionView?.session.metadata.sessionHandoffSource)
  const handoffSourceTitle = useDesktopSessionStore((state) => {
    if (!handoffSource) return
    const source = state.sessions.find((session) => session.id === handoffSource.sessionId) ??
      state.archivedSessions.find((session) => session.id === handoffSource.sessionId)
    return source ? source.title.trim() || "原对话" : undefined
  })
  const sessionReadError = useDesktopSessionStore((state) => state.sessionReadError)
  const activeSession = useDesktopSessionStore(selectActiveSessionRecord)
  const conversationActivities = useDesktopSessionStore((state) => state.activity.sessions)
  const openingSession = useDesktopSessionStore(selectActiveSessionOpening)
  const activeSessionError = useDesktopSessionStore(selectActiveSessionComposerError)
  const newConversationError = useDesktopSessionStore(selectNewConversationError)
  const activeSessionSending = useDesktopSessionStore(selectActiveSessionSending)
  const interrupting = useDesktopSessionStore(selectActiveSessionInterrupting)
  const newConversationSending = useDesktopSessionStore(selectNewConversationSending)
  const models = useDesktopSessionStore((state) => state.models)
  const selectedModel = useDesktopSessionStore((state) => state.selectedModel)
  const selectedProvider = useDesktopSessionStore((state) => state.selectedProvider)
  const selectedPermissionMode = useDesktopSessionStore((state) => state.selectedPermissionMode)
  const newSessionPermissionMode = useDesktopSessionStore((state) => state.newSessionPermissionMode)
  const modeChangePending = useDesktopSessionStore((state) =>
    Boolean(state.pendingModeChanges[state.activeSessionId ?? "new"])
  )
  const selectedEffort = useDesktopSessionStore((state) => state.selectedEffort)
  const workspaceMode = useDesktopSessionStore((state) => state.workspaceMode)
  const selectedProject = useDesktopSessionStore((state) => state.selectedProject)
  const [taskLocation, setTaskLocation] = useTaskLocation(selectedProject?.id ?? null)
  const workspaceProject = useDesktopSessionStore(selectActiveWorkspaceProject)
  const selectedProjectGit = useDesktopSessionStore((state) => state.selectedProjectGit)
  const branch = useDesktopSessionStore((state) => state.branch)
  const branches = useDesktopSessionStore((state) => state.branches)
  const projects = useDesktopSessionStore((state) => state.projects)
  const sessions = useDesktopSessionStore((state) => state.sessions)
  const loadStatus = useDesktopSessionStore((state) => state.loadStatus)
  const modelCatalogStatus = useDesktopSessionStore((state) => state.modelCatalogStatus)
  const daemonStatus = useDesktopSessionStore((state) => state.daemonStatus)
  const initialize = useDesktopSessionStore((state) => state.initialize)
  const startSession = useDesktopSessionStore((state) => state.startSession)
  const submitGoal = useDesktopSessionStore((state) => state.submitGoal)
  const setGoalMode = useDesktopSessionStore((state) => state.setGoalMode)
  const setGoalAutoTurns = useDesktopSessionStore((state) => state.setGoalAutoTurns)
  const setGoalTokenBudget = useDesktopSessionStore((state) => state.setGoalTokenBudget)
  const refreshGoal = useDesktopSessionStore((state) => state.refreshGoal)
  const applyGoalAction = useDesktopSessionStore((state) => state.applyGoalAction)
  const dismissGoalError = useDesktopSessionStore((state) => state.dismissGoalError)
  const dismissGoalBanner = useDesktopSessionStore((state) => state.dismissGoalBanner)
  const sendMessage = useDesktopSessionStore((state) => state.sendMessage)
  const retryPromptSubmission = useDesktopSessionStore((state) => state.retryPromptSubmission)
  const dismissPromptSubmission = useDesktopSessionStore((state) => state.dismissPromptSubmission)
  const editLatestMessage = useDesktopSessionStore((state) => state.editLatestMessage)
  const promoteQueuedPrompt = useDesktopSessionStore((state) => state.promoteQueuedPrompt)
  const cancelQueuedPrompt = useDesktopSessionStore((state) => state.cancelQueuedPrompt)
  const queuedPromptActions = useDesktopSessionStore(selectActiveSessionQueuedPromptActions)
  const pendingPromptSubmissions = useDesktopSessionStore(selectActiveSessionPromptSubmissions)
  const permissionReplies = useDesktopSessionStore(selectActiveSessionPermissionReplies)
  const startConversationFrom = useDesktopSessionStore((state) => state.startConversationFrom)
  const togglePinSession = useDesktopSessionStore((state) => state.togglePinSession)
  const chooseProject = useDesktopSessionStore((state) => state.chooseProject)
  const selectProject = useDesktopSessionStore((state) => state.selectProject)
  const selectOutsideProject = useDesktopSessionStore((state) => state.selectOutsideProject)
  const checkoutBranch = useDesktopSessionStore((state) => state.checkoutBranch)
  const createAndCheckoutBranch = useDesktopSessionStore((state) => state.createAndCheckoutBranch)
  const selectModel = useDesktopSessionStore((state) => state.selectModel)
  const selectPermissionMode = useDesktopSessionStore((state) => state.selectPermissionMode)
  const selectEffort = useDesktopSessionStore((state) => state.selectEffort)
  const updateSessionModel = useDesktopSessionStore((state) => state.updateSessionModel)
  const updateSessionPermissionMode = useDesktopSessionStore(
    (state) => state.updateSessionPermissionMode
  )
  const updateSessionEffort = useDesktopSessionStore((state) => state.updateSessionEffort)
  const refreshContextUsage = useDesktopSessionStore((state) => state.refreshContextUsage)
  const resyncActiveSessionSnapshot = useDesktopSessionStore(
    (state) => state.resyncActiveSessionSnapshot
  )
  const resolveRunError = useCallback(
    async (action: "providers" | "input" | "refresh") => {
      if (action === "providers")
        await navigate({ to: "/settings/$section", params: { section: "providers" } })
      else if (action === "refresh") await resyncActiveSessionSnapshot({ throwOnError: true })
      else document.getElementById("message-composer")?.focus()
    },
    [navigate, resyncActiveSessionSnapshot]
  )
  const contextUsageSnapshot = useDesktopSessionStore((state) => state.contextUsageSnapshot)
  const interrupt = useDesktopSessionStore((state) => state.interrupt)
  const replyPermission = useDesktopSessionStore((state) => state.replyPermission)
  const setComposerDraftDocument = useDesktopSessionStore((state) => state.setComposerDraftDocument)
  const pickAttachmentFiles = useDesktopSessionStore((state) => state.pickAttachmentFiles)
  const addDroppedAttachments = useDesktopSessionStore((state) => state.addDroppedAttachments)
  const addPastedTextAttachment = useDesktopSessionStore((state) => state.addPastedTextAttachment)
  const cancelAttachment = useDesktopSessionStore((state) => state.cancelAttachment)
  const retryAttachment = useDesktopSessionStore((state) => state.retryAttachment)
  const removeAttachment = useDesktopSessionStore((state) => state.removeAttachment)
  const attachmentSupport = useDesktopSessionStore(
    (state) => state.attachmentSupport ?? disabledDesktopAttachmentSupport
  )
  const hasSession = activeSessionId !== null
  const composerScope = activeSessionId
    ? sessionComposerScope(activeSessionId)
    : NEW_CONVERSATION_SCOPE
  const errorOwner = activeSessionId ?? selectedProject?.id ?? NEW_CONVERSATION_SCOPE
  const composerValidationError = validation?.owner === errorOwner ? validation.message : null
  const draft = useDesktopSessionStore((state) => selectDraftDocument(state, composerScope))
  const attachments = useDesktopSessionStore((state) =>
    selectDraftAttachments(state, composerScope)
  )
  const attachmentPreparation = useDesktopSessionStore((state) => state.composerDraftsByScope[composerScope]?.attachmentPreparation)
  const draftText = selectComposerDocumentText(draft)
  const annotationCount = useDesktopSessionStore(state => state.composerDraftsByScope[composerScope]?.browserAnnotations?.length ?? 0)
  const goal = useDesktopSessionStore((state) =>
    activeSessionId ? state.goalsBySession[activeSessionId] : null
  )
  const goalComposer = useDesktopSessionStore(
    (state) => state.goalComposersByScope[composerScope] ?? emptyGoalComposer
  )
  const goalMode = goalComposer.mode
  const goalBusy = goalComposer.busy
  const changeGoalMode = useCallback(
    (active: boolean) => setGoalMode(composerScope, active),
    [composerScope, setGoalMode]
  )
  const setDraft = useCallback(
    (next: ComposerDocument): void => {
      setComposerValidationError(null)
      setComposerDraftDocument(composerScope, next)
    },
    [composerScope, setComposerDraftDocument]
  )
  const sending = goalBusy || (hasSession ? activeSessionSending : newConversationSending)
  const showReasoning = useShowReasoning()
  const archived = sessionView?.session.status === "archived"
  const sessionActions = useSessionActionDialogs()
  const beginFork = sessionActions.beginFork

  const submitDraft = async (delivery?: "queue" | "steer"): Promise<void> => {
    const content = selectComposerDocumentText(draft)
    if (useDesktopSessionStore.getState().composerDraftsByScope[composerScope]?.attachmentPreparation?.pending.length) return
    const ready = areDesktopAttachmentsSendable(attachments)
    return submitConversationDraft(
      {
        sessionId: activeSessionId,
        content,
        attachmentCount: attachments.length,
        annotationCount,
        ready,
        blocked: sending || interrupting || modeChangePending || Boolean(archived),
        goalMode,
      },
      async () => {
        setComposerValidationError(null)
        try {
          if (goalMode) {
            await submitGoal(composerScope)
            return
          }
          if (hasSession) {
            await sendMessage(content, {
              document: draft, attachments, delivery,
              ...(delivery === "steer" ? { expectedActiveRunId: activeRun?.id } : {}),
            })
          } else {
            await startSession(content, {
              document: draft,
              attachments,
              ...(taskLocation !== "default" ? { taskLocation } : {}),
            })
          }
        } catch (error) {
          const current = useDesktopSessionStore.getState()
          if (current.activeSessionId !== activeSessionId || current.selectedProject?.id !== selectedProject?.id) return
          const message = error instanceof Error ? error.message : String(error)
          // 已有消息上的重试入口或本次创建错误时，不重复弹出一条提示。
          if (activeSessionId && Object.values(current.sessionRuntimes[activeSessionId]?.pendingPromptSubmissions ?? {})
            .some(item => item.phase === "failed" && item.error === message)) return
          if (!activeSessionId && selectNewConversationError(current) === message) return
          setComposerValidationError({ owner: errorOwner, message })
        }
      }
    )
  }

  useEffect(() => {
    if (!activeSessionId) return
    void refreshGoal(activeSessionId)
    // Session events handle normal updates; recover a lost event while the view is open.
    const timer = window.setInterval(() => void refreshGoal(activeSessionId), 5_000)
    return () => window.clearInterval(timer)
  }, [activeSessionId, refreshGoal])

  const title = activeSession?.title.trim() || "新对话"
  const currentModel = sessionView?.session.model ?? selectedModel
  const modelLabel = resolveModelLabel(models, currentModel, selectedProvider)
  const running = Boolean(
    sessionView?.runs.some((run) => run.status === "pending" || run.status === "running") ||
    sessionView?.session.status === "running"
  )
  const activeRun = sessionView?.runs.find((run) => run.status === "running")
  const goalUserWorkPending =
    activeSessionSending ||
    Boolean(
      sessionView?.runs.some(
        (run) =>
          (run.status === "pending" || run.status === "running") &&
          (!run.metadata.goalRunKind || run.metadata.goalRunKind === "user")
      )
    )
  const pendingPrompts = queuedPrompts(sessionView, queuedPromptActions)
  const approvalView = sessionView?.session.id === activeSessionId && !archived ? sessionView : null
  const approvalSessionId = approvalView?.session.id
  const computerPermissionId = useComputerAppPermissionId(approvalSessionId)
  const pendingPermissions = approvalView?.permissions.filter(requiresPermissionReply) ?? []
  const pendingPermissionCount = pendingPermissions.length + (computerPermissionId ? 1 : 0)
  const localPromptSubmissions = Object.values(pendingPromptSubmissions)
    .filter((submission) => submission.sessionId === activeSessionId)
    .sort((left, right) => left.createdAt - right.createdAt)
  const transcript = mergeSessionOptimisticTranscript(
    sessionView,
    localPromptSubmissions,
    queuedPromptActions
  )
  const appendToDraft = useCallback((prompt: ComposerDocument) => {
    const state = useDesktopSessionStore.getState()
    if (!activeSessionId || state.activeSessionId !== activeSessionId || archived || sending) return
    setDraft(appendPrompt(selectDraftDocument(state, composerScope), prompt))
    const editor = document.getElementById("message-composer")
    requestAnimationFrame(() => editor?.focus())
  }, [activeSessionId, archived, composerScope, sending, setDraft])

  const recallLastPrompt = (): boolean => {
    if (!sessionView || sessionView.session.id !== activeSessionId || openingSession) return false
    const last = sessionView.messages.findLast((message) => message.role === "user")
    if (!last) return false
    const prompt = historicalPrompt(
      sessionView.parts.filter((part) => part.messageId === last.id),
      sessionView.inputs?.find((input) => input.id === last.inputId)?.items
    )
    if (!prompt.items.length) return false
    appendToDraft(prompt)
    return true
  }

  const scrollerAgentStatus = resolveScrollerAgentStatus({
    running,
    parts: sessionView?.parts ?? [],
    messages: sessionView?.messages,
    runs: sessionView?.runs,
    pendingPermissionCount,
    agentTaskRunning: sessionView?.tasks.some(
      (task) => task.type === "agent" && (task.status === "pending" || task.status === "running")
    ),
  })
  const commandCwd = useDesktopSessionStore(selectCommandCatalogCwd)
  const catalogSessionId = sessionView?.session.id === activeSessionId ? sessionView?.session.id : undefined
  const composerCatalog = useComposerCatalog(
    commandCwd,
    loadStatus === "ready" && (!activeSessionId || catalogSessionId !== undefined),
    catalogSessionId,
    undefined,
    sessionView?.parts
  )
  const commandCatalog = composerCatalog?.commands ?? []
  const skillCommands: ComposerSkill[] = toComposerSkills(commandCatalog)
  const applicationCommands = toComposerCommands(commandCatalog, {
    hasSession: Boolean(activeSessionId && sessionView?.session.id === activeSessionId),
    running,
    canOpenReview,
    pinned: Boolean(activeSession && isSessionPinned(activeSession)),
    hasModels: models.length > 0,
    hasEffortTiers: resolveEffortTiers(models, currentModel, selectedProvider).length > 0,
  })
  const pluginCatalog = pluginMentionsEnabled ? (composerCatalog?.plugins ?? []) : []
  const catalogError = /(?:^|\s)[/@]\S*$/.test(draftText) ? composerCatalog?.error ?? null : null
  const appContextEntries = useSyncExternalStore(
    pluginAppModelContexts.subscribe,
    pluginAppModelContexts.snapshot,
    pluginAppModelContexts.serverSnapshot
  )
  const canSubmit =
    areDesktopAttachmentsSendable(attachments) &&
    Boolean(
      draftText.trim() ||
      attachments.length > 0 ||
      (!goalMode && annotationCount > 0) ||
      appContextEntries.some((entry) => entry.source.sessionId === activeSessionId)
    )

  const pasteAttachments = (files: readonly File[]): Promise<void> => {
    return useDesktopSessionStore.getState().addClipboardFiles(composerScope, files)
  }

  const pasteTextAttachment = (text: string): Promise<void> => {
    return addPastedTextAttachment(composerScope, text)
  }

  const copyAssistantMessage = useCallback(async (content: string): Promise<void> => {
    await window.desktop.clipboard.writeText(content)
  }, [])

  const forkFromAssistantMessage = useCallback(
    (messageId: string): void => {
      if (!activeSessionId || archived || running) return
      const session = useDesktopSessionStore.getState().sessionView?.session
      if (session?.id === activeSessionId) beginFork(session, messageId)
    },
    [activeSessionId, archived, running, beginFork]
  )

  const editLatestUserMessage = useCallback(
    async (sourceMessageId: string, document: ComposerDocument): Promise<void> => {
      if (archived || running || modeChangePending) return
      await editLatestMessage(sourceMessageId, selectComposerDocumentText(document), document)
    },
    [archived, running, modeChangePending, editLatestMessage]
  )

  useEffect(() => {
    const handleAddToComposer = (event: Event): void => {
      const detail = (event as CustomEvent<AddToComposerEventDetail>).detail
      if (!detail?.text) return
      if (detail.sessionId && detail.sessionId !== activeSessionId) return
      setDraft(composerDocument([...draft.items, { type: "text", text: detail.text }]))
      window.requestAnimationFrame(() => {
        const composer = document.querySelector<HTMLTextAreaElement>(
          "#message-composer, #new-conversation-composer"
        )
        composer?.focus()
      })
    }

    window.addEventListener("desktop:add-to-composer", handleAddToComposer)
    return () => window.removeEventListener("desktop:add-to-composer", handleAddToComposer)
  }, [activeSessionId, draft.items, setDraft])

  const executeComposerCommand = useCallback(
    async (command: ComposerPickerCommand): Promise<void> => {
      if (command.id === "compact") {
        if (!activeSessionId || !sessionReadAccess || running) throw new Error("当前会话无法压缩。")
        await ordinarySessionWrite(activeSessionId, "session.compact", { access: sessionReadAccess },
          (connection, target, options) => connection.compact(target, options))
        if (sessionReadAccess.signal.aborted) return
        await resyncActiveSessionSnapshot()
        void refreshContextUsage({ refresh: true })
        return
      }
      if (command.id === "status") {
        setStatusOpen(true)
        return
      }
      if (command.id === "goal") {
        changeGoalMode(true)
        return
      }
      if (command.id === "skills") {
        await navigate({ to: "/plugins" })
        return
      }
      if (command.id === "diff") {
        if (!canOpenReview) throw new Error("当前目录无法查看 Git 变更。")
        onOpenReview(undefined, "uncommitted")
        return
      }
      if (!activeSession) throw new Error("请先打开聊天。")
      if (command.id === "new") {
        await startConversationFrom(activeSession)
        if (!useDesktopSessionStore.getState().activeSessionId) await navigate({ to: "/" })
        return
      }
      if (command.id === "pin") {
        await togglePinSession(activeSession.id)
        return
      }
      if (command.id === "rename") {
        sessionActions.beginRename(activeSession)
        return
      }
      if (command.id === "fork") {
        if (running) throw new Error("请等待当前任务结束后再创建聊天分支。")
        beginFork(activeSession)
        return
      }
      throw new Error(`暂不支持 /${command.id}。`)
    },
    [
      activeSessionId,
      changeGoalMode,
      navigate,
      refreshContextUsage,
      resyncActiveSessionSnapshot,
      sessionReadAccess,
      running,
      activeSession,
      canOpenReview,
      onOpenReview,
      startConversationFrom,
      togglePinSession,
      sessionActions,
      beginFork,
    ]
  )

  return (
    <MessagePluginCatalog.Provider value={pluginCatalog}>
      <section
        className="conversation-surface flex h-full min-w-0 flex-1 flex-col overflow-x-hidden bg-conversation"
        onKeyDown={(event) => {
          if (
            activeRun && activeSessionId && sessionView?.session.id === activeSessionId &&
            !archived && !interrupting
          ) {
            stopChatOnEscape(event, () =>
              void interrupt({ sessionId: activeSessionId, view: sessionView, access: sessionReadAccess })
            )
          }
        }}
      >
        {hasSession ? (
          <header className="flex h-12 shrink-0 items-center border-b bg-background px-3 has-[+.conversation-tabs]:h-10 has-[+.conversation-tabs]:border-b-0">
            <div className="flex min-w-0 items-center gap-2">
              <HeaderNewConversationButton />
              <ProjectInfoButton
                selectedProject={selectedProject}
                projects={projects}
                cwd={activeSession?.cwd ?? null}
                sessions={sessions}
              />
              <h1 className="text-base truncate font-semibold" title={title}>{title}</h1>
              {sessionView?.syncStatus === "reconnecting" ? (
                <span className="text-ui-caption flex shrink-0 items-center gap-1 text-ui-muted">
                  <Spinner className="size-3" />
                  正在重连
                </span>
              ) : null}
              {sessionReadError && <span role="status" title={sessionReadError} className="truncate text-ui-caption text-ui-muted">
                会话读取暂不可用。{sessionReadError}
              </span>}
              {sessionView ? (
                <SessionMoreMenu
                  session={sessionView.session}
                  archived={archived}
                  onRename={() => sessionActions.beginRename(sessionView.session)}
                  onArchive={() => sessionActions.beginArchive(sessionView.session)}
                  onDelete={() => sessionActions.beginDelete(sessionView.session)}
                  onFork={() => beginFork(sessionView.session)}
                />
              ) : (
                <HeaderIconButton label="更多操作">
                  <MoreHorizontal />
                </HeaderIconButton>
              )}
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-2">
              <SessionHeaderActions />
              <OpenWithSplitButton folderPath={sessionView?.session.cwd ?? selectedProject?.path} />
              <SessionSummaryPopover
                onOpenApps={onOpenApps}
                onOpenTerminal={onOpenTerminal}
                view={sessionView?.session.id === activeSessionId ? sessionView : null}
                workspace={workspaceProject}
                canOpenReview={canOpenReview}
                onOpenReview={onOpenReview}
                onOpenAgents={onOpenAgents}
                onOpenFile={onOpenFile}
                onPickFiles={
                  attachmentSupport.interactionEnabled && !archived
                    ? () => pickAttachmentFiles(composerScope)
                    : undefined
                }
              />
              {!panelOpen && (
                <HeaderIconButton label="展开工具面板" onClick={onTogglePanel}>
                  <PanelRight strokeWidth={1.75} />
                </HeaderIconButton>
              )}
            </div>
          </header>
        ) : null}

        {!hasSession ? (
          <NewConversationStart
            key={composerScope}
            draft={draft}
            sending={sending}
            loadStatus={loadStatus}
            modelCatalogStatus={modelCatalogStatus}
            daemonStatus={daemonStatus}
            projects={projects}
            selectedProject={selectedProject}
            workspaceMode={workspaceMode}
            selectedProjectGit={selectedProjectGit}
            branch={branch}
            branches={branches}
            models={models}
            selectedModel={selectedModel}
            selectedProvider={selectedProvider}
            selectedPermissionMode={newSessionPermissionMode ?? composerCatalog?.approvalMode ?? selectedPermissionMode}
            modeChangePending={modeChangePending}
            effort={selectedEffort}
            operationError={composerValidationError ?? newConversationError ?? catalogError}
            goalError={goalComposer.error}
            onDismissGoalError={() => dismissGoalError(composerScope)}
            goalMode={goalMode}
            onGoalModeChange={changeGoalMode}
            goalAutoTurns={goalComposer.maxAutoTurns}
            onGoalAutoTurnsChange={(count) => setGoalAutoTurns(composerScope, count)}
            goalTokenBudget={goalComposer.tokenBudget}
            onGoalTokenBudgetChange={(value) => setGoalTokenBudget(composerScope, value)}
            commands={applicationCommands}
            onCommand={executeComposerCommand}
            skills={skillCommands}
            plugins={pluginCatalog}
            pluginMentionsEnabled={pluginMentionsEnabled}
            attachments={attachments}
            attachmentPreparation={attachmentPreparation}
            attachmentInteractionEnabled={attachmentSupport.interactionEnabled}
            panelOpen={panelOpen}
            onDraftChange={setDraft}
            onSubmit={(delivery) => void submitDraft(delivery)}
            onPickFiles={() => pickAttachmentFiles(composerScope)}
            onDropFiles={(files) => addDroppedAttachments(composerScope, files)}
            onPasteFiles={(files) => pasteAttachments(files)}
            onPasteTextAttachment={pasteTextAttachment}
            onCancelAttachment={(draftId) => cancelAttachment(composerScope, draftId)}
            onRetryAttachment={(draftId) => retryAttachment(composerScope, draftId)}
            onRemoveAttachment={(draftId) => {
              setComposerValidationError(null)
              return removeAttachment(composerScope, draftId)
            }}
            onChooseProject={() => void chooseProject()}
            onSelectProject={(project) => void selectProject(project)}
            onSelectOutsideProject={selectOutsideProject}
            onCheckoutBranch={checkoutBranch}
            onCreateAndCheckoutBranch={createAndCheckoutBranch}
            onSelectModel={(model) => void selectModel(model)}
            onSelectPermissionMode={(permissionMode) => void selectPermissionMode(permissionMode)}
            onSelectEffort={(effort) => {
              if (activeSessionId) void updateSessionEffort(activeSessionId, effort)
              else selectEffort(effort)
            }}
            onTogglePanel={onTogglePanel}
            onRetryLoad={() => {
              if (loadStatus !== "ready") void initialize()
              else void useDesktopSessionStore.getState().refreshBootstrap().catch(() => undefined)
            }}
            onOpenSettings={(section) => {
              void navigate({ to: "/settings/$section", params: { section } })
            }}
            contextUsage={contextUsageSnapshot}
            onOpenContextUsage={() => refreshContextUsage({ refresh: true })}
          />
        ) : (
          <AppendPromptContext.Provider value={archived || sending ? null : appendToDraft}>
            <ConversationExtensionTabs />
            {extensionViews?.selected && <div role="tabpanel" className="min-h-0 flex-1"><SessionViewAnchor id={extensionViews.selected} /></div>}
            <div hidden={!!extensionViews?.selected} className="relative min-h-0 min-w-0 flex-1">
              <MessageScrollerProvider
                key={`${activeSessionId ?? "new-session"}:${sessionView?.session.id === activeSessionId ? "ready" : "loading"}`}
              >
                {activeSessionId && <TranscriptExtensionTarget sessionId={activeSessionId} />}
                <MessageScroller
                  className={cn(
                    "min-h-0 min-w-0 flex-1",
                    sessionView && "animate-in duration-200 fade-in-0 motion-reduce:animate-none"
                  )}
                >
                  <ConversationFind messages={transcript.messages} parts={transcript.parts}
                    target={searchTarget?.sessionId === sessionView?.session.id && !openingSession ? searchTarget : undefined}
                    onTargetConsumed={onSearchTargetConsumed} />
                  <MessageScrollerViewport
                    ref={messageViewportRef}
                    onContextMenu={(event) => void openConversationTextMenu(event)}
                    className="overflow-x-hidden"
                  >
                    <MessageScrollerContent className="conversation-content-column min-h-full min-w-0 text-content-foreground">
                      {openingSession && !sessionView ? null : (
                        <ConversationTranscript
                          imageComposerScope={composerScope}
                          ordinaryImageAccess={usesDirectSessionRead(sessionView?.session) ? sessionReadAccess ?? null : undefined}
                          tasks={sessionView?.tasks}
                          onRunErrorAction={resolveRunError}
                          onOpenAgents={onOpenAgents}
                          inputs={sessionView?.inputs ?? []}
                          messages={transcript.messages}
                          parts={transcript.parts}
                          runs={sessionView?.runs ?? []}
                          running={running}
                          canEditLastUserMessage={
                            !archived && !running && !sending && !modeChangePending
                          }
                          onEditLastUserMessage={editLatestUserMessage}
                          onCopyAssistantMessage={copyAssistantMessage}
                          onForkAssistantMessage={forkFromAssistantMessage}
                          onOpenFile={onOpenFile}
                          canOpenReview={canOpenReview}
                          onOpenReview={onOpenReview}
                          onOpenTerminal={onOpenTerminal}
                          showReasoning={showReasoning}
                          pendingPermissionCount={pendingPermissionCount}
                          onOpenHandoffSession={openHandoffSession}
                          handoffSource={handoffSource && handoffSourceTitle !== undefined
                            ? { ...handoffSource, title: handoffSourceTitle } : undefined}
                        />
                      )}
                    </MessageScrollerContent>
                  </MessageScrollerViewport>
                  <MessageScrollerButton className="bottom-5" status={scrollerAgentStatus} />
                </MessageScroller>
                <ConversationPreviewRail
                  messages={transcript.messages}
                  parts={transcript.parts}
                  runs={sessionView?.runs ?? []}
                  showReasoning={showReasoning}
                />
              </MessageScrollerProvider>
              <ConversationTranscriptSkeletonOverlay
                key={activeSessionId}
                loading={openingSession && !sessionView}
              />
              <SideChatSelectionActions
                sourceId={activeSessionId}
                viewportRef={messageViewportRef}
              />
            </div>

            {approvalSessionId && pendingPermissionCount > 0 ? (
              <PermissionStack
                key={approvalSessionId}
                className="conversation-composer-column mb-2 shrink-0"
                sessionId={approvalSessionId}
                computerPermissionId={computerPermissionId}
                permissions={pendingPermissions}
                replies={permissionReplies}
                onReply={(id, status, decision, answer) => {
                  if (useDesktopSessionStore.getState().activeSessionId === approvalSessionId)
                    void replyPermission(id, status, decision, answer, approvalSessionId)
                }}
              />
            ) : null}

            {archived ? (
              <div className="conversation-composer-column mb-5 flex h-12 shrink-0 items-center justify-center rounded-lg border border-border bg-background/90 text-xs text-muted-foreground shadow-sm">
                {"此会话已归档，只能查看历史内容"}
              </div>
            ) : (
              <div className="conversation-composer-column mb-5 flex shrink-0 flex-col gap-2">
                {goal && goalComposer.dismissedGoalId !== goal.id ? (
                  <GoalBanner
                    key={`${goal.id}:${goal.wait?.kind === "user" ? goal.wait.questionId : ""}`}
                    goal={goal}
                    busy={goalBusy}
                    userWorkPending={goalUserWorkPending}
                    editing={goalMode && Boolean(goalComposer.editingGoal)}
                    stopping={Boolean(goal.currentRunId && goal.status === "paused" && running)}
                    onEdit={() => changeGoalMode(true)}
                    onDismiss={() => dismissGoalBanner(composerScope, goal.id)}
                    onAction={(input) => {
                      if (activeSessionId) void applyGoalAction(activeSessionId, input)
                    }}
                  />
                ) : null}
                <ScopedOperationError
                  error={goalComposer.error}
                  onDismiss={() => dismissGoalError(composerScope)}
                />
                <ScopedOperationError
                  key={`error:${composerScope}`}
                  error={composerValidationError ?? activeSessionError ?? catalogError}
                />
                <PendingPromptQueue
                  key={`queue:${composerScope}`}
                  prompts={pendingPrompts}
                  activeRunId={activeRun?.id}
                  handoffRunId={transcript.handoffRunId}
                  localSubmissions={followUpFeedback(sessionView, localPromptSubmissions)}
                  onPromote={(inputId, queuedRunId) => {
                    if (activeRun) void promoteQueuedPrompt(inputId, queuedRunId, activeRun.id)
                  }}
                  onCancel={(inputId, queuedRunId) => void cancelQueuedPrompt(inputId, queuedRunId)}
                  onRetryLocal={(inputId) => {
                    void retryPromptSubmission(inputId).catch(() => undefined)
                  }}
                  onRestoreLocal={(inputId) => useDesktopSessionStore.getState().restoreFollowUp(inputId)}
                  onDismissLocal={dismissPromptSubmission}
                />
                {!hasSession && selectedProject && !goalMode ? (
                  <div className="mb-3 flex flex-wrap items-center gap-3">
                    <label htmlFor="new-task-location" className="text-sm text-muted-foreground">
                      任务工作位置
                    </label>
                    <Select
                      items={[
                        { value: "default", label: "按 Git 设置" },
                        { value: "current", label: "当前目录" },
                        { value: "worktree", label: "独立工作目录" },
                      ]}
                      value={taskLocation}
                      onValueChange={(value) => {
                        if (value === "default" || value === "current" || value === "worktree")
                          setTaskLocation(value)
                      }}
                    >
                      <SelectTrigger id="new-task-location" disabled={sending} className="w-auto">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="default">按 Git 设置</SelectItem>
                          <SelectItem value="current">当前目录</SelectItem>
                          <SelectItem value="worktree" disabled={!selectedProjectGit}>
                            独立工作目录
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
                <ComposerExtensions placement="composer.above" />
                <Composer
                  toolbarLeft={<ComposerExtensions placement="composer.toolbar.left" />}
                  toolbarRight={<ComposerExtensions placement="composer.toolbar.right" />}
                  composerScope={composerScope}
                  key={composerScope}
                  id="message-composer"
                  onRecall={recallLastPrompt}
                  draft={draft}
                  sending={sending}
                  running={Boolean(activeRun)}
                  followUpRunId={activeRun?.id}
                  interrupting={interrupting}
                  models={models}
                  selectedModel={currentModel}
                  selectedProvider={selectedProvider}
                  modelLabel={modelLabel}
                  permissionMode={selectedPermissionMode}
                  modeChangePending={modeChangePending}
                  effort={selectedEffort}
                  skills={skillCommands}
                  plugins={pluginCatalog}
                  pluginMentionsEnabled={pluginMentionsEnabled}
                  commands={applicationCommands}
                  conversations={sessions}
                  conversationActivities={conversationActivities}
                  observationEnabled={!goalMode && isDesktopObservableSession(activeSession)}
                  activeSessionId={activeSessionId}
                  goalMode={goalMode}
                  goalEditing={goalMode && Boolean(goalComposer.editingGoal)}
                  onGoalModeChange={changeGoalMode}
                  goalAutoTurns={goalComposer.maxAutoTurns}
                  goalTokenBudget={goalComposer.tokenBudget}
                  onGoalTokenBudgetChange={
                    goalComposer.editingGoal
                      ? undefined
                      : (value) => setGoalTokenBudget(composerScope, value)
                  }
                  onGoalAutoTurnsChange={
                    goalComposer.editingGoal
                      ? undefined
                      : (count) => setGoalAutoTurns(composerScope, count)
                  }
                  canSubmit={
                    goalMode ? Boolean(selectGoalObjective(draft)) && canSubmit : canSubmit
                  }
                  contextUsage={contextUsageSnapshot}
                  attachments={attachments}
                  attachmentPreparation={attachmentPreparation}
                  attachmentInteractionEnabled={attachmentSupport.interactionEnabled}
                  onDraftChange={setDraft}
                  onSubmit={(delivery) => void submitDraft(delivery)}
                  computerEnabled={Boolean(hasSession && !archived)}
                  onCommand={executeComposerCommand}
                  onPickFiles={() => pickAttachmentFiles(composerScope)}
                  onDropFiles={(files) => addDroppedAttachments(composerScope, files)}
                  onPasteFiles={(files) => pasteAttachments(files)}
                  onPasteTextAttachment={pasteTextAttachment}
                  onCancelAttachment={(draftId) => cancelAttachment(composerScope, draftId)}
                  onRetryAttachment={(draftId) => retryAttachment(composerScope, draftId)}
                  onRemoveAttachment={(draftId) => {
                    setComposerValidationError(null)
                    return removeAttachment(composerScope, draftId)
                  }}
                  onInterrupt={() => void interrupt()}
                  onOpenContextUsage={() => refreshContextUsage({ refresh: true })}
                  onSelectModel={(model) => {
                    if (activeSessionId) void updateSessionModel(activeSessionId, model)
                  }}
                  onSelectPermissionMode={(permissionMode) => {
                    if (activeSessionId)
                      void updateSessionPermissionMode(activeSessionId, permissionMode).catch(
                        () => {}
                      )
                    else selectPermissionMode(permissionMode)
                  }}
                  onSelectEffort={(effort) => {
                    if (activeSessionId) void updateSessionEffort(activeSessionId, effort)
                    else selectEffort(effort)
                  }}
                />
              </div>
            )}
          </AppendPromptContext.Provider>
        )}
        {statusOpen ? (
          <div
            role="dialog"
            aria-label="会话状态"
            className="absolute right-5 bottom-5 z-50 w-80 rounded-xl bg-background p-4 shadow-lg ring-1 ring-black/10 dark:ring-white/10"
          >
            <div className="text-sm font-semibold">会话状态</div>
            <div className="mt-2 space-y-1 text-xs text-muted-foreground">
              <div>状态：{sessionView?.session.status ?? "未创建"}</div>
              <div>模型：{currentModel ?? "未选择"}</div>
              <div>运行：{running ? "进行中" : "空闲"}</div>
            </div>
            <button
              type="button"
              className="mt-3 text-xs font-medium text-primary"
              onClick={() => setStatusOpen(false)}
            >
              关闭
            </button>
          </div>
        ) : null}
        {sessionActions.dialogs}
      </section>
    </MessagePluginCatalog.Provider>
  )
}

export { ConversationPane }
