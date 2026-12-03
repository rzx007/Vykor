import type { SessionGoal } from "./session-goals.js";
import type { SessionActivityState, SessionActivitySummary } from "./session-activity.js";
import type { PermissionRequestRecord, SessionRecord, SessionRunRecord } from "./session.js";

export function visiblePendingPermission(item: PermissionRequestRecord): boolean {
  if (item.status !== "pending" || typeof item.payload.reusedApprovalRequestId === "string" &&
      item.payload.reusedApprovalRequestId) return false;
  const review = item.payload.approvalReview;
  const status = review && typeof review === "object" && "status" in review ? review.status : undefined;
  return status !== "reviewing" && status !== "approved" && status !== "denied";
}

export function projectSessionActivitySummary(
  session: SessionRecord,
  activitySeq: number,
  run?: SessionRunRecord,
  permission?: PermissionRequestRecord,
  goal?: SessionGoal,
): SessionActivitySummary {
  // A later ordinary prompt owns its own result, even when the last goal remains in history.
  const currentGoal = goal?.sessionId === session.id &&
    (!run || run.metadata.goalId === goal.id || run.createdAt < goal.createdAt) ? goal : undefined;
  const goalActivity = currentGoal ? projectGoalActivity(currentGoal, run) : undefined;
  return {
    session,
    activitySeq,
    executionState: permission ? "needs_input" : goalActivity?.executionState ?? projectSessionRunStatus(session, run),
    updatedAt: Math.max(session.updatedAt, currentGoal?.updatedAt ?? 0),
    ...(run && { runId: run.id }),
    ...(permission ? { permissionId: permission.id } : goalActivity?.attentionId ? { attentionId: goalActivity.attentionId } : {}),
    ...(typeof run?.metadata.scheduledRunId === "string" && run.metadata.scheduledRunId.length > 0 && { scheduled: true }),
  };
}

function projectSessionRunStatus(session: SessionRecord, run?: SessionRunRecord) {
  if (run?.status === "pending" || run?.status === "running" || !run && session.status === "running") return "running";
  if (run?.status === "completed") return "completed";
  if (run?.status === "failed" || !run && session.status === "error") return "failed";
  if (run?.status === "interrupted") return "interrupted";
  return "idle";
}

function projectGoalActivity(
  goal: SessionGoal,
  run: SessionRunRecord | undefined
): { executionState: SessionActivityState; attentionId?: string } | undefined {
  if (goal.status === "active") {
    // Goal settlement runs after the round's terminal event has already been published.
    if (run?.status === "failed" || run?.status === "interrupted") return undefined
    return { executionState: "running" }
  }
  if (goal.status === "completed") return { executionState: "completed" }
  if (goal.status === "cancelled") return { executionState: "interrupted" }
  if (goal.status === "waiting_user") {
    if (goal.wait?.kind === "user")
      return {
        executionState: "needs_input",
        attentionId: `goal:${goal.id}:question:${goal.wait.questionId}`,
      }
    // Approval attention belongs to the live permission, not a possibly resolved wait.
    return { executionState: "running" }
  }
  if (goal.status === "paused") {
    const code = goal.stopReason?.code
    if (code === "user_paused" || code === "user_cancelled" || code === "updating_objective")
      return { executionState: "interrupted" }
    if (
      code === "run_error" ||
      code === "external_failed" ||
      code === "wait_invalid" ||
      code === "wait_timeout"
    )
      return { executionState: "failed" }
  }
  return {
    executionState: "needs_input",
    attentionId: `goal:${goal.id}:${goal.objectiveVersion}:${goal.status}:${goal.revision}`,
  }
}
