import type { VykorClientState, SyncEventUpdate } from "@rzx/client"
import type { WebContents } from "electron"
import { IpcEvents } from "../../../shared/ipc-channels"
import type {
  DesktopAuxSessionUpdate,
  DesktopSessionPartDelta,
  DesktopSessionResyncRequest,
  DesktopSessionUpdate,
  DesktopSessionUpdateAck,
  DesktopSessionUpdateAckResult,
  DesktopSessionView,
} from "../../../shared/session-types"
import { createSessionUpdateCoalescer } from "./session-update-coalescer"
import type { SessionSubscription } from "./session-subscriptions"
import { auxiliarySubscriptionSlot, primarySubscriptionSlot, type WindowSessionBindings } from "./window-session-bindings"

const defaultSessionUpdateIntervalMs = 50

interface LiveDeliveryState {
  ownerId: number
  slot: string
  sessionId: string
  webContents: WebContents
  subscription: SessionSubscription
  subscriptionId: string
  generation: number
  inFlight: DesktopSessionUpdate | null
  recentlyAckedDeliveryIds: Set<string>
  ackedDeliveryOrder: string[]
  pendingDeltas: DesktopSessionPartDelta[]
  pendingBytes: number
  pendingReady: boolean
  snapshotRequired: boolean
  reconnecting: boolean
  latestState: VykorClientState | null
  requestSnapshot(): void
}

const maxPendingDeltas = 500
const maxPendingDeltaBytes = 1024 * 1024
// Covers more than the five-second watchdog window at the default 50 ms cadence.
const maxRememberedAcknowledgements = 128

/** Sends legacy views to the renderer and owns their delivery sequence and ACKs. */
export class SessionUpdateDelivery {
  private readonly liveDeliveries = new WeakMap<SessionSubscription, LiveDeliveryState>()
  private nextGeneration = 1
  private nextDeliveryId = 1

  constructor(
    private readonly bindings: Pick<WindowSessionBindings, "source" | "isCurrent">,
    private readonly toView: (state: VykorClientState, sessionId: string, source: SyncEventUpdate["source"]) => DesktopSessionView,
    private readonly sessionUpdateIntervalMs = defaultSessionUpdateIntervalMs
  ) {}

  acknowledgeUpdate(ownerId: number, ack: DesktopSessionUpdateAck): DesktopSessionUpdateAckResult {
    if (!isValidUpdateAck(ack)) return { accepted: false }
    const live = this.findLiveDelivery(ownerId, ack.subscriptionId)
    if (!live) return { accepted: false }
    const inFlight = live.inFlight
    if (
      !inFlight ||
      inFlight.generation !== ack.generation ||
      inFlight.deliveryId !== ack.deliveryId
    ) {
      return { accepted: false }
    }

    live.inFlight = null
    live.recentlyAckedDeliveryIds.add(ack.deliveryId)
    live.ackedDeliveryOrder.push(ack.deliveryId)
    if (live.ackedDeliveryOrder.length > maxRememberedAcknowledgements) {
      const expired = live.ackedDeliveryOrder.shift()
      if (expired) live.recentlyAckedDeliveryIds.delete(expired)
    }
    if (ack.result === "resync-required") {
      live.requestSnapshot()
    } else if (live.pendingReady) {
      this.deliverPending(live)
    }
    return { accepted: true }
  }

  requestUpdateResync(
    ownerId: number,
    request: DesktopSessionResyncRequest
  ): DesktopSessionUpdateAckResult {
    if (!isValidResyncRequest(request)) return { accepted: false }
    const live = this.findLiveDelivery(ownerId, request.subscriptionId)
    if (!live) return { accepted: false }
    if (live.recentlyAckedDeliveryIds.has(request.deliveryId)) return { accepted: true }
    if (
      live.generation !== request.generation ||
      live.inFlight?.deliveryId !== request.deliveryId
    ) {
      return { accepted: false }
    }

    live.requestSnapshot()
    return { accepted: true }
  }

  private findLiveDelivery(ownerId: number, subscriptionId: string): LiveDeliveryState | undefined {
    const primary = this.bindings.source(ownerId, primarySubscriptionSlot)
    const primaryDelivery = primary && this.liveDeliveries.get(primary)
    if (primaryDelivery?.subscriptionId === subscriptionId) return primaryDelivery

    const auxiliary = this.bindings.source(ownerId, auxiliarySubscriptionSlot(subscriptionId))
    const auxiliaryDelivery = auxiliary && this.liveDeliveries.get(auxiliary)
    return auxiliaryDelivery?.subscriptionId === subscriptionId ? auxiliaryDelivery : undefined
  }

  private deliverPending(live: LiveDeliveryState): void {
    if (live.snapshotRequired) {
      live.pendingReady = false
      live.pendingDeltas = []
      live.pendingBytes = 0
      live.snapshotRequired = false
      this.dispatchSnapshot(live, live.reconnecting ? "reconnecting" : "snapshot")
      return
    }
    if (live.pendingDeltas.length === 0) {
      live.pendingReady = false
      return
    }
    const deltas = live.pendingDeltas
    live.pendingDeltas = []
    live.pendingBytes = 0
    live.pendingReady = false
    this.dispatchUpdate(live, {
      kind: "part-delta",
      subscriptionId: live.subscriptionId,
      generation: live.generation,
      deliveryId: this.createDeliveryId(),
      sessionId: live.sessionId,
      deltas,
    })
  }

  private createDeliveryId(): string {
    return `delivery-${this.nextDeliveryId++}`
  }

  private dispatchSnapshot(live: LiveDeliveryState, source: SyncEventUpdate["source"]): void {
    const state = live.latestState
    if (!state || !state.buckets[live.sessionId]?.session) return
    let view: DesktopSessionView
    try {
      view = this.toView(state, live.sessionId, source)
    } catch (error) {
      console.error(`[session] failed to build recovery snapshot for ${live.sessionId}`, error)
      return
    }
    this.dispatchUpdate(live, {
      kind: "snapshot",
      subscriptionId: live.subscriptionId,
      generation: live.generation,
      deliveryId: this.createDeliveryId(),
      view,
    })
  }

  private dispatchUpdate(live: LiveDeliveryState, update: DesktopSessionUpdate): void {
    if (
      live.webContents.isDestroyed() ||
      !this.bindings.isCurrent(live.ownerId, live.slot, live.subscription)
    )
      return
    live.inFlight = update
    try {
      if (live.slot === primarySubscriptionSlot) {
        live.webContents.send(IpcEvents.sessionUpdated, update)
      } else {
        const payload: DesktopAuxSessionUpdate = {
          subscriptionId: update.subscriptionId,
          update,
        }
        live.webContents.send(IpcEvents.sessionAuxUpdated, payload)
      }
    } catch (error) {
      live.inFlight = null
      live.snapshotRequired = true
      console.error(`[session] failed to send update for owner ${live.ownerId}`, error)
    }
  }

  attach(webContents: WebContents, slot: string, subscription: SessionSubscription, subscriptionId: string) {
    const { sessionId, controller } = subscription
    let windowDeltas: DesktopSessionPartDelta[] = []
    let windowBytes = 0
    const live: LiveDeliveryState = {
      ownerId: webContents.id,
      slot,
      sessionId,
      webContents,
      subscription,
      subscriptionId,
      generation: this.nextGeneration++,
      inFlight: null,
      recentlyAckedDeliveryIds: new Set(),
      ackedDeliveryOrder: [],
      pendingDeltas: [],
      pendingBytes: 0,
      pendingReady: false,
      snapshotRequired: false,
      reconnecting: false,
      latestState: null,
      requestSnapshot: () => undefined,
    }
    this.liveDeliveries.set(subscription, live)

    const clearDeltaBuffers = (): void => {
      windowDeltas = []
      windowBytes = 0
      live.pendingDeltas = []
      live.pendingBytes = 0
    }
    const requireSnapshot = (): void => {
      live.snapshotRequired = true
      clearDeltaBuffers()
    }
    live.requestSnapshot = () => {
      if (!live.latestState) return
      live.generation = this.nextGeneration++
      live.inFlight = null
      live.snapshotRequired = false
      live.pendingReady = false
      clearDeltaBuffers()
      coalescer.flushNow(live.latestState, live.reconnecting ? "reconnecting" : "snapshot")
    }

    const coalescer = createSessionUpdateCoalescer<VykorClientState, SyncEventUpdate["source"]>({
      delayMs: this.sessionUpdateIntervalMs,
      deliver: (state, source) => {
        live.latestState = state
        if (!state.buckets[sessionId]?.session) return
        const deltas = windowDeltas
        const requiresSnapshotNow = live.snapshotRequired || source === "reconnecting"
        windowDeltas = []
        windowBytes = 0

        if (live.inFlight) {
          if (requiresSnapshotNow) {
            requireSnapshot()
          } else {
            live.pendingDeltas.push(...deltas)
            live.pendingBytes += deltas.reduce((total, delta) => total + deltaByteLength(delta), 0)
            if (
              live.pendingDeltas.length > maxPendingDeltas ||
              live.pendingBytes > maxPendingDeltaBytes
            ) {
              requireSnapshot()
            }
          }
          live.pendingReady = true
          return
        }

        if (requiresSnapshotNow || deltas.length === 0) {
          live.snapshotRequired = false
          clearDeltaBuffers()
          this.dispatchSnapshot(live, source)
          return
        }
        this.dispatchUpdate(live, {
          kind: "part-delta",
          subscriptionId,
          generation: live.generation,
          deliveryId: this.createDeliveryId(),
          sessionId,
          deltas,
        })
      },
    })

    const dispose = () => {
      coalescer.dispose()
      this.liveDeliveries.delete(subscription)
      live.inFlight = null
      clearDeltaBuffers()
      controller.signal.removeEventListener("abort", dispose)
    }
    controller.signal.addEventListener("abort", dispose, { once: true })
    return {
      update(update: SyncEventUpdate, delta?: DesktopSessionPartDelta | null) {
        if (controller.signal.aborted) return
        live.latestState = update.state
        live.reconnecting = update.source === "reconnecting"
        if (live.reconnecting) {
          requireSnapshot()
          coalescer.flushNow(update.state, "reconnecting")
          return
        }
        if (!delta) requireSnapshot()
        else if (!live.snapshotRequired) {
          windowDeltas.push(delta)
          windowBytes += deltaByteLength(delta)
          if (windowDeltas.length + live.pendingDeltas.length > maxPendingDeltas ||
              windowBytes + live.pendingBytes > maxPendingDeltaBytes) requireSnapshot()
        }
        coalescer.queue(update.state, update.source)
      },
      dispose,
    }
  }
}

export function toDesktopSessionPartDelta(
  update: SyncEventUpdate,
  sessionId: string
): DesktopSessionPartDelta | null {
  const event = update.event
  if (!event || event.type !== "session.message.part.delta") return null
  const payload = event.payload
  const eventSessionId = payload.sessionId
  const messageId = payload.messageId
  const partId = payload.partId
  const field = payload.field
  const delta = payload.delta
  if (
    (event.sessionId !== undefined && event.sessionId !== sessionId) ||
    (eventSessionId !== undefined && eventSessionId !== sessionId) ||
    typeof messageId !== "string" ||
    typeof partId !== "string" ||
    (field !== "text" && field !== "reasoning") ||
    typeof delta !== "string"
  )
    return null
  const part = update.state.buckets[sessionId]?.partsByMessageId[messageId]?.find(
    (candidate) => candidate.id === partId
  )
  if (!part || typeof part.text !== "string") return null
  const baseLength = part.text.length - delta.length
  if (baseLength < 0) return null
  return {
    seq: event.seq,
    messageId,
    partId,
    field,
    delta,
    baseLength,
    partSeq: part.seq,
    createdAt: event.createdAt,
  }
}

function deltaByteLength(delta: DesktopSessionPartDelta): number {
  return Buffer.byteLength(JSON.stringify(delta), "utf8")
}

function isValidUpdateAck(value: DesktopSessionUpdateAck): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.subscriptionId === "string" &&
    value.subscriptionId.length > 0 &&
    Number.isSafeInteger(value.generation) &&
    typeof value.deliveryId === "string" &&
    value.deliveryId.length > 0 &&
    (value.result === "applied" || value.result === "resync-required")
  )
}

function isValidResyncRequest(value: DesktopSessionResyncRequest): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.subscriptionId === "string" &&
    value.subscriptionId.length > 0 &&
    Number.isSafeInteger(value.generation) &&
    typeof value.deliveryId === "string" &&
    value.deliveryId.length > 0 &&
    (value.lastAppliedDeliveryId === null || typeof value.lastAppliedDeliveryId === "string")
  )
}
