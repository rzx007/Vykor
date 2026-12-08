import type { SessionRecord } from "./session.js";

export const SESSION_ACTIVITY_FEATURE = "scopedSessionActivity";

export type SessionActivityState = "idle" | "running" | "needs_input" | "completed" | "failed" | "interrupted";

export interface SessionActivitySummary {
  session: SessionRecord;
  executionState: SessionActivityState;
  activitySeq: number;
  updatedAt: number;
  runId?: string;
  permissionId?: string;
  attentionId?: string;
  /** The scheduler owns the terminal notification for this run. */
  scheduled?: boolean;
}

export interface SessionActivityUpdate {
  libraryID: string;
  cursor: number;
  delivery: "baseline" | "live" | "catchup";
  generation?: string;
  rewound?: boolean;
  reminders?: ActivityReminder[];
  sessions: SessionActivitySummary[];
  eventType?: string;
  removedSessionIds?: string[];
  outsideScopeSessionIds?: string[];
}

/** A permitted notification transition, with no tool, message, or Goal content. */
export interface ActivityReminder {
  id: string;
  status: "completed" | "failed" | "needs_input";
  sessionId?: string;
  permissionId?: string;
  attentionId?: string;
}
