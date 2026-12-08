export { type ScheduledTaskStatus, type ScheduledTaskDestination, type ScheduledTaskExecutionMode, type ScheduledRecurrenceFormat, type ScheduledOverlapPolicy, type ScheduledMissedRunPolicy, type ScheduledPermissionProfile, type ScheduledStopPolicy, type ScheduledTaskRecord, type ScheduledTaskStatusSummary, type ScheduledRunCause, type ScheduledRunStatus, type ScheduledRunRecord } from "@vykor/domain-contracts/schedules";
export type { ScheduledRunRequestAccepted, ScheduledRunRequestResult } from "@vykor/domain-contracts/schedules";
import type { ScheduledRunRecord, ScheduledTaskStatus, ScheduledTaskDestination, ScheduledTaskExecutionMode, ScheduledRecurrenceFormat, ScheduledOverlapPolicy, ScheduledMissedRunPolicy, ScheduledPermissionProfile, ScheduledStopPolicy, ScheduledTaskRecord } from "@vykor/domain-contracts/schedules";
import type { ActivityReminder } from "../session/session-activity.js";

export interface ScheduledActivityUpdate {
  libraryID: string;
  cursor: number;
  delivery: "baseline" | "live" | "catchup";
  generation?: string;
  rewound?: boolean;
  reminders?: ActivityReminder[];
  runs: ScheduledRunRecord[];
  eventType?: string;
  previousStatus?: string;
  removedTaskId?: string;
}
export interface CreateScheduledTaskInput {
  id?: string;
  name: string;
  description?: string;
  prompt: string;
  recurrence: string;
  recurrenceFormat: ScheduledRecurrenceFormat;
  timezone: string;
  status?: ScheduledTaskStatus;
  destination: ScheduledTaskDestination;
  sessionId?: string;
  projectPaths?: string[];
  executionMode?: ScheduledTaskExecutionMode;
  model?: string;
  effort?: string;
  skillNames?: string[];
  pluginNames?: string[];
  permissionProfile?: ScheduledPermissionProfile;
  overlapPolicy?: ScheduledOverlapPolicy;
  missedRunPolicy?: ScheduledMissedRunPolicy;
  stopPolicy?: ScheduledStopPolicy;
  createdBy?: ScheduledTaskRecord["createdBy"];
  createdFromSessionId?: string;
  nextRunAt?: number;
}

export type UpdateScheduledTaskInput = Partial<
  Omit<CreateScheduledTaskInput, "id" | "nextRunAt">
> & {
  lastRunAt?: number | null;
  nextRunAt?: number | null;
  runCount?: number;
};

export type UpdateScheduledTaskRequest = UpdateScheduledTaskInput & { expectedUpdatedAt: number };

export interface ScheduledTaskCreateRequest {
  libraryID: string;
  requestId: string;
}

export type ScheduledTaskCreateRequestResult =
  | { status: "not_received" }
  | { status: "accepted"; task?: ScheduledTaskRecord };
