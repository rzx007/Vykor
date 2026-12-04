import type { OrbState } from "thinking-orbs"
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { findWorkflowSourcePart } from "../../tools/workflows/workflow-model"
import {
  readSessionModelRetryState,
  readSessionModelUsage,
  readWorkspaceChangesMetadata,
} from "@rzx/client"
import type { ComposerDocument } from "@renderer/stores/desktop-session/composer-document"
import { useInteractiveUiPreference } from "@renderer/stores/interactive-ui-preference"
import { INTERACTIVE_UI_REPLY_FORMAT } from "@vykor/protocol"
import type { DesktopSessionInput } from "@shared/session-types"

import { messageTextContent } from "../message/models/message-content"
import { AssistantMessage } from "../message/blocks/assistant-message"
import { readSessionHandoff, SessionHandoffCard } from "../message/blocks/session-handoff-card"
import { buildConversationEntries } from "../message/models/conversation-turn-model"
import { ContextCompactionDivider } from "../message/notices/context-compaction-divider"
import { ModelRetryNotice } from "../message/notices/model-retry-notice"
import { ModelUsageNotice } from "../message/notices/model-usage-notice"
import { visibleTranscriptParts } from "./transcript-visibility"
import { planTurnBlocks, type TurnBlockPlanItem } from "./turn-block-plan"
import { TurnProcess } from "./turn-process"
import { selectRunNotices } from "./run-notices"
import { pluginPreparationLabel } from "./plugin-preparation-label"
import { TaskDuration } from "../message/activity/task-duration"
import { taskTiming } from "../message/activity/task-timing"
import { conversationActivity, isGeneratedImagePart, type ActivityStep } from "../message/models/message-render-model"
import {
  isToolGenerationPresentation,
  withToolGenerationPresentation,
} from "../message/activity/tool-generation-presentation"
import { ConversationScrollerItem as MessageScrollerItem } from "./conversation-scroller"
import { useConversationScroller } from "./conversation-scroll-context"
import { VirtualTranscript, type TranscriptRow } from "./virtual-transcript"
import type {
  DesktopSessionMessage,
  DesktopSessionPart,
  DesktopSessionRun,
  DesktopSessionTask,
} from "@shared/session-types"
import type { ConversationTurn, ConversationEntry } from "../message/models/conversation-turn-model"
import { AssistantMessageActions } from "../message/blocks/message-actions"
import { MessageBlock } from "../message/blocks/message-block"
import { RunErrorNotice, type RunErrorAction } from "../message/notices/run-error-notice"
import { ContentEntrance } from "../message/blocks/content-entrance"
import { usePluginAppResults } from "../../shell/plugin-apps/use-plugin-app-results"
import { ImageGalleryProvider, useConversationImageScope } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import { TranscriptAccess } from "./transcript-access"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { collectConversationImageGallery } from "@renderer/components/desktop/image-viewer/image-gallery"

const emptyInputs: DesktopSessionInput[] = []
const emptyTasks: DesktopSessionTask[] = []

interface ConversationTranscriptProps {
  messages: DesktopSessionMessage[]
  imageComposerScope?: string
  imageCanFeedback?: () => boolean
  imageIsCurrent?: () => boolean
  ordinaryImageAccess?: SessionReadAccess | null
  inputs?: DesktopSessionInput[]
  parts: DesktopSessionPart[]
  runs: DesktopSessionRun[]
  running: boolean
  pendingPermissionCount?: number
  canEditLastUserMessage: boolean
  onEditLastUserMessage: (sourceMessageId: string, document: ComposerDocument) => void
  onCopyAssistantMessage: (content: string) => void | Promise<void>
  onForkAssistantMessage?: (messageId: string) => void
  onOpenFile: (path: string, line?: number) => void
  canOpenReview: boolean
  onOpenReview: (path?: string) => void
  onOpenTerminal: (terminalId: string) => void
  showReasoning?: boolean
  tasks?: DesktopSessionTask[]
  onRunErrorAction?: (action: RunErrorAction) => void | Promise<void>
  onOpenAgents?: (taskId?: string) => void
  onOpenHandoffSession?: (id: string) => void | Promise<void>
  handoffSource?: { sessionId: string; inputId: string; title: string }
}

export const ConversationTranscript = memo(function ConversationTranscript({
  messages,
  imageComposerScope,
  imageCanFeedback,
  imageIsCurrent,
  ordinaryImageAccess,
  inputs = emptyInputs,
  parts,
  runs,
  running,
  pendingPermissionCount = 0,
  canEditLastUserMessage,
  onEditLastUserMessage,
  onCopyAssistantMessage,
  onForkAssistantMessage,
  onOpenFile,
  canOpenReview,
  onOpenReview,
  onOpenTerminal,
  showReasoning = false,
  tasks = emptyTasks,
  onOpenAgents,
  onRunErrorAction,
  onOpenHandoffSession,
  handoffSource,
}: ConversationTranscriptProps): React.JSX.Element {
  usePluginAppResults(parts)
  const showInteractiveUi = useInteractiveUiPreference().enabled === true
  const workflowScroller = useConversationScroller()
  const previousContent = useRef({ messages, parts, runs })
  useLayoutEffect(() => {
    const previous = previousContent.current
    if (
      !sameReferences(previous.messages, messages) ||
      !sameReferences(previous.parts, parts) ||
      !sameReferences(previous.runs, runs)
    )
      workflowScroller?.notifyContentChanged()
    previousContent.current = { messages, parts, runs }
  }, [messages, parts, runs, workflowScroller])
  useEffect(() => {
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; runId: string }>).detail
      if (!detail) return
      const source = findWorkflowSourcePart(parts, detail.sessionId, detail.runId)
      if (source) workflowScroller?.scrollToMessage(source.messageId)
    }
    window.addEventListener("desktop:workflow-source", reveal)
    return () => window.removeEventListener("desktop:workflow-source", reveal)
  }, [parts, workflowScroller])
  const modelCache = useRef<TranscriptModelCache | null>(null)
  const { entries, streamingPart, activity, activeRun, activeRunGrouped } = useTranscriptModel(
    modelCache,
    { messages, parts, runs, running, showReasoning }
  )
  const lastTurn = useMemo(
    () => [...entries].reverse().find((entry) => entry.type === "turn" && !entry.turn.userMessage?.metadata.pendingFollowUp),
    [entries]
  )
  // Supplemental input can split one Run across turns; only its last segment owns live status.
  const runningTurn = useMemo(
    () =>
      activeRun
        ? [...entries]
            .reverse()
            .find((entry) => entry.type === "turn" && entry.turn.runIds.includes(activeRun.id))
        : undefined,
    [entries, activeRun]
  )
  const lastUserMessage = useMemo(
    () =>
      [...entries]
        .reverse()
        .flatMap((entry) =>
          entry.type === "turn" && entry.turn.userMessage ? [entry.turn.userMessage] : []
        )[0],
    [entries]
  )
  const noticeRuns = useMemo(() => selectRunNotices(runs), [runs])
  const modelRetry = useMemo(() => {
    for (const run of runs) {
      if (run.status !== "running" && run.status !== "pending") continue
      const state = readSessionModelRetryState(run.metadata)
      if (state) return state
    }
    return undefined
  }, [runs])
  const preparationLabel = pluginPreparationLabel(activeRun, { messages, parts, inputs, tasks })
  // 这行文字和 orb 动画来自同一个判断，防止文案和动效各说各话。
  const runningActivity: ActivityStep =
    pendingPermissionCount > 0
      ? { label: "等待你确认", orb: "breathing" }
      : modelRetry
        ? { label: "等待重试", orb: "breathing" }
        : preparationLabel !== undefined
          ? { label: preparationLabel, orb: "connecting" }
          : (activity ?? { label: "进行中", orb: "working" })
  const turnDataById = useMemo(
    () => buildTurnData(entries, inputs, runs, noticeRuns, running, lastTurn),
    [entries, inputs, runs, noticeRuns, running, lastTurn]
  )

  const rows = useMemo<TranscriptRow[]>(() => {
    const firstUser = entries.find((entry) => entry.type === "turn" && entry.turn.userMessage)
    let navigationId =
      firstUser?.type === "turn"
        ? (firstUser.turn.userMessage!.inputId ?? firstUser.turn.userMessage!.id)
        : undefined
    const result: TranscriptRow[] = []
    for (const entry of entries) {
      if (entry.type === "system") {
        result.push({
          id: entry.system.id,
          messageIds: [entry.system.id],
          navigationId,
          estimateSize: 80,
        })
        continue
      }
      const turn = entry.turn
      const user = turn.userMessage
      if (user) navigationId = user.inputId ?? user.id
      const textLength = [...turn.userParts, ...turn.assistantParts].reduce(
        (sum, part) => sum + (part.text?.length ?? 0),
        0
      )
      result.push({
        id: turn.id,
        navigationId,
        messageIds: [
          user?.inputId,
          user?.id,
          ...turn.assistantMessages.map((message) => message.id),
        ].filter((id): id is string => Boolean(id)),
        estimateSize: Math.min(1200, Math.max(180, Math.ceil(textLength / 70) * 24 + 100)),
      })
    }
    if (modelRetry)
      result.push({
        id: "conversation-model-retry",
        messageIds: [],
        navigationId,
        estimateSize: 80,
      })
    if (running && !activeRunGrouped)
      result.push({
        id: "conversation-running-status",
        messageIds: [],
        navigationId,
        estimateSize: 32,
      })
    if (messages.length === 0 && !running && noticeRuns.length === 0)
      result.push({ id: "conversation-empty", messageIds: [], estimateSize: 320 })
    return result
  }, [entries, modelRetry, running, activeRunGrouped, messages.length, noticeRuns.length])

  // 外层滚动容器随聊天或加载状态重新挂载，这份初始记录只属于当前聊天。
  const [initialPartIds] = useState(() => new Set(parts.map((part) => part.id)))

  const imageAccess = useConversationImageScope(messages[0]?.sessionId, parts, imageIsCurrent ?? imageCanFeedback, ordinaryImageAccess)
  return (
    <TranscriptAccess.Provider value={ordinaryImageAccess}>
    <ImageGalleryProvider
      getGallery={() =>
        collectConversationImageGallery(messages, parts, imageComposerScope, imageCanFeedback, imageAccess)
      }
      readOnly={!imageComposerScope}
      access={imageAccess}
    >
      <VirtualTranscript
        rows={rows}
        renderRow={(index) => {
          const row = rows[index]!
          const entry = entries[index]
          if (!entry) {
            if (row.id === "conversation-empty")
              return (
                <MessageScrollerItem>
                  <div className="flex min-h-80 items-center justify-center text-sm text-ui-muted">
                    这个会话还没有消息
                  </div>
                </MessageScrollerItem>
              )
            if (row.id === "conversation-model-retry" && modelRetry)
              return (
                <MessageScrollerItem messageId={row.id}>
                  <ModelRetryNotice retry={modelRetry} />
                </MessageScrollerItem>
              )
            return (
              <MessageScrollerItem messageId={row.id}>
                <TaskDuration
                  timing={activeRun ? taskTiming([activeRun]) : { status: "pending" }}
                  label={runningActivity.label}
                  state={runningActivity.orb}
                />
              </MessageScrollerItem>
            )
          }

          if (entry.type === "system") {
            return (
              <MessageScrollerItem messageId={entry.system.id}>
                {entry.system.compactionPhase ? (
                  <ContextCompactionDivider
                    presentation={{
                      kind: "context_compaction",
                      phase: entry.system.compactionPhase,
                    }}
                    parts={entry.system.parts}
                  />
                ) : (
                  <MessageBlock
                    message={entry.system.message}
                    parts={entry.system.parts}
                    streaming={false}
                    onOpenFile={onOpenFile}
                    canOpenReview={canOpenReview}
                    onOpenReview={onOpenReview}
                    onOpenTerminal={onOpenTerminal}
                  />
                )}
              </MessageScrollerItem>
            )
          }
          const data = turnDataById.get(entry.turn.id)!
          const userMessageIsAnchor = entry.turn.userMessage?.id === lastUserMessage?.id
          return (
            <TranscriptTurn
              data={data}
              showInteractiveUi={showInteractiveUi}
              streamingPart={entry === lastTurn ? streamingPart : undefined}
              userMessageIsAnchor={userMessageIsAnchor}
              canEditUserMessage={canEditLastUserMessage && userMessageIsAnchor}
              running={running}
              showRunning={entry === runningTurn}
              showRunningStatus={!runningActivity.renderedInImageCard}
              runningLabel={data.finished ? undefined : runningActivity.label}
              runningState={data.finished ? undefined : runningActivity.orb}
              initialPartIds={initialPartIds}
              tasks={tasks}
              onRunErrorAction={onRunErrorAction}
              onOpenAgents={onOpenAgents}
              onEditLastUserMessage={onEditLastUserMessage}
              onCopyAssistantMessage={onCopyAssistantMessage}
              onForkAssistantMessage={onForkAssistantMessage}
              onOpenFile={onOpenFile}
              canOpenReview={canOpenReview}
              onOpenReview={onOpenReview}
              onOpenTerminal={onOpenTerminal}
              onOpenHandoffSession={onOpenHandoffSession}
              handoffSource={handoffSource}
            />
          )
        }}
      />
    </ImageGalleryProvider>
    </TranscriptAccess.Provider>
  )
})

interface TranscriptTurnData {
  turn: ConversationTurn
  plan: ReturnType<typeof planTurnBlocks>
  inputItems?: DesktopSessionInput["items"]
  turnRuns: DesktopSessionRun[]
  turnFailures: DesktopSessionRun[]
  turnUsageRuns: DesktopSessionRun[]
  timing: ReturnType<typeof taskTiming>
  finished: boolean
  interactiveUiMessageIds?: ReadonlySet<string>
  observations: NonNullable<ReturnType<typeof readWorkspaceChangesMetadata>>[]
}

// These indexes and summaries stay unchanged during text-only updates.
function buildTurnData(
  entries: ConversationEntry[],
  inputs: DesktopSessionInput[],
  runs: DesktopSessionRun[],
  noticeRuns: DesktopSessionRun[],
  running: boolean,
  lastTurn: ConversationEntry | undefined
): Map<string, TranscriptTurnData> {
  const runsById = new Map(runs.map((run, index) => [run.id, { run, index }]))
  const inputsById = new Map(inputs.map((input) => [input.id, input]))
  const noticeIds = new Set(noticeRuns.map((run) => run.id))
  const noticesByInputId = new Map<string, DesktopSessionRun[]>()
  for (const run of noticeRuns) {
    if (!run.inputId) continue
    const group = noticesByInputId.get(run.inputId) ?? []
    group.push(run)
    noticesByInputId.set(run.inputId, group)
  }
  const compareRunOrder = (left: DesktopSessionRun, right: DesktopSessionRun): number =>
    runsById.get(left.id)!.index - runsById.get(right.id)!.index
  const result = new Map<string, TranscriptTurnData>()
  for (const entry of entries) {
    if (entry.type !== "turn") continue
    const turn = entry.turn
    const turnRuns = turn.runIds
      .flatMap((id) => {
        const item = runsById.get(id)
        return item ? [item.run] : []
      })
      .sort(compareRunOrder)
    const failures = new Map(
      turnRuns.filter((run) => noticeIds.has(run.id)).map((run) => [run.id, run])
    )
    for (const run of noticesByInputId.get(turn.inputId ?? "") ?? []) failures.set(run.id, run)
    const timing = taskTiming(turnRuns)
    const interactiveUiMessageIds = turn.assistantMessages.flatMap((message) => {
      const run = message.runId ? runsById.get(message.runId)?.run : undefined
      const input = run?.inputId ? inputsById.get(run.inputId) : undefined
      return run?.status === "completed" && input?.metadata.replyPresentation === INTERACTIVE_UI_REPLY_FORMAT
        ? [message.id]
        : []
    })
    result.set(turn.id, {
      turn,
      plan: planTurnBlocks(turn, { streaming: running && entry === lastTurn }),
      inputItems: turn.userMessage?.inputId
        ? inputsById.get(turn.userMessage.inputId)?.items
        : undefined,
      turnRuns,
      turnFailures: [...failures.values()].sort(compareRunOrder),
      turnUsageRuns: import.meta.env.DEV
        ? turnRuns.filter((run) => readSessionModelUsage(run.metadata)?.incomplete)
        : [],
      timing,
      finished: Boolean(timing && timing.status !== "pending" && timing.status !== "running"),
      ...(interactiveUiMessageIds.length ? { interactiveUiMessageIds: new Set(interactiveUiMessageIds) } : {}),
      observations: turnRuns.flatMap((run) => {
        const observation = readWorkspaceChangesMetadata(run.metadata.workspaceChanges)
        return observation ? [observation] : []
      }),
    })
  }
  return result
}

/** 工具组之后的下一条 assistant 消息已结束且不含工具调用时，当前组才显示完成摘要。 */
function nextAssistantIsTextOnly(items: TurnBlockPlanItem[], index: number): boolean {
  for (let next = index + 1; next < items.length; next++) {
    const item = items[next]!
    if (item.kind !== "assistant") continue
    return (
      !item.streaming &&
      item.parts.some((part) => part.type === "text" && Boolean(part.text?.trim())) &&
      item.parts.every((part) => part.status !== "running" && part.status !== "pending") &&
      !item.parts.some((part) => part.type === "tool" || part.type === "tool_result" || isGeneratedImagePart(part))
    )
  }
  return false
}

type TranscriptTurnProps = Pick<
  ConversationTranscriptProps,
  | "onEditLastUserMessage"
  | "onCopyAssistantMessage"
  | "onForkAssistantMessage"
  | "onOpenFile"
  | "canOpenReview"
  | "onOpenReview"
  | "onOpenTerminal"
  | "onOpenAgents"
  | "onRunErrorAction"
  | "onOpenHandoffSession"
  | "handoffSource"
> & {
  data: TranscriptTurnData
  showInteractiveUi: boolean
  streamingPart?: DesktopSessionPart
  userMessageIsAnchor: boolean
  canEditUserMessage: boolean
  running: boolean
  showRunning: boolean
  showRunningStatus: boolean
  runningLabel?: string
  runningState?: OrbState
  initialPartIds: ReadonlySet<string>
  tasks: DesktopSessionTask[]
}

const TranscriptTurn = memo(function TranscriptTurn({
  data,
  showInteractiveUi,
  streamingPart,
  userMessageIsAnchor,
  canEditUserMessage,
  running,
  showRunning,
  showRunningStatus,
  runningLabel,
  runningState,
  initialPartIds,
  tasks,
  onOpenAgents,
  onRunErrorAction,
  onEditLastUserMessage,
  onCopyAssistantMessage,
  onForkAssistantMessage,
  onOpenFile,
  canOpenReview,
  onOpenReview,
  onOpenTerminal,
  onOpenHandoffSession,
  handoffSource,
}: TranscriptTurnProps): React.JSX.Element {
  const { turn, turnRuns, timing, finished, turnFailures, turnUsageRuns } = data
  const scroller = useConversationScroller()
  const handoffAccess = useContext(TranscriptAccess)
  const [editingUserMessage, setEditingUserMessage] = useState(false)
  const handleRunErrorAction = (action: RunErrorAction): void | Promise<void> => {
    if (action !== "input") return onRunErrorAction?.(action)
    if (turn.userMessage) {
      scroller?.scrollToMessage(turn.userMessage.id)
      if (canEditUserMessage) setEditingUserMessage(true)
    } else return onRunErrorAction?.(action)
  }
  const [animationBaseline] = useState(() =>
    scroller?.presentedTurns.has(turn.id)
      ? new Set([...initialPartIds, ...turn.assistantParts.map((part) => part.id)])
      : initialPartIds
  )
  useLayoutEffect(() => {
    scroller?.presentedTurns.add(turn.id)
  }, [scroller, turn.id])
  const userMessage = turn.userMessage
  const pendingFollowUp = userMessage?.metadata.pendingFollowUp
  const turnPlan = useMemo(
    () => (streamingPart ? replacePlannedPart(data.plan, streamingPart) : data.plan),
    [data.plan, streamingPart]
  )
  const lastAssistantKey = [...turnPlan].reverse().find((item) => item.kind === "assistant")?.key
  const firstAssistantKey = turnPlan.find((item) => item.kind === "assistant")?.key
  return (
    <>
      {userMessage ? (
        <MessageScrollerItem
          messageId={userMessage.inputId ?? userMessage.id}
          scrollAnchor={userMessageIsAnchor}
          className="pt-2"
        >
          <ContentEntrance animate={userMessage.metadata.optimistic === true}>
            <MessageBlock
              message={userMessage}
              inputItems={data.inputItems}
              parts={turn.userParts}
              streaming={false}
              userActions={{
                canEdit: canEditUserMessage,
                editing: editingUserMessage,
                onEditingChange: setEditingUserMessage,
                onEdit: (content) => onEditLastUserMessage(userMessage.id, content),
              }}
              onOpenFile={onOpenFile}
              canOpenReview={canOpenReview}
              onOpenReview={onOpenReview}
              onOpenTerminal={onOpenTerminal}
            />
            {pendingFollowUp === "submitting" || pendingFollowUp === "accepted" ? (
              <p role="status" className="mt-1 text-right text-xs text-muted-foreground">
                {pendingFollowUp === "submitting" ? "正在发送" : "等候进入当前回复"}
              </p>
            ) : null}
            {handoffAccess && handoffSource && handoffSource.inputId === userMessage.inputId && onOpenHandoffSession ? (
              <div className="mt-1 flex justify-end">
                <Button type="button" variant="ghost" size="sm" aria-label="来源会话" onClick={() => void onOpenHandoffSession(handoffSource.sessionId)}>
                  来自 {handoffSource.title}
                </Button>
              </div>
            ) : null}
          </ContentEntrance>
        </MessageScrollerItem>
      ) : null}
      <TurnProcess
        turnId={turn.id}
        plan={turnPlan}
        timing={timing}
        tasks={tasks}
        canCollapse={
          turnRuns.length > 0 &&
          turnRuns.every((run) => run.status !== "pending" && run.status !== "running") &&
          !turnPlan.some((item) => item.streaming)
        }
      >
        {(items, folded) =>
          items.map((item, itemIndex) =>
            item.kind === "divider" && item.phase ? (
              <MessageScrollerItem key={item.key} messageId={item.messageId}>
                <ContextCompactionDivider
                  presentation={{ kind: "context_compaction", phase: item.phase }}
                  parts={item.parts}
                />
              </MessageScrollerItem>
            ) : (
              <MessageScrollerItem
                key={item.key}
                messageId={item.messageId}
                className="group/msg min-w-0"
              >
                {item.key === firstAssistantKey && !folded && finished ? (
                  <TaskDuration timing={timing} placement="header" />
                ) : null}
                <AssistantMessage
                  parts={item.parts}
                  summaryParts={item.summaryParts}
                  observations={data.observations}
                  showObservations={item.key === lastAssistantKey}
                  showToolSummary={
                    !running ||
                    finished ||
                    !showRunning ||
                    nextAssistantIsTextOnly(items, itemIndex)
                  }
                  streaming={item.streaming}
                  interactiveUiMessageIds={showInteractiveUi ? data.interactiveUiMessageIds : undefined}
                  initialPartIds={animationBaseline}
                  tasks={tasks}
                  onOpenAgents={onOpenAgents}
                  onOpenFile={onOpenFile}
                  canOpenReview={canOpenReview}
                  onOpenReview={onOpenReview}
                  onOpenTerminal={onOpenTerminal}
                />
                {item.key === lastAssistantKey && !folded && !finished && showRunning && showRunningStatus ? (
                  <TaskDuration timing={timing} label={runningLabel} state={runningState} />
                ) : null}
                {item.showActions && !item.parts.some(isToolGenerationPresentation) ? (
                  <AssistantMessageActions
                    message={turn.assistantMessages.at(-1)}
                    content={messageTextContent(
                      folded ? items.flatMap((block) => block.parts) : turn.assistantParts
                    )}
                    disabled={false}
                    onCopy={onCopyAssistantMessage}
                    onFork={onForkAssistantMessage}
                  />
                ) : null}
                {item.key === lastAssistantKey &&
                (turnUsageRuns.length > 0 || turnFailures.length > 0) ? (
                  <div className="mt-3 flex flex-col gap-3">
                    {turnUsageRuns.map((run) => (
                      <ModelUsageNotice key={run.id} metadata={run.metadata} />
                    ))}
                    {turnFailures.map((run) => (
                      <RunErrorNotice
                        key={run.id}
                        error={run.error}
                        onAction={onRunErrorAction ? handleRunErrorAction : undefined}
                      />
                    ))}
                  </div>
                ) : null}
              </MessageScrollerItem>
            )
          )
        }
      </TurnProcess>
      {handoffAccess && onOpenHandoffSession ? turn.assistantParts.map((part) =>
        part.type === "tool" && part.toolName === "SessionHandoff" && part.toolUseId === part.id &&
        readSessionHandoff(part.metadata.sessionHandoff) ? (
          <MessageScrollerItem key={part.id} messageId={`handoff-${part.id}`}>
            <SessionHandoffCard part={part} access={handoffAccess} onOpenSession={onOpenHandoffSession} />
          </MessageScrollerItem>
        ) : null
      ) : null}
      {lastAssistantKey === undefined ? (
        <>
          {timing && (finished || showRunning) ? (
            <MessageScrollerItem messageId={`${turn.id}-duration`}>
              <TaskDuration
                timing={timing}
                label={runningLabel}
                state={runningState}
                placement={finished ? "header" : "footer"}
              />
            </MessageScrollerItem>
          ) : null}
          {turnUsageRuns.map((run) => (
            <MessageScrollerItem key={`usage-${run.id}`} messageId={`usage-${run.id}`}>
              <ModelUsageNotice metadata={run.metadata} />
            </MessageScrollerItem>
          ))}
          {turnFailures.map((run) => (
            <MessageScrollerItem key={run.id} messageId={`run-error-${run.id}`}>
              <RunErrorNotice
                error={run.error}
                onAction={onRunErrorAction ? handleRunErrorAction : undefined}
              />
            </MessageScrollerItem>
          ))}
        </>
      ) : null}
    </>
  )
})

interface TranscriptModelCache {
  messages: DesktopSessionMessage[]
  parts: DesktopSessionPart[]
  runs: DesktopSessionRun[]
  running: boolean
  showReasoning: boolean
  visibleParts: DesktopSessionPart[]
  entries: ConversationEntry[]
  visiblePartIds: Set<string>
  lastAssistantMessageId?: string
  activity?: ActivityStep
  activeRun?: DesktopSessionRun
  activeRunGrouped: boolean
  streamingPart?: DesktopSessionPart
}

type TranscriptModelInput = Pick<
  TranscriptModelCache,
  "messages" | "parts" | "runs" | "running" | "showReasoning"
>

function useTranscriptModel(
  cacheRef: React.MutableRefObject<TranscriptModelCache | null>,
  input: TranscriptModelInput
): {
  entries: ConversationEntry[]
  streamingPart?: DesktopSessionPart
  activity?: ActivityStep
  activeRun?: DesktopSessionRun
  activeRunGrouped: boolean
} {
  const previous = cacheRef.current
  if (
    previous &&
    previous.running === input.running &&
    previous.showReasoning === input.showReasoning &&
    sameReferences(previous.messages, input.messages) &&
    sameReferences(previous.runs, input.runs)
  ) {
    const updatedPart = findSingleTextAppend(previous.parts, input.parts)
    const canReuse =
      updatedPart === null ||
      (updatedPart !== undefined &&
        previous.lastAssistantMessageId === updatedPart.messageId &&
        (previous.visiblePartIds.has(updatedPart.id) ||
          (updatedPart.type === "reasoning" && !input.showReasoning)) &&
        (!previous.streamingPart ||
          previous.streamingPart.id === updatedPart.id ||
          !previous.visiblePartIds.has(updatedPart.id)))
    if (canReuse) {
      // 普通重渲染或隐藏思考更新也要保留上次已显示的文本。
      const streamingPart =
        updatedPart && previous.visiblePartIds.has(updatedPart.id)
          ? updatedPart
          : previous.streamingPart
      cacheRef.current = {
        ...input,
        visibleParts: previous.visibleParts,
        entries: previous.entries,
        visiblePartIds: previous.visiblePartIds,
        lastAssistantMessageId: previous.lastAssistantMessageId,
        activity: previous.activity,
        activeRun: previous.activeRun,
        activeRunGrouped: previous.activeRunGrouped,
        streamingPart,
      }
      return {
        entries: previous.entries,
        activity: previous.activity,
        activeRun: previous.activeRun,
        activeRunGrouped: previous.activeRunGrouped,
        streamingPart,
      }
    }
  }

  const visibleParts = visibleTranscriptParts(input.parts, input.showReasoning)
  const presentation = input.running
    ? withToolGenerationPresentation(input.runs, input.messages, visibleParts)
    : { messages: input.messages, parts: visibleParts }
  const entries = buildConversationEntries(presentation.messages, presentation.parts, input.runs)
  const activity = conversationActivity(input.runs, input.messages, input.parts)
  const activeRun =
    input.runs.find((run) => run.status === "running") ??
    input.runs.find((run) => run.status === "pending")
  const activeRunGrouped = Boolean(
    activeRun &&
    entries.some((entry) => entry.type === "turn" && entry.turn.runIds.includes(activeRun.id))
  )
  cacheRef.current = {
    ...input,
    visibleParts,
    entries,
    visiblePartIds: new Set(visibleParts.map((part) => part.id)),
    lastAssistantMessageId: findLastAssistantMessageId(entries),
    activity,
    activeRun,
    activeRunGrouped,
  }
  return { entries, activity, activeRun, activeRunGrouped }
}

function findSingleTextAppend(
  previous: DesktopSessionPart[],
  next: DesktopSessionPart[]
): DesktopSessionPart | null | undefined {
  if (previous.length !== next.length) return undefined
  let updated: DesktopSessionPart | undefined
  for (let index = 0; index < previous.length; index++) {
    const before = previous[index]!
    const after = next[index]!
    if (before === after) continue
    if (updated || !isTextAppend(before, after)) return undefined
    updated = after
  }
  return updated ?? null
}

function isTextAppend(previous: DesktopSessionPart, next: DesktopSessionPart): boolean {
  if (
    (next.type !== "text" && next.type !== "reasoning") ||
    isGeneratedImagePart(next) ||
    previous.type !== next.type ||
    previous.id !== next.id ||
    previous.sessionId !== next.sessionId ||
    previous.messageId !== next.messageId ||
    previous.seq !== next.seq ||
    previous.status !== next.status ||
    previous.toolUseId !== next.toolUseId ||
    previous.toolName !== next.toolName ||
    previous.input !== next.input ||
    previous.output !== next.output ||
    previous.bodyView !== next.bodyView ||
    previous.isError !== next.isError ||
    previous.metadata !== next.metadata ||
    previous.createdAt !== next.createdAt
  )
    return false
  const previousText = previous.text ?? ""
  return typeof next.text === "string" && next.text.startsWith(previousText)
}

function findLastAssistantMessageId(entries: ConversationEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (entry.type !== "turn") continue
    const id = entry.turn.assistantMessages.at(-1)?.id
    if (id) return id
  }
  return undefined
}

function sameReferences<T>(previous: readonly T[], next: readonly T[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  return previous.every((item, index) => item === next[index])
}

function replacePlannedPart(
  plan: ReturnType<typeof planTurnBlocks>,
  part: DesktopSessionPart
): ReturnType<typeof planTurnBlocks> {
  return plan.map((item) => {
    if (item.kind !== "assistant" || item.messageId !== part.messageId) return item
    const index = item.parts.findIndex((candidate) => candidate.id === part.id)
    if (index < 0) return item
    const parts = [...item.parts]
    parts[index] = part
    return { ...item, parts }
  })
}
