import type {
  CreateScheduledTaskInput,
  ScheduledRunRecord,
  ScheduledTaskRecord,
  ScheduledTaskStatusSummary,
  UpdateScheduledTaskInput,
} from "@vykor/protocol"
import type { PreparedScheduleRun, ScheduledRunRequestAccepted, ScheduledRunRequestResult } from "@rzx/client"

export type DesktopScheduledTask = ScheduledTaskRecord
export type DesktopScheduledRun = ScheduledRunRecord
export type DesktopScheduledStatus = ScheduledTaskStatusSummary
export type CreateDesktopScheduledTaskInput = CreateScheduledTaskInput
export type UpdateDesktopScheduledTaskInput = UpdateScheduledTaskInput
export type UpdateDesktopScheduledTaskRequest = UpdateScheduledTaskInput & { expectedUpdatedAt: number }

export interface RunDesktopScheduledTaskInput {
  taskId: string
  recovery?: string
}

export type RunDesktopScheduledTaskResult =
  | ScheduledRunRequestAccepted
  | { status: "pending"; target: PreparedScheduleRun }

export type ReconcileDesktopScheduledRunResult = ScheduledRunRequestResult | { status: "library_changed" }

export interface ListDesktopScheduledRunsInput {
  taskId?: string
  unread?: boolean
  limit?: number
}
