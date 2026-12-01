import type { WebContents } from "electron"
import {
  syncEvents,
  type SessionEventRecord,
  type SyncEventUpdate,
  type VykorClient,
} from "@rzx/client"
import type { ScheduledRunRecord } from "@vykor/protocol"
import type {
  DesktopScheduledActivityUpdate,
  DesktopScheduledActivity,
} from "../../../shared/activity-types"
import { IpcEvents } from "../../../shared/ipc-channels"
import { projectScheduledActivity } from "./activity-projection"
import { pumpSubscription } from "../session/session-subscription-pump"

type ActivityClient = Parameters<typeof syncEvents>[0] & Partial<Pick<VykorClient, "session">>
type CreateIterator = (
  client: ActivityClient,
  signal: AbortSignal
) => AsyncIterator<SyncEventUpdate>

interface Subscription {
  libraryID?: string
  webContents: WebContents
  onDestroyed: () => void
  controller: AbortController
  generation: number
  snapshot: DesktopScheduledActivityUpdate | null
  scheduled: Map<string, DesktopScheduledActivity>
  cursor: number
  baselineReady: Promise<DesktopScheduledActivityUpdate>
  rejectBaseline: (error: unknown) => void
}

const defaultCreateIterator: CreateIterator = (client, signal) =>
  syncEvents(client, { signal, globalReducer: (state, event) => ({ ...state, lastSeq: event.seq }) })[Symbol.asyncIterator]()

/** Main only publishes scheduled runs. Deletion events revoke native references. */
export class ScheduledActivitySubscriptionService {
  private readonly owners = new Map<number, Subscription>()
  private nextGeneration = 0

  constructor(
    private readonly createIterator: CreateIterator = defaultCreateIterator,
    private readonly onSessionsDeleted?: (
      webContentsId: number,
      sessionIds: readonly string[]
    ) => void
  ) {}

  hasOwner(id: number): boolean {
    return this.owners.has(id)
  }

  open(client: ActivityClient, webContents: WebContents): Promise<DesktopScheduledActivityUpdate> {
    const existing = this.owners.get(webContents.id)
    if (existing) {
      return existing.snapshot
        ? Promise.resolve(this.fullBaseline(existing))
        : existing.baselineReady
    }

    const controller = new AbortController()
    let resolveBaseline!: (value: DesktopScheduledActivityUpdate) => void
    let rejectBaseline!: (error: unknown) => void
    const baselineReady = new Promise<DesktopScheduledActivityUpdate>((resolve, reject) => {
      resolveBaseline = resolve
      rejectBaseline = reject
    })
    const subscription: Subscription = {
      webContents,
      onDestroyed: () => this.close(webContents.id),
      controller,
      generation: ++this.nextGeneration,
      snapshot: null,
      scheduled: new Map(),
      cursor: 0,
      baselineReady,
      rejectBaseline,
    }
    this.owners.set(webContents.id, subscription)
    webContents.once("destroyed", subscription.onDestroyed)
    void this.consume(client, subscription, resolveBaseline)
    return baselineReady
  }

  close(id: number): void {
    const subscription = this.owners.get(id)
    if (!subscription) return
    this.owners.delete(id)
    subscription.webContents.removeListener("destroyed", subscription.onDestroyed)
    subscription.controller.abort()
    if (!subscription.snapshot)
      subscription.rejectBaseline(new Error("Activity subscription closed"))
  }

  clearAll(): void {
    for (const id of this.owners.keys()) this.close(id)
  }

  async replaceClient(client: ActivityClient): Promise<void> {
    const webContents = [...this.owners.values()].map((owner) => owner.webContents)
    this.clearAll()
    await Promise.all(
      webContents
        .filter((owner) => !owner.isDestroyed())
        .map(async (owner) => {
          const baseline = await this.open(client, owner)
          if (!owner.isDestroyed()) owner.send(IpcEvents.scheduledActivityUpdated, baseline)
        })
    )
  }

  private async consume(
    client: ActivityClient,
    subscription: Subscription,
    resolveBaseline: (value: DesktopScheduledActivityUpdate) => void
  ): Promise<void> {
    try {
      subscription.libraryID = await client.session?.library({ signal: subscription.controller.signal })
    } catch (error) {
      subscription.rejectBaseline(error)
      if (this.owners.get(subscription.webContents.id) === subscription) this.close(subscription.webContents.id)
      return
    }
    const isCurrent = (): boolean =>
      !subscription.controller.signal.aborted &&
      !subscription.webContents.isDestroyed() &&
      this.owners.get(subscription.webContents.id)?.generation === subscription.generation
    await pumpSubscription<SyncEventUpdate>({
      createIterator: () => this.createIterator(client, subscription.controller.signal),
      isActive: isCurrent,
      onUpdate: (value) => {
        const update = this.project(subscription, value)
        if (!update) return
        if (update.delivery === "baseline") {
          const first = subscription.snapshot === null
          subscription.snapshot = update
          if (first) resolveBaseline(update)
          else subscription.webContents.send(IpcEvents.scheduledActivityUpdated, update)
        } else if (subscription.snapshot) {
          subscription.webContents.send(IpcEvents.scheduledActivityUpdated, update)
        }
      },
      onReconnecting: () => {
        if (!subscription.snapshot) return
        subscription.webContents.send(IpcEvents.scheduledActivityUpdated, {
          cursor: subscription.cursor,
          delivery: "reconnecting",
          scheduled: [],
        } satisfies DesktopScheduledActivityUpdate)
      },
    })
  }

  private project(
    subscription: Subscription,
    update: SyncEventUpdate
  ): DesktopScheduledActivityUpdate | null {
    if (update.source === "snapshot") {
      return this.fullBaseline(subscription, update.state.lastSeq)
    }
    if (update.source === "reconnecting") {
      return { cursor: subscription.cursor, delivery: "reconnecting", scheduled: [] }
    }
    const event = update.event
    if (!event || event.seq <= subscription.cursor) return null
    subscription.cursor = event.seq
    const scheduled: DesktopScheduledActivity[] = []
    const removedSessionIds =
      event.type === "session.deleted" && Array.isArray(event.payload.sessionIds)
        ? event.payload.sessionIds.filter((id): id is string => typeof id === "string")
        : []
    if (removedSessionIds.length > 0) {
      const deleted = new Set(removedSessionIds)
      this.onSessionsDeleted?.(subscription.webContents.id, removedSessionIds)
      for (const [runId, item] of subscription.scheduled) {
        if (!item.run.sessionId || !deleted.has(item.run.sessionId)) continue
        const updated = projectScheduledActivity({ ...item.run, sessionId: undefined }, event.seq)
        subscription.scheduled.set(runId, updated)
        scheduled.push(updated)
      }
    }
    const removedTaskId =
      event.type === "scheduled.task.deleted" && typeof event.payload.taskId === "string"
        ? event.payload.taskId
        : undefined
    if (removedTaskId) {
      for (const [runId, item] of subscription.scheduled) {
        if (item.taskId === removedTaskId) subscription.scheduled.delete(runId)
      }
    }
    const run = readScheduledRun(event)
    if (run) {
      const item = projectScheduledActivity(run, event.seq)
      subscription.scheduled.set(run.id, item)
      scheduled.push(item)
    }
    if (!subscription.snapshot) return null
    if (scheduled.length === 0 && !removedTaskId) return null
    return {
      ...(subscription.libraryID ? { libraryID: subscription.libraryID } : {}),
      cursor: event.seq,
      delivery: update.source === "live" ? "live" : "catchup",
      scheduled,
      eventType: event.type,
      ...(removedTaskId ? { removedTaskId } : {}),
      ...(typeof event.payload.previousStatus === "string" && {
        previousStatus: event.payload.previousStatus,
      }),
    }
  }

  private fullBaseline(
    subscription: Subscription,
    cursor = subscription.cursor
  ): DesktopScheduledActivityUpdate {
    return {
      ...(subscription.libraryID ? { libraryID: subscription.libraryID } : {}),
      cursor,
      delivery: "baseline",
      scheduled: [...subscription.scheduled.values()],
    }
  }
}

function readScheduledRun(event: SessionEventRecord): ScheduledRunRecord | undefined {
  if (event.type !== "scheduled.run.created" && event.type !== "scheduled.run.updated")
    return undefined
  const run = event.payload.run
  return run && typeof run === "object" && !Array.isArray(run)
    ? (run as ScheduledRunRecord)
    : undefined
}
