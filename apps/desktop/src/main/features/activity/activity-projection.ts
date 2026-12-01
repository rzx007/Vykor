import type { ScheduledRunRecord } from "@vykor/protocol"
import type { DesktopExecutionState, DesktopScheduledActivity } from "@shared/activity-types"

export function projectScheduledActivity(
  run: ScheduledRunRecord,
  activitySeq: number
): DesktopScheduledActivity {
  const executionState: DesktopExecutionState =
    run.status === "queued" || run.status === "running"
      ? "running"
      : run.status === "needs_attention"
        ? "needs_input"
        : run.status === "failed"
          ? "failed"
          : run.status === "interrupted"
            ? "interrupted"
            : run.status === "skipped"
              ? "idle"
              : "completed"
  return {
    taskId: run.taskId,
    run,
    executionState,
    attentionState: run.unread ? "unread" : "read",
    activitySeq,
    updatedAt: run.updatedAt,
  }
}
