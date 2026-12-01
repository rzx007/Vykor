import type { VykorClientState, SessionGoal } from "@rzx/client"
import { projectSessionActivitySummary, visiblePendingPermission } from "@vykor/protocol"
import type { DesktopSessionActivity } from "@shared/activity-types"

export function projectSessionActivity(
  state: VykorClientState,
  sessionId: string,
  activitySeq: number,
  goal?: SessionGoal,
): DesktopSessionActivity | undefined {
  const bucket = state.buckets[sessionId]
  if (!bucket?.session) return
  const permission = Object.values(bucket.permissions).filter(visiblePendingPermission)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const run = Object.values(bucket.runs).sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]
  return { ...projectSessionActivitySummary(bucket.session, activitySeq, run, permission, goal), attentionState: "read" }
}
