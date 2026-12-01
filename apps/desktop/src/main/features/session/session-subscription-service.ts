import { isManagedWorkspacePath } from "@vykor/host-config/paths"
import type { WebContents } from "electron"
import {
  syncEvents,
  VykorApiError,
  selectSessionInputs, selectSessionOrderedMessages, selectSessionParts,
  selectSessionPermissions, selectSessionRuns, selectSessionTasks,
  type VykorClientState,
  type SessionRecord,
  type SyncEventUpdate,
} from "@rzx/client"

import { IpcEvents } from "../../../shared/ipc-channels"
import type {
  CloseDesktopAuxSessionInput,
  DesktopAuxSessionUpdate,
  DesktopPermissionRequest,
  DesktopSessionPart,
  DesktopSessionPartDelta,
  DesktopSessionRecord,
  DesktopSessionResyncRequest,
  DesktopSessionUpdate,
  DesktopSessionUpdateAck,
  DesktopSessionUpdateAckResult,
  DesktopSessionView,
  OpenDesktopAuxSessionInput,
} from "../../../shared/session-types"
import { desktopSessionRecord, desktopSessionView } from "../../../shared/session-view"
import type { ExtensionSession } from "../desktop-extensions/session-access"
import { pumpSubscription } from "./session-subscription-pump"
import { createSessionUpdateCoalescer } from "./session-update-coalescer"
import {
  reserveSubscriptionSnapshot,
  SessionSubscriptionRegistry,
  type SessionSubscription,
} from "./session-subscriptions"
import { app } from "electron"

const primarySubscriptionSlot = "primary"
const defaultSessionUpdateIntervalMs = 50
type SessionSubscriptionClient = Parameters<typeof syncEvents>[0]
type PrimarySessionAccess = Pick<ExtensionSession, "client" | "getMessagePart"> & {
  scopedSignal?: AbortSignal
}

export interface SessionSubscriptionServiceOptions {
  /** Coalescing window (ms) for session updates pushed to the renderer. */
  sessionUpdateIntervalMs?: number
}

function auxiliarySubscriptionSlot(subscriptionId: string): string {
  return `aux:${subscriptionId}`
}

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

export class SessionSubscriptionService {
  private readonly workflowRevisions = new Map<string, number>()

  private toView(
    state: VykorClientState,
    sessionId: string,
    source: SyncEventUpdate["source"]
  ): DesktopSessionView {
    return {
      ...toDesktopSessionView(state, sessionId, source),
      workflowRevision: this.workflowRevisions.get(sessionId) ?? 0,
    }
  }
  private readonly subscriptions = new SessionSubscriptionRegistry()
  private readonly pendingPrimaryOpens = new Map<
    number,
    { sessionId: string; promise: Promise<DesktopSessionView> }
  >()
  private readonly liveDeliveries = new WeakMap<SessionSubscription, LiveDeliveryState>()
  private readonly sessionOwners = new WeakMap<SessionSubscription, WebContents>()
  private readonly invalidationListeners = new Set<
    (ownerId: number, change?: { nextSessionId?: string; daemonReset?: true }) => void
  >()
  private readonly sessionInvalidationListeners = new Set<
    (ownerId: number, sessionId: string) => void
  >()
  private readonly primaryTokens = new WeakMap<SessionSubscription, object>()
  private readonly extensionSessions = new WeakMap<
    SessionSubscription,
    ExtensionSession & { interrupt: AbortController }
  >()
  private readonly extensionListeners = new Set<(owner: number) => void>()
  private readonly primarySnapshots = new WeakMap<SessionSubscription, SessionRecord>()
  private readonly agentsDetailRoots = new WeakMap<
    SessionSubscription,
    { rootToken: object; childId: string }
  >()
  private readonly sideChatImageRoots = new WeakMap<SessionSubscription, object>()
  private readonly agentTasks = new WeakMap<object, ReadonlyMap<string, string>>()
  private readonly primaryOwners = new Set<number>()
  private readonly ownerDestroyWatchers = new WeakSet<WebContents>()
  private readonly snapshotListeners = new Set<
    (ownerId: number, view: DesktopSessionView) => void
  >()
  private readonly sessionUpdateIntervalMs: number
  private nextGeneration = 1
  private nextDeliveryId = 1
  private nextPrimarySubscriptionId = 1

  constructor(options: SessionSubscriptionServiceOptions = {}) {
    this.sessionUpdateIntervalMs = options.sessionUpdateIntervalMs ?? defaultSessionUpdateIntervalMs
  }

  hasPrimary(webContentsId: number, sessionId: string): boolean {
    const sub = this.subscriptions.get(webContentsId, primarySubscriptionSlot)
    return sub?.sessionId === sessionId
  }

  private confirmedPrimary(ownerId: number): SessionSubscription | undefined {
    const subscription = this.subscriptions.get(ownerId, primarySubscriptionSlot)
    return subscription && !subscription.controller.signal.aborted && this.primarySnapshots.has(subscription)
      ? subscription
      : undefined
  }

  getOwnerSessionId(ownerId: number): string | undefined {
    return this.confirmedPrimary(ownerId)?.sessionId
  }

  primaryExtensionSession(ownerId: number) {
    const primary = this.confirmedPrimary(ownerId)
    return primary && this.extensionSessions.get(primary)
  }

  onPrimaryExtensionUpdate(listener: (owner: number) => void): () => void {
    this.extensionListeners.add(listener)
    const stopInvalidations = this.onOwnerInvalidated(listener)
    return () => {
      this.extensionListeners.delete(listener)
      stopInvalidations()
    }
  }

  private trackExtensionSession(
    owner: number,
    subscription: SessionSubscription,
    access: PrimarySessionAccess,
    state?: VykorClientState
  ): void {
    if (!this.subscriptions.isCurrent(owner, primarySubscriptionSlot, subscription)) return
    const current = this.extensionSessions.get(subscription)
    if (state && state.buckets[subscription.sessionId]?.session) {
      if (current) current.state = state
      else {
        const interrupt = new AbortController()
        const signal = AbortSignal.any([subscription.controller.signal, interrupt.signal])
        this.extensionSessions.set(subscription, {
          client: access.client,
          getMessagePart: access.getMessagePart,
          sessionId: subscription.sessionId,
          token: {},
          signal,
          interrupt,
          state,
        })
      }
    } else {
      current?.interrupt.abort()
      this.extensionSessions.delete(subscription)
    }
    for (const listener of this.extensionListeners) listener(owner)
  }

  getOwnerSessionRecord(ownerId: number): SessionRecord | undefined {
    const primary = this.subscriptions.get(ownerId, primarySubscriptionSlot)
    if (!primary || primary.controller.signal.aborted) return
    const live = this.liveDeliveries.get(primary)
    if (live?.reconnecting) return
    return (
      live?.latestState?.buckets[primary.sessionId]?.session ?? this.primarySnapshots.get(primary)
    )
  }

  async waitForPrimarySnapshot(
    ownerId: number,
    sessionId: string,
    signal: AbortSignal
  ): Promise<void> {
    const hasSnapshot = () => {
      const primary = this.subscriptions.get(ownerId, primarySubscriptionSlot)
      return (
        primary?.sessionId === sessionId &&
        !primary.controller.signal.aborted &&
        this.primarySnapshots.has(primary)
      )
    }
    signal.throwIfAborted()
    if (hasSnapshot()) return
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    await new Promise<void>((resolve, reject) => {
      const unlisten = this.onOwnerSnapshot((id) => {
        if (id !== ownerId || !hasSnapshot()) return
        waiting.removeEventListener("abort", abort)
        unlisten()
        resolve()
      })
      const abort = () => {
        unlisten()
        reject(
          signal.aborted ? signal.reason : new Error("未能重新打开电脑操作所属的聊天，请重试。")
        )
      }
      waiting.addEventListener("abort", abort, { once: true })
    })
  }

  getOwnerPermission(ownerId: number, permissionId: string): DesktopPermissionRequest | undefined {
    const primary = this.primaryExtensionSession(ownerId)
    if (!primary) return
    const permission = primary.state.buckets[primary.sessionId]?.permissions[permissionId]
    if (permission?.sessionId === primary.sessionId) return permission
  }

  /** A specific open view, never a caller-provided parent/session relationship. */
  getOwnerSessionToken(ownerId: number, sessionId: string): object | undefined {
    const root = this.confirmedPrimary(ownerId)
    if (!root) return undefined
    const rootToken = this.primaryTokens.get(root)
    if (!rootToken) return undefined
    if (root.sessionId === sessionId) return rootToken
    const child = this.subscriptions.get(ownerId, auxiliarySubscriptionSlot("agents:details"))
    const worker = child && this.agentsDetailRoots.get(child)
    return child &&
      !child.controller.signal.aborted &&
      child.sessionId === sessionId &&
      worker?.rootToken === rootToken &&
      this.agentTasks.get(rootToken)?.get(worker.childId) === sessionId
      ? child
      : undefined
  }

  getImageSessionToken(ownerId: number, sessionId: string): object | undefined {
    const direct = this.getOwnerSessionToken(ownerId, sessionId)
    if (direct) return direct
    const root = this.subscriptions.get(ownerId, primarySubscriptionSlot)
    const rootToken = root && this.getOwnerSessionToken(ownerId, root.sessionId)
    if (!rootToken) return undefined
    return this.subscriptions.find(
      ownerId,
      (subscription) =>
        subscription.sessionId === sessionId &&
        this.sideChatImageRoots.get(subscription) === rootToken
    )
  }

  private observeAgentTasks(
    ownerId: number,
    subscription: SessionSubscription,
    state: VykorClientState
  ): void {
    if (!this.subscriptions.isCurrent(ownerId, primarySubscriptionSlot, subscription)) return
    const rootToken = this.primaryTokens.get(subscription)
    const bucket = state.buckets[subscription.sessionId]
    if (!rootToken || !bucket?.session) return
    const tasks = new Map<string, string>()
    for (const task of Object.values(bucket.tasks)) {
      if (
        task.type === "agent" &&
        task.sessionId === subscription.sessionId &&
        typeof task.childSessionId === "string"
      )
        tasks.set(task.id, task.childSessionId)
    }
    const child = this.subscriptions.get(ownerId, auxiliarySubscriptionSlot("agents:details"))
    const worker = child && this.agentsDetailRoots.get(child)
    const previouslyAuthorized =
      child &&
      worker?.rootToken === rootToken &&
      this.agentTasks.get(rootToken)?.get(worker.childId) === child.sessionId
    this.agentTasks.set(rootToken, tasks)
    if (previouslyAuthorized && tasks.get(worker!.childId) !== child!.sessionId) {
      this.revokeImageAccess(child!)
      this.invalidateAuxSession(ownerId, auxiliarySubscriptionSlot("agents:details"))
    }
  }

  private revokeImageAccess(subscription: SessionSubscription): void {
    const owner = this.sessionOwners.get(subscription)
    if (!owner || owner.isDestroyed()) return
    try {
      owner.send(IpcEvents.sessionImageAccessRevoked, subscription.sessionId)
    } catch {
      // A window that is closing must not stop the host from retiring its subscription.
    }
  }

  onSessionInvalidated(listener: (ownerId: number, sessionId: string) => void): () => void {
    this.sessionInvalidationListeners.add(listener)
    return () => {
      this.sessionInvalidationListeners.delete(listener)
    }
  }

  private invalidateAuxSession(ownerId: number, slot: string): void {
    if (slot !== auxiliarySubscriptionSlot("agents:details")) return
    const sessionId = this.subscriptions.get(ownerId, slot)?.sessionId
    if (sessionId)
      for (const listener of this.sessionInvalidationListeners) listener(ownerId, sessionId)
  }

  onOwnerInvalidated(
    listener: (ownerId: number, change?: { nextSessionId?: string; daemonReset?: true }) => void
  ): () => void {
    this.invalidationListeners.add(listener)
    return () => {
      this.invalidationListeners.delete(listener)
    }
  }
  onOwnerSnapshot(listener: (ownerId: number, view: DesktopSessionView) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  closeDeletedSessions(webContentsId: number, sessionIds: readonly string[]): void {
    const rootDeleted = sessionIds.includes(this.subscriptions.get(webContentsId, primarySubscriptionSlot)?.sessionId ?? "")
    const child = this.subscriptions.get(webContentsId, auxiliarySubscriptionSlot("agents:details"))
    if (child && sessionIds.includes(child.sessionId))
      this.invalidateAuxSession(webContentsId, auxiliarySubscriptionSlot("agents:details"))
    for (const deletedId of sessionIds) {
      const subscription = this.subscriptions.find(
        webContentsId,
        (entry) => entry.sessionId === deletedId
      )
      if (subscription) this.revokeImageAccess(subscription)
    }
    this.subscriptions.deleteMatchingSessions(webContentsId, new Set(sessionIds))
    if (rootDeleted) for (const listener of this.invalidationListeners) listener(webContentsId)
  }

  closeSession(webContentsId: number): void {
    this.primaryOwners.delete(webContentsId)
    this.subscriptions.clearOwner(webContentsId)
    for (const listener of this.invalidationListeners) listener(webContentsId)
  }

  private invalidatePrimary(ownerId: number, subscription: SessionSubscription): void {
    if (!this.subscriptions.deleteIfCurrent(ownerId, primarySubscriptionSlot, subscription)) return
    this.revokeImageAccess(subscription)
    for (const listener of this.invalidationListeners) listener(ownerId)
  }

  closeAuxSession(webContentsId: number, input: CloseDesktopAuxSessionInput): void {
    const subscriptionId = requireString(input.subscriptionId, "辅助订阅 ID")
    this.invalidateAuxSession(webContentsId, auxiliarySubscriptionSlot(subscriptionId))
    this.subscriptions.delete(webContentsId, auxiliarySubscriptionSlot(subscriptionId))
  }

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
    const primary = this.subscriptions.get(ownerId, primarySubscriptionSlot)
    const primaryDelivery = primary && this.liveDeliveries.get(primary)
    if (primaryDelivery?.subscriptionId === subscriptionId) return primaryDelivery

    const auxiliary = this.subscriptions.get(ownerId, auxiliarySubscriptionSlot(subscriptionId))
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
      !this.subscriptions.isCurrent(live.ownerId, live.slot, live.subscription)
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

  clearAll(): void {
    const ownerIds = [...this.primaryOwners]
    this.primaryOwners.clear()
    this.workflowRevisions.clear()
    this.subscriptions.clearAll()
    for (const ownerId of ownerIds)
      for (const listener of this.invalidationListeners) listener(ownerId, { daemonReset: true })
  }

  /**
   * 每个 webContents 只注册一次 `destroyed` 回收钩子。
   *
   * 主窗口的关闭走的是 hide（见 main-window/window.ts），webContents 在整个应用
   * 生命周期内都不会销毁，所以在这里无条件 `once` 会让监听器随「切换会话次数」
   * 单调累积，并很快触发 Node 的 MaxListenersExceededWarning。用 WeakSet 记录
   * 已挂过钩子的 webContents，既保证只注册一次，也不长期持有窗口对象。
   */
  private watchOwnerDestroyed(webContents: WebContents): void {
    if (this.ownerDestroyWatchers.has(webContents)) return
    this.ownerDestroyWatchers.add(webContents)
    webContents.once("destroyed", () => this.closeSession(webContents.id))
  }

  pendingPrimaryOpen(ownerId: number, sessionId: string): Promise<DesktopSessionView> | undefined {
    const pending = this.pendingPrimaryOpens.get(ownerId)
    if (pending?.sessionId === sessionId && this.subscriptions.get(ownerId, primarySubscriptionSlot)?.sessionId === sessionId)
      return pending.promise
  }

  async openSession(
    client: SessionSubscriptionClient,
    webContents: WebContents,
    sessionIdInput: string,
    access: PrimarySessionAccess = { client }
  ): Promise<DesktopSessionView> {
    access.scopedSignal?.throwIfAborted()
    const sessionId = requireString(sessionIdInput, "会话 ID")
    const pending = this.pendingPrimaryOpen(webContents.id, sessionId)
    if (pending) return pending

    // Concurrent opens of the same view share its initial snapshot instead of
    // replacing the subscription and aborting a request another caller awaits.
    const promise = this.openPrimarySession(client, webContents, sessionId, access)
    const entry = { sessionId, promise }
    this.pendingPrimaryOpens.set(webContents.id, entry)
    try {
      return await promise
    } finally {
      if (this.pendingPrimaryOpens.get(webContents.id) === entry) {
        this.pendingPrimaryOpens.delete(webContents.id)
      }
    }
  }

  private async openPrimarySession(
    client: SessionSubscriptionClient,
    webContents: WebContents,
    sessionId: string,
    access: PrimarySessionAccess
  ): Promise<DesktopSessionView> {
    // Retire the primary view's UI bindings without closing auxiliary chats.
    for (const listener of this.invalidationListeners)
      listener(webContents.id, { nextSessionId: sessionId })

    const controller = new AbortController()
    const subscriptionId = `primary:${this.nextPrimarySubscriptionId++}`
    const subscription = { controller, sessionId }
    access.scopedSignal?.throwIfAborted()
    access.scopedSignal?.addEventListener("abort", () => this.invalidatePrimary(webContents.id, subscription), {
      once: true, signal: controller.signal,
    })
    this.sessionOwners.set(subscription, webContents)
    const previous = this.subscriptions.get(webContents.id, primarySubscriptionSlot)
    // A snapshot resync for the same root keeps already-open auxiliary views;
    // selecting another root or closing the root always starts a new identity.
    const ownership =
      previous?.sessionId === sessionId && !previous.controller.signal.aborted
        ? (this.primaryTokens.get(previous) ?? {})
        : {}
    this.primaryTokens.set(subscription, ownership)
    this.primaryOwners.add(webContents.id)
    this.watchOwnerDestroyed(webContents)
    const { snapshot, iterator } = await reserveSubscriptionSnapshot(
      this.subscriptions,
      webContents.id,
      primarySubscriptionSlot,
      subscription,
      async () => {
        return syncEvents(client, {
          partView: "summary",
          sessionId,
          signal: controller.signal,
        })[Symbol.asyncIterator]()
      },
      "无法加载会话状态。"
    )

    setTimeout(() => {
      void this.pumpSession(
        client,
        webContents,
        primarySubscriptionSlot,
        sessionId,
        controller,
        iterator,
        subscriptionId,
        snapshot,
        access
      )
    }, 0)

    const initialView = this.toView(snapshot.state, sessionId, snapshot.source)
    const session = snapshot.state.buckets[sessionId]?.session
    if (session) this.primarySnapshots.set(subscription, session)
    this.trackExtensionSession(
      webContents.id,
      subscription,
      access,
      snapshot.source === "reconnecting" ? undefined : snapshot.state
    )
    this.observeAgentTasks(webContents.id, subscription, snapshot.state)
    for (const listener of this.snapshotListeners) listener(webContents.id, initialView)
    return initialView
  }

  async openAuxSession(
    client: SessionSubscriptionClient,
    webContents: WebContents,
    input: OpenDesktopAuxSessionInput
  ): Promise<DesktopSessionView> {
    const subscriptionId = requireString(input.subscriptionId, "辅助订阅 ID")
    const sessionId = requireString(input.sessionId, "会话 ID")
    const slot = auxiliarySubscriptionSlot(subscriptionId)
    this.invalidateAuxSession(webContents.id, slot)
    const root = this.subscriptions.get(webContents.id, primarySubscriptionSlot)
    const controller = new AbortController()
    const subscription = { controller, sessionId }
    this.sessionOwners.set(subscription, webContents)
    const { snapshot, iterator } = await reserveSubscriptionSnapshot(
      this.subscriptions,
      webContents.id,
      slot,
      subscription,
      async () => {
        return syncEvents(client, {
          partView: "summary",
          sessionId,
          signal: controller.signal,
        })[Symbol.asyncIterator]()
      },
      "无法加载辅助会话状态。"
    )
    // Only the already-open Agents details pane may host a current root's
    // direct worker. An arbitrary auxiliary chat/parentId grants no UI bridge.
    const source = snapshot.state.buckets[sessionId]?.session
    const childId = source?.metadata.childId
    const fork = source?.metadata.fork
    const rootToken = root && this.primaryTokens.get(root)
    if (
      subscriptionId === "agents:details" &&
      root &&
      source?.parentId === root.sessionId &&
      rootToken &&
      typeof childId === "string" &&
      this.agentTasks.get(rootToken)?.get(childId) === source.id &&
      this.subscriptions.isCurrent(webContents.id, primarySubscriptionSlot, root)
    ) {
      this.agentsDetailRoots.set(subscription, { rootToken, childId })
    }
    if (
      /^side-chat:[^:]+$/.test(subscriptionId) &&
      root &&
      rootToken &&
      childId === undefined &&
      source?.parentId === root.sessionId &&
      source.storage === "memory" &&
      fork &&
      typeof fork === "object" &&
      "sourceSessionId" in fork &&
      fork.sourceSessionId === root.sessionId &&
      this.subscriptions.isCurrent(webContents.id, primarySubscriptionSlot, root)
    ) {
      this.sideChatImageRoots.set(subscription, rootToken)
    }
    setTimeout(() => {
      void this.pumpSession(
        client,
        webContents,
        slot,
        sessionId,
        controller,
        iterator,
        subscriptionId,
        snapshot
      )
    }, 0)
    const initialView = this.toView(snapshot.state, sessionId, snapshot.source)
    if (this.getOwnerSessionToken(webContents.id, sessionId))
      for (const listener of this.snapshotListeners) listener(webContents.id, initialView)
    return initialView
  }

  private async pumpSession(
    client: SessionSubscriptionClient,
    webContents: WebContents,
    slot: string,
    sessionId: string,
    controller: AbortController,
    iterator: AsyncIterator<SyncEventUpdate>,
    subscriptionId: string,
    initialUpdate: SyncEventUpdate,
    primaryAccess?: PrimarySessionAccess
  ): Promise<void> {
    const subscription = this.subscriptions.get(webContents.id, slot)
    if (!subscription || subscription.controller !== controller) return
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
      coalescer?.flushNow(live.latestState, live.reconnecting ? "reconnecting" : "snapshot")
    }

    const coalescer = primaryAccess?.scopedSignal ? undefined : createSessionUpdateCoalescer<VykorClientState, SyncEventUpdate["source"]>({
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

    try {
      await pumpSubscription<SyncEventUpdate>({
        initialIterator: iterator,
        initialValue: initialUpdate,
        createIterator: () =>
          syncEvents(client, { sessionId, signal: controller.signal, partView: "summary" })[
            Symbol.asyncIterator
          ](),
        isActive: () =>
          !controller.signal.aborted &&
          !webContents.isDestroyed() &&
          Boolean(subscription) &&
          this.subscriptions.isCurrent(webContents.id, slot, subscription!),
        onUpdate: (update) => {
          if (update.event?.sessionId === sessionId && update.event.type.startsWith("workflow.")) {
            this.workflowRevisions.set(
              sessionId,
              Math.max(this.workflowRevisions.get(sessionId) ?? 0, update.event.seq)
            )
          }
          if (!update.state.buckets[sessionId]?.session) {
            if (primaryAccess) this.invalidatePrimary(webContents.id, subscription)
            else {
              this.invalidateAuxSession(webContents.id, slot)
              this.revokeImageAccess(subscription)
              this.subscriptions.delete(webContents.id, slot)
            }
            coalescer?.dispose()
            return
          }
          if (primaryAccess)
            this.trackExtensionSession(
              webContents.id,
              subscription,
              primaryAccess,
              update.source === "reconnecting" ? undefined : update.state
            )
          live.latestState = update.state
          live.reconnecting = update.source === "reconnecting"
          const delta = toDesktopSessionPartDelta(update, sessionId)
          if (coalescer && delta && !live.snapshotRequired) {
            windowDeltas.push(delta)
            windowBytes += deltaByteLength(delta)
            if (
              windowDeltas.length + live.pendingDeltas.length > maxPendingDeltas ||
              windowBytes + live.pendingBytes > maxPendingDeltaBytes
            ) {
              requireSnapshot()
            }
          } else if (!delta) {
            if (coalescer) requireSnapshot()
            if (primaryAccess)
              this.observeAgentTasks(webContents.id, subscription, update.state)
            if (
              primaryAccess ||
              this.getOwnerSessionToken(webContents.id, sessionId)
            )
              for (const listener of this.snapshotListeners)
                listener(webContents.id, this.toView(update.state, sessionId, update.source))
          }
          if (!coalescer) return
          if (update.source === "reconnecting") {
            requireSnapshot()
            coalescer.flushNow(update.state, "reconnecting")
            return
          }
          coalescer.queue(update.state, update.source)
        },
        onReconnecting: (last) => {
          if (primaryAccess)
            this.trackExtensionSession(webContents.id, subscription, primaryAccess)
          live.reconnecting = true
          if (
            primaryAccess ||
            this.getOwnerSessionToken(webContents.id, sessionId)
          )
            for (const listener of this.snapshotListeners)
              listener(webContents.id, this.toView(last.state, sessionId, "reconnecting"))
          live.latestState = last.state
          if (coalescer) {
            requireSnapshot()
            coalescer.flushNow(last.state, "reconnecting")
          }
        },
        onError: (error) => {
          if (primaryAccess?.scopedSignal && error instanceof VykorApiError &&
            (error.status === 401 || error.status === 403)) {
            this.invalidatePrimary(webContents.id, subscription)
            return
          }
          if (!controller.signal.aborted && !webContents.isDestroyed()) {
            console.error(`[session] sync failed for ${sessionId}`, error)
          }
        },
      })
    } finally {
      coalescer?.dispose()
      live.inFlight = null
      clearDeltaBuffers()
    }
  }
}

function toDesktopSessionPartDelta(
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

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空。`)
  return value.trim()
}

export function toDesktopSessionView(
  state: VykorClientState,
  sessionId: string,
  source: "snapshot" | "replay" | "live" | "reconnecting"
): DesktopSessionView {
  const bucket = state.buckets[sessionId]
  if (!bucket?.session) throw new Error(`会话 ${sessionId} 不存在。`)
  return desktopSessionView({
    cursor: state.lastSeq,
    status: source === "reconnecting" ? "reconnecting" : "connected",
    inputs: selectSessionInputs(bucket),
    messages: selectSessionOrderedMessages(bucket),
    parts: selectSessionParts(bucket),
    runs: selectSessionRuns(bucket),
    tasks: selectSessionTasks(bucket),
    permissions: selectSessionPermissions(bucket),
  }, toDesktopSessionRecord(bucket.session))
}

export function toDesktopSessionRecord(session: SessionRecord): DesktopSessionRecord {
  return desktopSessionRecord(session, isManagedWorkspacePath(session.cwd))
}

export function readDesktopMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const desktop = metadata["desktop"]
  return desktop && typeof desktop === "object" && !Array.isArray(desktop)
    ? { ...(desktop as Record<string, unknown>) }
    : {}
}
