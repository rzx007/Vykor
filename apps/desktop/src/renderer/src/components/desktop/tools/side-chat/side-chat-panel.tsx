import { ConversationFind } from "../../conversation-page/transcript/conversation-find"
import { useEffect, useRef, useState } from "react"
import { MessageCirclePlus, MessageCircleMore, X } from "lucide-react"
import { Composer } from "../../conversation-page/composer/composer"
import { toComposerSkills } from "../../conversation-page/composer/composer-picker-model"
import { toComposerCommands } from "../../conversation-page/composer/composer-command-catalog"
import { pluginMentionsEnabled } from "../../conversation-page/composer/plugin-mentions-feature"
import { useComposerCatalog } from "../../conversation-page/composer/use-composer-catalog"
import { PermissionStack } from "@renderer/components/desktop/conversation-page/message/blocks/permission-stack"
import { requiresPermissionReply } from "@renderer/components/desktop/conversation-page/message/blocks/permission-presentation"
import { useComputerAppPermissionId } from "../computer/computer-interaction"
import { ConversationTranscript } from "../../conversation-page/transcript/transcript"
import { mergeSessionOptimisticTranscript } from "../../conversation-page/transcript/optimistic-transcript"
import { resolveScrollerAgentStatus } from "../../conversation-page/transcript/scroller-agent-status"
import { useShowReasoning } from "../../conversation-page/shared/use-show-reasoning"
import { openConversationTextMenu } from "../../conversation-page/shared/conversation-text-actions"
import { resolveModelLabel, stopChatOnEscape } from "../../conversation-page/shared/utils"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
} from "@renderer/components/ui/empty"
import { Button } from "@renderer/components/ui/button"
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverTitle,
} from "@renderer/components/ui/popover"
import {
  ConversationScroller as MessageScroller,
  ConversationScrollerProvider as MessageScrollerProvider,
  ConversationScrollerViewport as MessageScrollerViewport,
  ConversationScrollerContent as MessageScrollerContent,
  ConversationScrollerButton as MessageScrollerButton,
} from "../../conversation-page/transcript/conversation-scroller"
import {
  followUpFeedback,
  PendingPromptQueue,
  queuedPrompts,
} from "../../conversation-page/transcript/pending-prompt-queue"
import { Spinner } from "@renderer/components/ui/spinner"
import { cn } from "@renderer/lib/utils"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  composerDocument,
  selectComposerDocumentText,
} from "@renderer/stores/desktop-session/composer-document"
import {
  selectDraftDocument,
  selectDraftAttachments,
  sessionComposerScope,
  migrateComposerScope,
} from "@renderer/stores/desktop-session/composer-draft-state"
import {
  sessionProvider,
  sessionPermissionMode,
  latestSessionRecord,
  sessionWorkMode,
  sessionEffort,
} from "@renderer/stores/desktop-session/helpers"
import {
  selectSessionRuntime,
  selectSessionSending,
  selectSessionInterrupting,
  selectSessionPermissionReplies,
} from "@renderer/stores/desktop-session/selectors"
import { areDesktopAttachmentsSendable } from "@shared/attachment-types"
import { markComposerSessionTransient } from "@renderer/stores/desktop-session/composer-recovery"
import {
  observeSession,
  type SessionReadAccess,
} from "@renderer/stores/desktop-session/session-observation"
import { sidebarQuery, useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import {
  destroyOwnedTemporary,
  ordinarySessionWrite,
} from "@renderer/stores/desktop-session/ordinary-operation"
import {
  createOwnedTemporary,
  type TemporarySessionRequest,
} from "@renderer/stores/desktop-session/ordinary-temporary"
import { desktopSessionRecord, desktopSessionView } from "@shared/session-view"
import type {
  DesktopSessionView,
  DesktopSessionRecord,
  DesktopModel,
  DesktopPermissionMode,
  DesktopWorkMode,
} from "@shared/session-types"

export const sideChatTargets = new Map<string, string>()
const pendingForks = new Map<string, Promise<DesktopSessionRecord>>()
const forkRequests = new Map<string, TemporarySessionRequest>()
const closingSources = new Set<string>()
// Each renderer keeps the association currently displayed in its own panel.
const boundTargets = new Map<string, string | null>()
export function sideChatDraftScope(sourceId: string): string {
  const targetId = boundTargets.get(sourceId)
  const prefork = `linked-chat:${sourceId}`
  return targetId &&
    targetId !== sourceId &&
    !useDesktopSessionStore.getState().composerDraftsByScope[prefork]
    ? sessionComposerScope(targetId)
    : prefork
}
// eslint-disable-next-line react-refresh/only-export-components -- The existing side-chat lifecycle owns this check.
export function canUseSideChatImageScope(sourceId: string, scope: string): boolean {
  if (
    !boundTargets.has(sourceId) ||
    closingSources.has(sourceId) ||
    sideChatDraftScope(sourceId) !== scope
  )
    return false
  const targetId = sideChatTargets.get(sourceId)
  return (
    scope === `linked-chat:${sourceId}` ||
    Boolean(targetId && targetId !== sourceId && scope === sessionComposerScope(targetId))
  )
}
function bindValidatedTarget(sourceId: string, targetId: string): void {
  markComposerSessionTransient(targetId)
  if (boundTargets.has(sourceId)) boundTargets.set(sourceId, targetId)
  moveSideChatDraft(`linked-chat:${sourceId}`, sessionComposerScope(targetId))
}
function moveSideChatDraft(from: string, to: string, merge = false): void {
  useDesktopSessionStore.setState((state) => {
    const source = state.composerDraftsByScope[from]
    const target = state.composerDraftsByScope[to]
    if (merge && source && target) {
      const migrated = migrateComposerScope(state, from, to)
      return {
        composerDraftsByScope: {
          ...migrated.composerDraftsByScope,
          [to]: {
            document: composerDocument([
              ...source.document.items,
              ...(source.document.items.length && target.document.items.length
                ? [{ type: "text" as const, text: "\n\n" }]
                : []),
              ...target.document.items,
            ]),
            attachmentPreparation:
              source.attachmentPreparation || target.attachmentPreparation
                ? {
                    pending: [
                      ...(source.attachmentPreparation?.pending ?? []),
                      ...(target.attachmentPreparation?.pending ?? []),
                    ],
                    error:
                      source.attachmentPreparation?.error ??
                      target.attachmentPreparation?.error ??
                      null,
                  }
                : undefined,
            attachments: [...source.attachments, ...target.attachments],
            textSelections: [...(source.textSelections ?? []), ...(target.textSelections ?? [])],
          },
        },
      }
    }
    if (
      source &&
      target &&
      (target.document.items.length ||
        target.attachments.length ||
        target.attachmentPreparation?.pending.length)
    )
      return state
    const migrated = migrateComposerScope(state, from, to)
    if (!source || !target?.textSelections?.length) return migrated
    return {
      composerDraftsByScope: {
        ...migrated.composerDraftsByScope,
        [to]: {
          ...source,
          textSelections: [...target.textSelections, ...(source.textSelections ?? [])],
        },
      },
    }
  })
}
function activeSourceAccess(sourceId: string): SessionReadAccess {
  const { activeSessionId, sessionReadAccess } = useDesktopSessionStore.getState()
  if (
    activeSessionId !== sourceId ||
    sessionReadAccess?.sessionID !== sourceId ||
    sidebarQuery.connection !== sessionReadAccess.connection ||
    sessionReadAccess.signal.aborted
  ) {
    throw new Error("请重新打开主聊天并核对侧边聊天。")
  }
  return sessionReadAccess
}
export async function destroySideChat(sourceId: string): Promise<void> {
  if (closingSources.has(sourceId)) return
  closingSources.add(sourceId)
  try {
    const source =
      sideChatTargets.has(sourceId) || pendingForks.has(sourceId) || forkRequests.has(sourceId)
        ? activeSourceAccess(sourceId)
        : undefined
    const pending = await pendingForks.get(sourceId)?.catch(() => undefined)
    const targetId =
      sideChatTargets.get(sourceId) ?? pending?.id ?? forkRequests.get(sourceId)?.sessionID
    const deleted = new Set<string>()
    if (targetId && source) {
      if (targetId === sourceId) throw new Error("不能把主聊天作为临时聊天销毁。")
      await destroyOwnedTemporary(
        targetId,
        {
          access: { ...source, sessionID: targetId },
          recovery: forkRequests.get(sourceId)?.recovery,
        },
        sourceId
      )
      deleted.add(targetId)
    }
    forkRequests.delete(sourceId)
    sideChatTargets.delete(sourceId)
    boundTargets.delete(sourceId)
    const store = useDesktopSessionStore.getState()
    store.resetComposerDraft(`linked-chat:${sourceId}`)
    for (const id of deleted) store.resetComposerDraft(sessionComposerScope(id))
    useDesktopSessionStore.setState((state) => ({
      sessionRuntimes: Object.fromEntries(
        Object.entries(state.sessionRuntimes).filter(([id]) => !deleted.has(id))
      ),
      sessions: state.sessions.filter((session) => !deleted.has(session.id)),
      archivedSessions: state.archivedSessions.filter((session) => !deleted.has(session.id)),
    }))
  } finally {
    closingSources.delete(sourceId)
  }
}
export function appendSideChatQuote(sourceId: string, text: string): void {
  if (!text.trim()) return
  const state = useDesktopSessionStore.getState()
  const scope = sideChatDraftScope(sourceId)
  const current = state.composerDraftsByScope[scope] ?? {
    document: selectDraftDocument(state, scope),
    attachments: [],
  }
  useDesktopSessionStore.setState({
    composerDraftsByScope: {
      ...state.composerDraftsByScope,
      [scope]: {
        ...current,
        textSelections: [...(current.textSelections ?? []), { id: crypto.randomUUID(), text }],
      },
    },
  })
}
function forkTarget(sourceId: string, source: SessionReadAccess): Promise<DesktopSessionRecord> {
  const pending = pendingForks.get(sourceId)
  if (pending) return pending
  const request = ordinarySessionWrite(
    sourceId,
    "create",
    {
      access: source,
      recovery: forkRequests.get(sourceId)?.recovery,
    },
    async (connection, _input, options) => {
      let creation = forkRequests.get(sourceId)
      const retry = creation !== undefined
      if (!creation) {
        creation = await connection.prepare(
          { sessionID: `temporary-${crypto.randomUUID()}`, parentSessionID: sourceId },
          { ...options, temporary: true }
        )
      }
      forkRequests.set(sourceId, creation)
      return createOwnedTemporary(connection, creation, retry, options.signal)
    }
  )
    .then(({ session: record }) => {
      source.signal.throwIfAborted()
      const session = desktopSessionRecord(record)
      if (
        session.id !== forkRequests.get(sourceId)?.sessionID ||
        session.parentId !== sourceId ||
        session.storage !== "memory"
      )
        throw new Error("侧边聊天的来源不匹配，未发送消息。")
      sideChatTargets.set(sourceId, session.id)
      bindValidatedTarget(sourceId, session.id)
      return session
    })
    .finally(() => pendingForks.delete(sourceId))
  pendingForks.set(sourceId, request)
  return request
}

export function SideChatPanel({
  sourceId,
  active,
  retainedImageSessionId,
  focusRequest,
  onOpenFile,
  canOpenReview,
  onOpenReview,
  onOpenTerminal,
}: {
  sourceId: string
  active: boolean
  retainedImageSessionId?: string
  focusRequest?: number
  onOpenFile: (path: string, line?: number) => void
  canOpenReview: boolean
  onOpenReview: (path?: string) => void
  onOpenTerminal: (terminalId: string) => void
}): React.JSX.Element {
  const [targetId, setTargetId] = useState(() => sideChatTargets.get(sourceId) ?? null)
  const observeTarget = active || (!!targetId && retainedImageSessionId === targetId)
  const [view, setView] = useState<DesktopSessionView | null>(null)
  const [readAccess, setReadAccess] = useState<SessionReadAccess>()
  const sourceReadAccess = useDesktopSessionStore((state) =>
    state.activeSessionId === sourceId ? state.sessionReadAccess : undefined
  )
  const connection = useSidebarConnection()
  const verifiedTargetId =
    targetId &&
    targetId !== sourceId &&
    view?.session.id === targetId &&
    view.session.parentId === sourceId &&
    view.session.storage === "memory"
      ? targetId
      : null
  const [error, setError] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [creating, setCreating] = useState(() => pendingForks.has(sourceId))
  const [preferences, setPreferences] = useState<{
    model?: DesktopModel
    mode?: DesktopPermissionMode
    workMode?: DesktopWorkMode
    effort?: string
  }>({})
  const acceptedView = useRef<DesktopSessionView | null>(null)
  const panelLifetime = useRef<AbortController>(undefined)
  const submitPending = useRef(false)
  const mounted = useRef(true)
  const sectionRef = useRef<HTMLElement>(null)
  const source = useDesktopSessionStore((state) =>
    state.sessionView?.session.id === sourceId
      ? state.sessionView.session
      : state.sessions.find((session) => session.id === sourceId)
  )
  const models = useDesktopSessionStore((state) => state.models)
  const sessions = useDesktopSessionStore((state) => state.sessions)
  const defaults = useDesktopSessionStore((state) => state.defaultPermissionMode)
  const modeChangePending = useDesktopSessionStore((state) =>
    Boolean(targetId && state.pendingModeChanges[targetId])
  )
  const providerDefault = useDesktopSessionStore((state) => state.defaultProvider)
  const support = useDesktopSessionStore((state) => state.attachmentSupport)
  const runtime = useDesktopSessionStore((state) => selectSessionRuntime(state, verifiedTargetId))
  const permissionReplies = useDesktopSessionStore((state) =>
    selectSessionPermissionReplies(state, verifiedTargetId)
  )
  const sending = useDesktopSessionStore((state) =>
    verifiedTargetId ? selectSessionSending(state, verifiedTargetId) : false
  )
  const interrupting = useDesktopSessionStore((state) =>
    verifiedTargetId ? selectSessionInterrupting(state, verifiedTargetId) : false
  )
  const preforkScope = `linked-chat:${sourceId}`
  const preforkDraft = useDesktopSessionStore((state) => state.composerDraftsByScope[preforkScope])
  const targetDraft = useDesktopSessionStore((state) =>
    verifiedTargetId
      ? state.composerDraftsByScope[sessionComposerScope(verifiedTargetId)]
      : undefined
  )
  const draftConflict = Boolean(
    preforkDraft &&
    targetDraft &&
    (targetDraft.document.items.length ||
      targetDraft.attachments.length ||
      targetDraft.attachmentPreparation?.pending.length ||
      targetDraft.browserAnnotations?.length ||
      targetDraft.textSelections?.length)
  )
  const scope =
    verifiedTargetId && !preforkDraft ? sessionComposerScope(verifiedTargetId) : preforkScope
  const draft = useDesktopSessionStore((state) => selectDraftDocument(state, scope))
  const attachments = useDesktopSessionStore((state) => selectDraftAttachments(state, scope))
  const attachmentPreparation = useDesktopSessionStore(
    (state) => state.composerDraftsByScope[scope]?.attachmentPreparation
  )
  const textSelections = (scope === preforkScope ? preforkDraft : targetDraft)?.textSelections ?? []
  const annotationCount =
    (scope === preforkScope ? preforkDraft : targetDraft)?.browserAnnotations?.length ?? 0
  const storedTarget = verifiedTargetId
    ? sessions.find((item) => item.id === verifiedTargetId)
    : undefined
  const session = latestSessionRecord(storedTarget, view?.session) ?? source
  const cwd = session?.cwd
  const showReasoning = useShowReasoning()
  const model = (!targetId ? preferences.model?.id : undefined) ?? session?.model ?? null
  const provider =
    (!targetId ? preferences.model?.providerName : undefined) ??
    (session ? sessionProvider(session, providerDefault) : providerDefault)
  const mode =
    (!targetId ? preferences.mode : undefined) ??
    (session ? sessionPermissionMode(session, defaults) : defaults)
  const effort =
    (!targetId ? preferences.effort : undefined) ?? (session ? sessionEffort(session) : null)
  const workMode =
    (!targetId ? preferences.workMode : undefined) ??
    (session ? sessionWorkMode(session) : "execute")
  const running = Boolean(
    view?.runs.some((run) => run.status === "running" || run.status === "pending")
  )
  const activeRun = view?.runs.find((run) => run.status === "running")
  const archived = view?.session.status === "archived"
  const approvalView = verifiedTargetId && !archived ? view : null
  const computerPermissionId = useComputerAppPermissionId(approvalView?.session.id)
  const permissions = approvalView?.permissions.filter(requiresPermissionReply) ?? []
  const pendingPermissionCount = permissions.length + (computerPermissionId ? 1 : 0)
  const submissions = Object.values(runtime.pendingPromptSubmissions)
  const runtimeError = Object.values(runtime.operations)
    .filter((operation) => operation.phase === "failed" && operation.kind !== "reply-permission")
    .at(-1)?.error
  const unavailable = Boolean(
    targetId && (!verifiedTargetId || !readAccess || loadError || draftConflict)
  )
  const transcript = mergeSessionOptimisticTranscript(
    view,
    submissions,
    runtime.queuedPromptActions
  )
  const status = resolveScrollerAgentStatus({
    running,
    parts: view?.parts ?? [],
    messages: view?.messages,
    runs: view?.runs,
    pendingPermissionCount,
    agentTaskRunning: view?.tasks.some(
      (task) => task.type === "agent" && (task.status === "running" || task.status === "pending")
    ),
  })

  useEffect(() => {
    mounted.current = true
    const lifetime = new AbortController()
    panelLifetime.current = lifetime
    return () => {
      mounted.current = false
      lifetime.abort()
    }
  }, [])
  useEffect(() => {
    boundTargets.set(sourceId, null)
    return () => {
      boundTargets.delete(sourceId)
    }
  }, [sourceId])
  useEffect(() => {
    const pending = pendingForks.get(sourceId)
    if (!pending) return
    let disposed = false
    void pending.then(
      (target) => {
        if (!disposed) {
          setTargetId(target.id)
          setCreating(false)
        }
      },
      (cause) => {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : String(cause))
          setCreating(false)
        }
      }
    )
    return () => {
      disposed = true
    }
  }, [sourceId])
  useEffect(() => {
    setReadAccess(undefined)
    setView(null)
    acceptedView.current = null
    if (
      !targetId ||
      !observeTarget ||
      !connection ||
      !sourceReadAccess ||
      sourceReadAccess.connection !== connection
    )
      return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, sourceReadAccess.signal])
    void observeSession(
      connection,
      targetId,
      (snapshot, access) => {
        const next = desktopSessionView(snapshot, desktopSessionRecord(snapshot.session))
        if (
          next.session.id !== targetId ||
          targetId === sourceId ||
          next.session.parentId !== sourceId ||
          next.session.storage !== "memory"
        ) {
          setLoadError("侧边聊天的来源不匹配，未发送消息。")
          controller.abort()
          return
        }
        if (access) bindValidatedTarget(sourceId, targetId)
        acceptedView.current = next
        useDesktopSessionStore.getState().applySessionUpdate(next)
        setView(next)
        setReadAccess(access)
        setLoadError(null)
      },
      (cause) => {
        boundTargets.set(sourceId, null)
        acceptedView.current = null
        setView(null)
        setReadAccess(undefined)
        setLoadError(cause instanceof Error ? cause.message : String(cause))
        const creation = forkRequests.get(sourceId)
        if (!creation || creation.sessionID !== targetId) return
        void connection
          .temporaryStatus(creation, { signal })
          .then((status) => {
            if (signal.aborted || status.status !== "destroyed" || closingSources.has(sourceId))
              return
            if (sideChatTargets.get(sourceId) === targetId) sideChatTargets.delete(sourceId)
            forkRequests.delete(sourceId)
            moveSideChatDraft(sessionComposerScope(targetId), `linked-chat:${sourceId}`, true)
            setTargetId(null)
            setLoadError(null)
            setError(null)
          })
          .catch(() => undefined)
      },
      signal,
      undefined,
      sourceId
    )
    return () => {
      controller.abort()
      acceptedView.current = null
    }
  }, [connection, observeTarget, sourceId, sourceReadAccess, targetId])

  const catalog = useComposerCatalog(
    cwd ?? null,
    observeTarget,
    verifiedTargetId ?? sourceId,
    readAccess ?? sourceReadAccess
  )
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() =>
      sectionRef.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus()
    )
    return () => cancelAnimationFrame(frame)
  }, [active, focusRequest])

  const isCurrentTarget = (id: string): boolean =>
    observeTarget &&
    sideChatTargets.get(sourceId) === id &&
    !closingSources.has(sourceId) &&
    !(readAccess?.signal.aborted ?? sourceReadAccess?.signal.aborted ?? true)
  const submit = async (delivery?: "queue" | "steer"): Promise<void> => {
    if (
      useDesktopSessionStore.getState().composerDraftsByScope[scope]?.attachmentPreparation?.pending
        .length
    )
      return
    if (
      closingSources.has(sourceId) ||
      creating ||
      submitPending.current ||
      modeChangePending ||
      sending ||
      interrupting ||
      archived ||
      unavailable
    )
      return
    if (
      (!selectComposerDocumentText(draft).trim() && !attachments.length && !annotationCount) ||
      !areDesktopAttachmentsSendable(attachments)
    )
      return
    if (!targetId) submitPending.current = true
    setError(null)
    const submittedSelections = textSelections
    try {
      const source = activeSourceAccess(sourceId)
      const lifetime = panelLifetime.current
      if (!lifetime || !active) return
      const signal = AbortSignal.any([source.signal, lifetime.signal])
      const owned = { ...source, signal }
      let id = targetId
      let targetAccess = readAccess
      if (!id) {
        setCreating(true)
        const target = await forkTarget(sourceId, owned)
        signal.throwIfAborted()
        if (closingSources.has(sourceId)) return
        id = target.id
        targetAccess = { ...owned, sessionID: id, recovery: forkRequests.get(sourceId)?.recovery }
        if (mounted.current) {
          setTargetId(id)
          setPreferences({})
        }
        const remaining = useDesktopSessionStore.getState().composerDraftsByScope
        if (remaining[preforkScope])
          throw new Error("两份草稿均已保留。请先在普通分支聊天中处理已有草稿，再发送这份草稿。")
        if (Object.keys(preferences).length) {
          await ordinarySessionWrite(
            id,
            "session.configure",
            {
              access: targetAccess,
              isCurrent: () => isCurrentTarget(target.id),
              recovery: forkRequests.get(sourceId)?.recovery,
            },
            (client, targetInput, options) =>
              client.configure(
                {
                  ...targetInput,
                  model: preferences.model?.id,
                  provider: preferences.model?.providerName,
                  permissionMode: preferences.mode,
                  workMode: preferences.workMode,
                  effort: preferences.effort,
                },
                options
              )
          )
        }
      }
      if (!isCurrentTarget(id) || !targetAccess || targetAccess.signal.aborted || signal.aborted)
        return
      const state = useDesktopSessionStore.getState()
      if (state.composerDraftsByScope[preforkScope])
        state.migrateComposerDraft(preforkScope, sessionComposerScope(id))
      await state.sendMessage(selectComposerDocumentText(draft), {
        delivery,
        ...(delivery === "steer" ? { expectedActiveRunId: activeRun?.id } : {}),
        document: draft,
        attachments,
        target: { sessionId: id, view: acceptedView.current, access: targetAccess },
        draftTextSelectionIds: submittedSelections.map((selection) => selection.id),
        contextItems: [
          { type: "context", kind: "conversation", id: sourceId, displayName: "主聊天" },
          ...submittedSelections.map((selection) => ({
            type: "text" as const,
            text: `选中文本片段：\n${selection.text
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n")}\n\n`,
          })),
        ],
      })
    } catch (cause) {
      if (mounted.current && (!targetId || isCurrentTarget(targetId))) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (!targetId) {
        submitPending.current = false
        if (mounted.current) setCreating(false)
      }
    }
  }
  const update = (operation: Promise<void>): void => {
    void operation.catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause))
    )
  }
  const actions = useDesktopSessionStore.getState()
  const commands = toComposerCommands(catalog?.commands ?? [], {
    hasSession: !!verifiedTargetId,
    running,
    canOpenReview,
    pinned: false,
    permissionMode: mode,
    workMode,
    hasModels: !!models.length,
    hasEffortTiers: !!models.find((item) => item.id === model)?.reasoningEfforts?.length,
  }).filter(
    (command) =>
      command.id === "compact" ||
      command.id === "model" ||
      command.id === "effort" ||
      command.id === "plan"
  )
  const changeWorkMode = (next: DesktopWorkMode): void => {
    if (creating || unavailable || modeChangePending) return
    if (targetId)
      update(actions.updateSessionWorkMode(targetId, next, () => isCurrentTarget(targetId)))
    else setPreferences((current) => ({ ...current, workMode: next }))
  }
  return (
    <section
      ref={sectionRef}
      aria-label="侧边聊天"
      onKeyDown={(event) => {
        if (
          active &&
          activeRun &&
          verifiedTargetId &&
          !archived &&
          !interrupting &&
          !unavailable &&
          isCurrentTarget(verifiedTargetId)
        ) {
          stopChatOnEscape(event, () =>
            update(actions.interrupt({ sessionId: verifiedTargetId, view, access: readAccess }))
          )
        }
      }}
      className={cn(
        "conversation-surface size-full min-h-0 flex-col bg-conversation",
        active ? "flex" : "hidden"
      )}
    >
      <MessageScrollerProvider key={targetId ?? "new"}>
        <MessageScroller className="min-h-0 flex-1">
          <ConversationFind messages={transcript.messages} parts={transcript.parts} />
          <MessageScrollerViewport onContextMenu={(event) => void openConversationTextMenu(event)}>
            <MessageScrollerContent className="conversation-content-column min-h-full min-w-0 text-content-foreground">
              {view || submissions.length ? (
                <ConversationTranscript
                  ordinaryImageAccess={readAccess ?? null}
                  imageComposerScope={scope}
                  imageCanFeedback={() => canUseSideChatImageScope(sourceId, scope)}
                  imageIsCurrent={() =>
                    Boolean(
                      observeTarget &&
                      verifiedTargetId &&
                      acceptedView.current?.session.id === verifiedTargetId &&
                      acceptedView.current.syncStatus === "connected" &&
                      boundTargets.get(sourceId) === verifiedTargetId &&
                      isCurrentTarget(verifiedTargetId)
                    )
                  }
                  inputs={view?.inputs ?? []}
                  tasks={view?.tasks}
                  messages={transcript.messages}
                  parts={transcript.parts}
                  runs={view?.runs ?? []}
                  running={running}
                  pendingPermissionCount={pendingPermissionCount}
                  canEditLastUserMessage={false}
                  onEditLastUserMessage={() => {}}
                  onCopyAssistantMessage={(content) => window.desktop.clipboard.writeText(content)}
                  showReasoning={showReasoning}
                  onOpenFile={onOpenFile}
                  canOpenReview={canOpenReview}
                  onOpenReview={onOpenReview}
                  onOpenTerminal={onOpenTerminal}
                />
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia>
                      <MessageCirclePlus
                        className="size-7 text-muted-foreground"
                        strokeWidth={1.75}
                      />
                    </EmptyMedia>
                    <EmptyTitle>侧边聊天</EmptyTitle>
                    <EmptyDescription>围绕主聊天继续提问，不打断左侧任务。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton status={status} />
        </MessageScroller>
      </MessageScrollerProvider>
      <div className="conversation-composer-column mb-4 flex shrink-0 flex-col gap-2">
        {view?.syncStatus === "reconnecting" ? (
          <p role="status" className="text-xs text-muted-foreground">
            正在重新连接聊天
          </p>
        ) : null}
        {draftConflict || error || loadError || runtimeError || catalog?.error ? (
          <Alert variant="destructive">
            <AlertDescription>
              {draftConflict
                ? "两份草稿均已保留。请先在普通分支聊天中处理已有草稿，再发送这份草稿。"
                : (error ?? loadError ?? runtimeError ?? catalog?.error)}
            </AlertDescription>
          </Alert>
        ) : null}
        {creating || (targetId && !view && !loadError) ? (
          <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner />
            正在准备侧边聊天
          </p>
        ) : null}
        {verifiedTargetId && pendingPermissionCount > 0 ? (
          <PermissionStack
            key={verifiedTargetId}
            sessionId={verifiedTargetId}
            computerPermissionId={computerPermissionId}
            permissions={permissions}
            replies={permissionReplies}
            onReply={(id, status, decision, answer) => {
              if (isCurrentTarget(verifiedTargetId))
                void actions.replyPermission(id, status, decision, answer, verifiedTargetId, {
                  view,
                  access: readAccess,
                })
            }}
          />
        ) : null}
        {archived ? (
          <Alert>
            <AlertDescription>此会话已归档，只能查看历史内容</AlertDescription>
          </Alert>
        ) : (
          <>
            {verifiedTargetId ? (
              <PendingPromptQueue
                key={`queue:${verifiedTargetId}`}
                prompts={queuedPrompts(view, runtime.queuedPromptActions)}
                activeRunId={activeRun?.id}
                handoffRunId={transcript.handoffRunId}
                localSubmissions={followUpFeedback(view, submissions)}
                onPromote={(inputId, queuedRunId) => {
                  if (activeRun && isCurrentTarget(verifiedTargetId)) {
                    void actions.promoteQueuedPrompt(
                      inputId,
                      queuedRunId,
                      activeRun.id,
                      verifiedTargetId,
                      readAccess
                    )
                  }
                }}
                onCancel={(inputId, queuedRunId) => {
                  if (isCurrentTarget(verifiedTargetId)) {
                    void actions.cancelQueuedPrompt(
                      inputId,
                      queuedRunId,
                      verifiedTargetId,
                      readAccess
                    )
                  }
                }}
                onRetryLocal={(inputId) =>
                  void actions
                    .retryPromptSubmission(inputId, verifiedTargetId, readAccess)
                    .catch(() => undefined)
                }
                onRestoreLocal={(inputId) =>
                  actions.restoreFollowUp(inputId, {
                    sessionId: verifiedTargetId,
                    view,
                    access: readAccess,
                  })
                }
                onDismissLocal={(inputId) =>
                  actions.dismissPromptSubmission(inputId, verifiedTargetId)
                }
              />
            ) : null}
            <Composer
              key={scope}
              composerScope={scope}
              imageCanFeedback={() => canUseSideChatImageScope(sourceId, scope)}
              id={`side-chat-composer-${sourceId}`}
              contextContent={
                textSelections.length ? (
                  <div className="px-3 pt-3">
                    <Popover>
                      <PopoverTrigger
                        render={<Button type="button" variant="control" shape="pill" size="sm" />}
                        aria-label="查看已选文本片段"
                      >
                        <MessageCircleMore data-icon="inline-start" />
                        {textSelections.length} 个已选文本片段
                      </PopoverTrigger>
                      <PopoverContent
                        side="top"
                        align="start"
                        className="w-80 max-w-[calc(100vw-32px)] rounded-2xl p-4"
                      >
                        <PopoverTitle>已选文本片段</PopoverTitle>
                        <ul className="flex max-h-64 flex-col gap-3 overflow-y-auto">
                          {textSelections.map((selection, index) => (
                            <li key={selection.id} className="flex min-w-0 items-start gap-2">
                              <p className="min-w-0 flex-1 break-words whitespace-pre-wrap">
                                {selection.text}
                              </p>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                shape="circle"
                                aria-label={`移除文本片段 ${index + 1}`}
                                disabled={sending || creating}
                                onClick={() => {
                                  useDesktopSessionStore.setState((current) => {
                                    const currentDraft = current.composerDraftsByScope[scope]
                                    if (!currentDraft) return current
                                    return {
                                      composerDraftsByScope: {
                                        ...current.composerDraftsByScope,
                                        [scope]: {
                                          ...currentDraft,
                                          textSelections: currentDraft.textSelections?.filter(
                                            (item) => item.id !== selection.id
                                          ),
                                        },
                                      },
                                    }
                                  })
                                  sectionRef.current
                                    ?.querySelector<HTMLElement>('[contenteditable="true"]')
                                    ?.focus()
                                }}
                              >
                                <X />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      </PopoverContent>
                    </Popover>
                  </div>
                ) : null
              }
              draft={draft}
              sending={sending || creating}
              running={Boolean(activeRun)}
              followUpRunId={activeRun?.id}
              interrupting={interrupting}
              models={models}
              selectedModel={model}
              selectedProvider={provider}
              modelLabel={resolveModelLabel(models, model, provider)}
              permissionMode={mode}
              workMode={workMode}
              modeChangePending={modeChangePending}
              onWorkModeChange={changeWorkMode}
              effort={effort}
              skills={toComposerSkills(catalog?.commands ?? [])}
              plugins={pluginMentionsEnabled ? (catalog?.plugins ?? []) : []}
              commands={commands}
              conversations={sessions}
              activeSessionId={targetId}
              canSubmit={
                !unavailable &&
                areDesktopAttachmentsSendable(attachments) &&
                !!(
                  selectComposerDocumentText(draft).trim() ||
                  attachments.length ||
                  annotationCount
                )
              }
              onDraftChange={(next) => {
                setError(null)
                actions.setComposerDraftDocument(scope, next)
              }}
              onSubmit={(delivery) => void submit(delivery)}
              onInterrupt={() =>
                targetId &&
                update(actions.interrupt({ sessionId: targetId, view, access: readAccess }))
              }
              onSelectModel={(next) => {
                if (creating || unavailable) return
                if (targetId)
                  update(
                    actions.updateSessionModel(targetId, next, () => isCurrentTarget(targetId))
                  )
                else setPreferences((current) => ({ ...current, model: next }))
              }}
              onSelectPermissionMode={(next) => {
                if (creating || unavailable || modeChangePending) return
                if (targetId)
                  update(
                    actions.updateSessionPermissionMode(targetId, next, () =>
                      isCurrentTarget(targetId)
                    )
                  )
                else setPreferences((current) => ({ ...current, mode: next }))
              }}
              onSelectEffort={(next) => {
                if (creating || unavailable) return
                if (targetId)
                  update(
                    actions.updateSessionEffort(targetId, next, () => isCurrentTarget(targetId))
                  )
                else setPreferences((current) => ({ ...current, effort: next }))
              }}
              onCommand={async (command) => {
                if (command.id === "plan") {
                  if (creating || unavailable || modeChangePending)
                    throw new Error("模式正在保存或会话尚未就绪。")
                  const next = workMode === "plan" ? "execute" : "plan"
                  if (targetId)
                    await actions.updateSessionWorkMode(targetId, next, () =>
                      isCurrentTarget(targetId)
                    )
                  else setPreferences((current) => ({ ...current, workMode: next }))
                  return
                }
                if (command.id === "compact") {
                  if (!verifiedTargetId || running) throw new Error("当前会话无法压缩。")
                  await ordinarySessionWrite(
                    verifiedTargetId,
                    "session.compact",
                    {
                      access: readAccess,
                      isCurrent: () => isCurrentTarget(verifiedTargetId),
                    },
                    (client, target, options) => client.compact(target, options)
                  )
                }
              }}
              attachments={attachments}
              attachmentPreparation={attachmentPreparation}
              attachmentInteractionEnabled={support.interactionEnabled}
              attachmentReadOnly={unavailable}
              onPickFiles={() => actions.pickAttachmentFiles(scope)}
              onDropFiles={(files) => actions.addDroppedAttachments(scope, files)}
              onPasteFiles={(files) => actions.addClipboardFiles(scope, files)}
              onCancelAttachment={(id) => actions.cancelAttachment(scope, id)}
              onRetryAttachment={(id) => actions.retryAttachment(scope, id)}
              onRemoveAttachment={(id) => actions.removeAttachment(scope, id)}
            />
          </>
        )}
      </div>
    </section>
  )
}
