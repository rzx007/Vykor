import { IncompatibleProtocolError, VykorApiError, type PreparedScheduleRun, type VykorClient } from "@rzx/client"
import { create } from "zustand"

type Schedule = VykorClient["schedule"]
export type PendingManualRun = {
  target: PreparedScheduleRun
  status: "pending" | "not_received"
}
const empty: Record<string, PendingManualRun> = {}
const useRuns = create<Record<string, Record<string, PendingManualRun>>>(() => ({}))
const writes = new Map<string, Promise<boolean>>()

export function useManualScheduleRuns(libraryID: string) {
  return useRuns(state => state[libraryID] ?? empty)
}

export function readManualScheduleRun(libraryID: string, taskId: string) {
  return useRuns.getState()[libraryID]?.[taskId]
}

function updateRun(libraryID: string, taskId: string, update: (entry?: PendingManualRun) => PendingManualRun | undefined) {
  useRuns.setState(state => {
    const entries = state[libraryID] ?? empty
    const entry = update(entries[taskId])
    if (entry === entries[taskId]) return state
    const next = { ...entries }
    if (entry) next[taskId] = entry
    else delete next[taskId]
    return { ...state, [libraryID]: next }
  })
}

export async function reconcileScheduleRun(
  schedule: Schedule, libraryID: string, entry: PendingManualRun, signal: AbortSignal,
): Promise<boolean> {
  const { target } = entry
  const writing = writes.get(JSON.stringify([libraryID, target.taskId]))
  if (writing) return writing.catch(() => false)
  try {
    const result = await schedule.reconcileRun(target, { signal })
    if (signal.aborted) return false
    updateRun(libraryID, target.taskId, current => {
      if (current !== entry || current?.status === result.status) return current
      return result.status === "accepted" ? undefined : { target, status: result.status }
    })
    return result.status === "accepted"
  } catch {
    // An unresolved request stays available on its original library.
    return false
  }
}

export async function dispatchScheduleRun(
  schedule: Schedule, libraryID: string, taskId: string, signal: AbortSignal, retry: boolean,
): Promise<boolean> {
  const key = JSON.stringify([libraryID, taskId])
  const writing = writes.get(key)
  if (writing) return writing
  const existing = useRuns.getState()[libraryID]?.[taskId]
  if (existing && !retry) return reconcileScheduleRun(schedule, libraryID, existing, signal)
  if (retry && existing?.status !== "not_received") return false
  const dispatch = (async () => {
    const target = existing?.target ?? await schedule.prepareRun({ taskId }, { signal })
    if (existing) {
      const original = await schedule.reconcileRun(target, { signal })
      signal.throwIfAborted()
      if (original.status === "accepted") {
        updateRun(libraryID, taskId, current => current === existing ? undefined : current)
        return true
      }
    }
    signal.throwIfAborted()
    const record = { target, status: "pending" } as const
    updateRun(libraryID, taskId, () => record)
    try {
      await schedule.trigger(target, { signal })
      updateRun(libraryID, taskId, current => current === record ? undefined : current)
      return true
    } catch (error) {
      if (signal.aborted || !definiteScheduleFailure(error)) return false
      updateRun(libraryID, taskId, current => current === record ? existing : current)
      throw error
    }
  })()
  writes.set(key, dispatch)
  try {
    return await dispatch
  } finally {
    writes.delete(key)
  }
}

export async function scheduleWrite<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (definiteScheduleFailure(error)) throw error
    throw new Error("暂未确认定时任务操作结果，请在任务列表或运行记录中核对后再操作。", { cause: error })
  }
}

export function definiteScheduleFailure(error: unknown): boolean {
  return error instanceof IncompatibleProtocolError ||
    error instanceof VykorApiError && error.status >= 400 && error.status < 500 &&
    (error.body as { code?: string } | null)?.code !== "schedule_library_changed"
}
