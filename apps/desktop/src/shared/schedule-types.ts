import type {
  CreateScheduledTaskInput,
  ScheduledRunRecord,
  ScheduledTaskRecord,
  ScheduledTaskStatusSummary,
  UpdateScheduledTaskInput,
} from "@vykor/protocol"

export type DesktopScheduledTask = ScheduledTaskRecord
export type DesktopScheduledRun = ScheduledRunRecord
export type DesktopScheduledStatus = ScheduledTaskStatusSummary
export type CreateDesktopScheduledTaskInput = CreateScheduledTaskInput
export type UpdateDesktopScheduledTaskInput = UpdateScheduledTaskInput
