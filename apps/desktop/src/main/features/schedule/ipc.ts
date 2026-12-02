import { IpcChannels } from "../../../shared/ipc-channels"
import type {
  CreateDesktopScheduledTaskInput,
  ListDesktopScheduledRunsInput,
  UpdateDesktopScheduledTaskRequest,
} from "../../../shared/schedule-types"
import type { IpcContribution } from "../../core/ipc/types"
import { desktopScheduleService } from "./schedule-service"

export const scheduleIpcContribution: IpcContribution = {
  id: "schedule",
  register() {
    return [
      { channel: IpcChannels.scheduleStatus, handler: () => desktopScheduleService.status() },
      { channel: IpcChannels.scheduleList, handler: () => desktopScheduleService.list() },
      {
        channel: IpcChannels.scheduleCreate,
        handler: (_event, input) =>
          desktopScheduleService.create(input as CreateDesktopScheduledTaskInput),
      },
      {
        channel: IpcChannels.scheduleUpdate,
        handler: (_event, id, input) =>
          desktopScheduleService.update(String(id), input as UpdateDesktopScheduledTaskRequest),
      },
      {
        channel: IpcChannels.scheduleRemove,
        handler: (_event, id) => desktopScheduleService.remove(String(id)),
      },
      {
        channel: IpcChannels.scheduleRunNow,
        handler: (event, input) => desktopScheduleService.runNow(event.sender, parseRunTarget(input)),
      },
      {
        channel: IpcChannels.schedulePendingRuns,
        handler: (event) => desktopScheduleService.pendingRuns(event.sender),
      },
      {
        channel: IpcChannels.scheduleReconcileRun,
        handler: (event, input) => {
          const { taskId, recovery } = parseRunTarget(input)
          if (!recovery) throw new Error("请提供原定时运行的核对引用。")
          return desktopScheduleService.reconcileRun(event.sender, { taskId, recovery })
        },
      },
      {
        channel: IpcChannels.scheduleListRuns,
        handler: (_event, input) =>
          desktopScheduleService.listRuns(input as ListDesktopScheduledRunsInput),
      },
      {
        channel: IpcChannels.scheduleSetRunUnread,
        handler: (_event, id, unread) => {
          if (typeof unread !== "boolean") throw new Error("请提供定时运行的未读状态。")
          return desktopScheduleService.setRunUnread(String(id), unread)
        },
      },
    ]
  },
}

function parseRunTarget(input: unknown): { taskId: string; recovery?: string } {
  if (!input || typeof input !== "object" || !("taskId" in input) ||
    typeof input.taskId !== "string" || !input.taskId.trim()) {
    throw new Error("请提供定时任务 ID。")
  }
  if (!("recovery" in input) || input.recovery === undefined) return { taskId: input.taskId }
  if (typeof input.recovery !== "string" || !input.recovery.trim()) {
    throw new Error("定时运行的核对引用无效。")
  }
  return { taskId: input.taskId, recovery: input.recovery }
}
