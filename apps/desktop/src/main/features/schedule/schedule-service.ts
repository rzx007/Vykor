import {
  IncompatibleProtocolError, VykorApiError, type PreparedScheduleRun,
  type VykorClient,
} from "@rzx/client"
import type { WebContents } from "electron"
import type {
  CreateDesktopScheduledTaskInput,
  DesktopScheduledRun,
  DesktopScheduledStatus,
  DesktopScheduledTask,
  ListDesktopScheduledRunsInput,
  ReconcileDesktopScheduledRunResult,
  RunDesktopScheduledTaskInput,
  RunDesktopScheduledTaskResult,
  UpdateDesktopScheduledTaskRequest,
} from "../../../shared/schedule-types"

import { desktopSessionService } from "../session/session-service"

type ManualRun = {
  libraryId: string
  target?: PreparedScheduleRun
  dispatch?: Promise<RunDesktopScheduledTaskResult>
}
type WindowManualRuns = {
  connecting: Set<Promise<unknown>>
  runs: Map<string, ManualRun>
}

class DesktopScheduleService {
  private readonly manualRuns = new WeakMap<WebContents, WindowManualRuns>()

  status(): Promise<DesktopScheduledStatus> {
    return readWithDaemonRetry((schedule, signal) => schedule.getStatus({ signal }))
  }

  list(): Promise<DesktopScheduledTask[]> {
    return readWithDaemonRetry((schedule, signal) => schedule.list({}, { signal }))
  }

  create(input: CreateDesktopScheduledTaskInput): Promise<DesktopScheduledTask> {
    return writeOnce((schedule) => schedule.create(input))
  }

  update(id: string, input: UpdateDesktopScheduledTaskRequest): Promise<DesktopScheduledTask> {
    return writeOnce((schedule) => schedule.update({ ...input, taskId: id }))
  }

  async remove(id: string): Promise<void> {
    await writeOnce((schedule) => schedule.remove({ taskId: id }))
  }

  async pendingRuns(sender: WebContents): Promise<PreparedScheduleRun[]> {
    const owner = this.manualRuns.get(sender)
    if (!owner) return []
    await Promise.allSettled(owner.connecting)
    if (!owner.runs.size) return []
    const lifetime = daemonConnectionLifetime()
    try {
      const { libraryId } = await currentScheduleConnection(lifetime.signal)
      const current = () => [...owner.runs.values()].filter((run) => run.libraryId === libraryId)
      await Promise.allSettled(current().map(({ dispatch }) => dispatch))
      lifetime.signal.throwIfAborted()
      return current().flatMap(({ target }) => target ? [target] : [])
    } finally {
      lifetime.detach()
    }
  }

  async runNow(sender: WebContents, input: RunDesktopScheduledTaskInput): Promise<RunDesktopScheduledTaskResult> {
    let owner = this.manualRuns.get(sender)
    if (!owner) {
      owner = { connecting: new Set(), runs: new Map() }
      this.manualRuns.set(sender, owner)
    }
    const lifetime = daemonConnectionLifetime()
    const connection = currentScheduleConnection(lifetime.signal)
    owner.connecting.add(connection)
    try {
      const { client, libraryId } = await connection
      return await this.runInLibrary(owner.runs, client.schedule, libraryId, input, lifetime.signal)
    } finally {
      owner.connecting.delete(connection)
      lifetime.detach()
    }
  }

  private async runInLibrary(
    runs: Map<string, ManualRun>, schedule: VykorClient["schedule"], libraryId: string,
    input: RunDesktopScheduledTaskInput, signal: AbortSignal,
  ): Promise<RunDesktopScheduledTaskResult> {
    const { taskId, recovery } = input
    const key = JSON.stringify([libraryId, taskId])
    const existing = runs.get(key)
    if (existing && recovery !== undefined && recovery !== existing.target?.recovery) {
      throw new Error("定时运行的核对引用已变化，请核对原请求。")
    }
    if (existing?.dispatch) return existing.dispatch
    if (existing?.target && recovery === undefined) return { status: "pending", target: existing.target }

    const dispatch = this.dispatchRun(schedule, input, signal)
    runs.set(key, { libraryId, target: existing?.target, dispatch })
    try {
      const result = await dispatch
      if (result.status === "pending") runs.set(key, { libraryId, target: result.target })
      else runs.delete(key)
      return result
    } catch (error) {
      if (existing) runs.set(key, existing)
      else runs.delete(key)
      throw error
    }
  }

  private async dispatchRun(
    schedule: VykorClient["schedule"], input: RunDesktopScheduledTaskInput, signal: AbortSignal,
  ): Promise<RunDesktopScheduledTaskResult> {
    const options = { signal }
    const target = input.recovery === undefined
      ? await schedule.prepareRun({ taskId: input.taskId }, options)
      : { taskId: input.taskId, recovery: input.recovery }
    if (input.recovery !== undefined) {
      const result = await schedule.reconcileRun(target, options)
      signal.throwIfAborted()
      if (result.status === "accepted") return result
    }
    signal.throwIfAborted()
    try {
      const result = await schedule.trigger(target, options)
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (isDefiniteFailure(error)) throw error
      return { status: "pending", target }
    }
  }

  async reconcileRun(sender: WebContents, target: PreparedScheduleRun): Promise<ReconcileDesktopScheduledRunResult> {
    const runs = this.manualRuns.get(sender)?.runs
    const tracked = runs && [...runs].find(([, run]) => run.target?.recovery === target.recovery)
    try {
      const result = await readWithDaemonRetry((schedule, signal) => schedule.reconcileRun(target, { signal }))
      if (result.status === "accepted" && tracked) {
        const [key, run] = tracked
        if (!run.dispatch && runs?.get(key) === run) runs.delete(key)
      }
      return result
    } catch (error) {
      if (error instanceof VykorApiError && error.status === 409 &&
        (error.body as { code?: string } | null)?.code === "schedule_library_changed") {
        return { status: "library_changed" }
      }
      throw error
    }
  }

  listRuns(input: ListDesktopScheduledRunsInput): Promise<DesktopScheduledRun[]> {
    return readWithDaemonRetry((schedule, signal) => schedule.listRuns(input, { signal }))
  }

  setRunUnread(id: string, unread: boolean): Promise<DesktopScheduledRun> {
    return writeOnce((schedule) => schedule.setRunUnread({ runId: id, unread }))
  }
}

export const desktopScheduleService = new DesktopScheduleService()

const reconnects = new WeakMap<VykorClient, Promise<VykorClient>>()

async function currentScheduleConnection(signal: AbortSignal) {
  const client = await desktopSessionService.agentClient()
  const libraryId = await client.session.library({ signal })
  signal.throwIfAborted()
  return { client, libraryId }
}

function daemonConnectionLifetime() {
  const controller = new AbortController()
  const detach = desktopSessionService.onDaemonInvalidated(() => {
    controller.abort(new Error("后台连接已变化，请刷新定时任务。"))
  })
  return { signal: controller.signal, detach }
}

async function readWithDaemonRetry<T>(
  operation: (schedule: VykorClient["schedule"], signal: AbortSignal) => Promise<T>
): Promise<T> {
  const client = await desktopSessionService.agentClient().catch((error: unknown) => {
    if (!isConnectionFailure(error)) throw error
    return desktopSessionService.refreshAgentClient()
  })
  const read = async (connection: VykorClient): Promise<T> => {
    const lifetime = daemonConnectionLifetime()
    try {
      const result = await operation(connection.schedule, lifetime.signal)
      lifetime.signal.throwIfAborted()
      return result
    } catch (error) {
      lifetime.signal.throwIfAborted()
      throw error
    } finally {
      lifetime.detach()
    }
  }
  try {
    return await read(client)
  } catch (error) {
    let replacement = reconnects.get(client)
    if (!replacement) {
      if (!isConnectionFailure(error)) throw error
      replacement = Promise.resolve().then(() => desktopSessionService.refreshAgentClient())
      reconnects.set(client, replacement)
    }
    return await read(await replacement)
  }
}

function isConnectionFailure(error: unknown): boolean {
  return error instanceof Error && !(error instanceof VykorApiError) &&
    /failed to fetch|fetch failed|ECONNREFUSED|ECONNRESET/i.test(error.message)
}

async function writeOnce<T>(operation: (schedule: VykorClient["schedule"]) => Promise<T>): Promise<T> {
  const { schedule } = await desktopSessionService.agentClient()
  try {
    return await operation(schedule)
  } catch (error) {
    if (isDefiniteFailure(error)) throw error
    throw new Error("暂未确认定时任务操作结果，请在任务列表或运行记录中核对后再操作。", { cause: error })
  }
}

function isDefiniteFailure(error: unknown): boolean {
  return error instanceof IncompatibleProtocolError ||
    (error instanceof VykorApiError && error.status >= 400 && error.status < 500)
}
