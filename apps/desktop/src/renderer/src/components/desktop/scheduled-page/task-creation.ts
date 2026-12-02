import { VykorApiError, type ScheduledTaskCreateRequest, type ScheduledTaskCreateRequestResult, type VykorClient } from "@rzx/client"
import type { CreateDesktopScheduledTaskInput } from "@shared/schedule-types"
import { create } from "zustand"
import { definiteScheduleFailure } from "./manual-runs"

type Schedule = VykorClient["schedule"]
type PendingCreation = {
  target: ScheduledTaskCreateRequest
  input: CreateDesktopScheduledTaskInput
  status: "pending" | "not_received"
}

const creations = create<ReadonlyMap<string, PendingCreation>>(() => new Map())
const writes = new Map<string, Promise<ScheduledTaskCreateRequestResult | undefined>>()

export function useScheduleCreation(libraryID: string) {
  return creations(state => state.get(libraryID))
}

function setCreation(libraryID: string, entry?: PendingCreation) {
  const next = new Map(creations.getState())
  if (entry) next.set(libraryID, entry)
  else next.delete(libraryID)
  creations.setState(next, true)
}

export async function reconcileScheduleCreation(schedule: Schedule, libraryID: string, signal: AbortSignal) {
  const write = writes.get(libraryID)
  if (write) {
    const outcome = await write.catch(() => undefined)
    signal.throwIfAborted()
    if (outcome?.status === "accepted") return outcome
  }
  const entry = creations.getState().get(libraryID)
  if (!entry || writes.has(libraryID)) return
  const result = await schedule.reconcileCreate(entry.target, { signal })
  signal.throwIfAborted()
  if (writes.has(libraryID) || creations.getState().get(libraryID) !== entry) return
  if (result.status === "accepted") setCreation(libraryID)
  else if (entry.status !== "not_received") setCreation(libraryID, { ...entry, status: "not_received" })
  return result
}

export async function dispatchScheduleCreation(
  schedule: Schedule, libraryID: string, signal: AbortSignal, input?: CreateDesktopScheduledTaskInput,
): Promise<ScheduledTaskCreateRequestResult | undefined> {
  if (writes.has(libraryID)) return
  const existing = creations.getState().get(libraryID)
  if (input && existing) throw new Error("请先核对该库的原新建请求。")
  if (!input && existing?.status !== "not_received") return
  const write = (async (): Promise<ScheduledTaskCreateRequestResult | undefined> => {
    const entry: PendingCreation = existing ? { ...existing, status: "pending" } : {
      input: structuredClone(input!), target: { libraryID, requestId: crypto.randomUUID() }, status: "pending",
    }
    if (existing) {
      const result = await schedule.reconcileCreate(entry.target, { signal })
      signal.throwIfAborted()
      if (result.status === "accepted") {
        setCreation(libraryID)
        return result
      }
    }
    signal.throwIfAborted()
    setCreation(libraryID, entry)
    try {
      const task = await schedule.create(entry.input, { signal, creation: entry.target })
      setCreation(libraryID)
      return { status: "accepted", task }
    } catch (cause) {
      // A concurrent receipt may already refer to a task that has since been deleted.
      if (signal.aborted || !definiteScheduleFailure(cause) || (cause instanceof VykorApiError && cause.status === 409)) return
      setCreation(libraryID)
      throw cause
    }
  })()
  writes.set(libraryID, write)
  let outcome: ScheduledTaskCreateRequestResult | undefined
  try {
    outcome = await write
  } finally {
    writes.delete(libraryID)
  }
  if (outcome || signal.aborted) return outcome
  return reconcileScheduleCreation(schedule, libraryID, signal).catch(() => undefined)
}
