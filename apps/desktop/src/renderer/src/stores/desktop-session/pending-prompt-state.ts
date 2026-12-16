import type { DesktopSessionView, SessionUserInputItem } from "@shared/session-types"
import { readSkillInstallRequest } from "@vykor/protocol"
import type { DesktopSessionRuntime, PendingPromptSubmission, QueuedPromptAction } from "./types"

export const FOLLOW_UP_TARGET_UNAVAILABLE = "这条补充未送达当前回复。请核对会话状态后重新发送。"

export function promptQueueOnlyReason(
  attachmentCount: number,
  items: readonly SessionUserInputItem[],
  flags: { pluginContext?: boolean; observation?: boolean; structuredOutput?: boolean }
): string | undefined {
  if (attachmentCount > 0) return "附件需要排队发送"
  if (readSkillInstallRequest(items)) return "安装技能需要排队发送"
  if (
    flags.pluginContext ||
    items.some((item) => item.type === "capability" || (item.type === "skill" && item.source === "plugin"))
  ) {
    return "插件内容需要排队发送"
  }
  if (flags.observation) return "观察会话需要排队发送"
  const firstItem = items[0]
  if (firstItem?.type === "text" && /^\/check(?:[ \t]|\r?\n|$)/u.test(firstItem.text)) {
    return "验收任务需要排队发送"
  }
  if (flags.structuredOutput) return "结构化输出需要排队发送"
  return undefined
}

export function isTranscriptFollowUp(submission: PendingPromptSubmission): boolean {
  return submission.delivery === "steer" && submission.placement === "transcript"
}

export function classifyFollowUps(view: Pick<DesktopSessionView, "inputs" | "runs">) {
  const runsById = new Map(view.runs.map(run => [run.id, run]))
  const failedPromotions = new Set<string>()
  const failedSteers = new Set<string>()
  for (const run of view.runs) {
    if (!run.inputId) continue
    if (run.metadata.steerDeliveryFailed === true) failedSteers.add(run.inputId)
    const promotion = run.metadata.promotion as { kind?: string } | undefined
    if (run.status === "interrupted" && promotion?.kind === "failed") failedPromotions.add(run.inputId)
  }

  const statuses = new Map<string, "applied" | "waiting" | "failed">()
  for (const input of view.inputs) {
    if (input.delivery === "queue") {
      if (failedPromotions.has(input.id)) statuses.set(input.id, "failed")
      continue
    }
    const target = input.metadata.steerTargetRunId
    if (typeof target !== "string") continue
    const run = runsById.get(target)
    const applied = run?.metadata.appliedInputState as { inputIds?: string[] } | undefined
    if (applied?.inputIds?.includes(input.id)) {
      statuses.set(input.id, "applied")
    } else {
      const terminal = run && run.status !== "pending" && run.status !== "running"
      statuses.set(input.id, terminal || failedSteers.has(input.id) ? "failed" : "waiting")
    }
  }
  return statuses
}

export function classifyPromptPlacement(
  view: DesktopSessionView | null,
  runtime: DesktopSessionRuntime,
  sessionId: string
): "transcript" | "queue" {
  return sessionViewHasInFlightRun(view, sessionId) || hasUnconfirmedSubmission(runtime, sessionId)
    ? "queue"
    : "transcript"
}

export function updatePendingPromptSubmission(
  submissions: Record<string, PendingPromptSubmission>,
  submissionId: string,
  update: (submission: PendingPromptSubmission) => PendingPromptSubmission
): Record<string, PendingPromptSubmission> {
  const submission = submissions[submissionId]
  return submission ? { ...submissions, [submissionId]: update(submission) } : submissions
}

export function removePendingPromptSubmission(
  submissions: Record<string, PendingPromptSubmission>,
  submissionId: string
): Record<string, PendingPromptSubmission> {
  if (!submissions[submissionId]) return submissions
  const remaining = { ...submissions }
  delete remaining[submissionId]
  return remaining
}

export function reconcilePendingPromptSubmissions(
  submissions: Record<string, PendingPromptSubmission>,
  view: DesktopSessionView
): Record<string, PendingPromptSubmission> {
  const confirmedInputIds = new Set(view.inputs.map((input) => input.id))
  const visibleMessageIds = new Set(
    view.parts
      .filter((part) => part.type === "text" || part.type === "attachment")
      .map((part) => part.messageId)
  )
  const projectedInputIds = new Set(
    view.messages.flatMap((message) =>
      message.role === "user" && message.inputId && visibleMessageIds.has(message.id)
        ? [message.inputId]
        : []
    )
  )
  // 取消的排队任务不会生成正文，收到任务结束状态后也应清理本地占位。
  const finishedInputIds = new Set(
    view.runs
      .filter((run) => run.status !== "pending" && run.status !== "running")
      .map((run) => run.inputId)
  )
  const followUps = Object.values(submissions).some(isTranscriptFollowUp)
    ? classifyFollowUps(view)
    : undefined
  return Object.fromEntries(
    Object.entries(submissions).flatMap(([id, submission]) => {
      if (submission.sessionId !== view.session.id || submission.libraryID && submission.libraryID !== view.libraryID)
        return [[id, submission]]
      if (projectedInputIds.has(id) || finishedInputIds.has(id) || followUps?.get(id) === "failed") return []
      if (confirmedInputIds.has(id)) {
        return [[id, { ...submission, phase: "accepted" as const, error: undefined }]]
      }
      return [[id, submission]]
    })
  )
}

export function reconcileQueuedPromptActions(
  actions: Record<string, QueuedPromptAction>,
  view: DesktopSessionView
): Record<string, QueuedPromptAction> {
  return Object.fromEntries(
    Object.entries(actions).filter(([, action]) => {
      if (action.sessionId !== view.session.id) return true
      const run = view.runs.find((candidate) => candidate.id === action.runId)
      return !run || run.status === "pending"
    })
  )
}

export function queuedPromptActionConfirmed(
  view: DesktopSessionView | null,
  action: QueuedPromptAction
): boolean {
  if (view?.session.id !== action.sessionId) return false
  const run = view.runs.find((candidate) => candidate.id === action.runId)
  return Boolean(run && run.status !== "pending")
}

export function queuedPromptActionKey(sessionId: string, runId: string): string {
  return `${sessionId}:${runId}`
}

function sessionViewHasInFlightRun(view: DesktopSessionView | null, sessionId: string): boolean {
  if (!view || view.session.id !== sessionId) return false
  return (
    view.session.status === "running" ||
    view.runs.some((run) => run.status === "pending" || run.status === "running")
  )
}

function hasUnconfirmedSubmission(runtime: DesktopSessionRuntime, sessionId: string): boolean {
  return Object.values(runtime.pendingPromptSubmissions).some(
    (submission) => submission.sessionId === sessionId && submission.phase !== "failed"
  )
}
