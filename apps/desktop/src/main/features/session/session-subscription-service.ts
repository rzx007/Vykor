import { isManagedWorkspacePath } from "@vykor/host-config/paths"
import { setTimeout as delay } from "node:timers/promises"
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

import type {
  CloseDesktopAuxSessionInput,
  DesktopSessionPart,
  DesktopSessionRecord,
  DesktopSessionResyncRequest,
  DesktopSessionUpdateAck,
  DesktopSessionUpdateAckResult,
  DesktopSessionView,
  OpenDesktopAuxSessionInput,
} from "../../../shared/session-types"
import { desktopSessionRecord, desktopSessionView } from "../../../shared/session-view"
import { pumpSubscription } from "./session-subscription-pump"
import { SessionUpdateDelivery, toDesktopSessionPartDelta } from "./session-update-delivery"
import { readSubscriptionSnapshot, type SessionSubscription } from "./session-subscriptions"
import {
  auxiliarySubscriptionSlot,
  primarySubscriptionSlot,
  WindowSessionBindings,
  type PrimarySessionAccess,
} from "./window-session-bindings"

type SessionSubscriptionClient = Parameters<typeof syncEvents>[0]
type PrimarySource = { client: SessionSubscriptionClient; access: PrimarySessionAccess }
export interface SessionSubscriptionServiceOptions {
  /** Coalescing window (ms) for session updates pushed to the renderer. */
  sessionUpdateIntervalMs?: number
}

export class SessionSubscriptionService {
  private readonly workflowRevisions = new Map<string, number>()
  private readonly documentCursors = new WeakMap<AbortSignal, {
    grant: AbortSignal; client: object; sessionId: string; cursor: number
  }>()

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
  private readonly delivery: SessionUpdateDelivery

  constructor(
    options: SessionSubscriptionServiceOptions = {},
    readonly bindings = new WindowSessionBindings()
  ) {
    this.delivery = new SessionUpdateDelivery(bindings, (state, id, source) => this.toView(state, id, source), options.sessionUpdateIntervalMs)
  }

  private readonly pendingPrimaryOpens = new Map<
    number,
    { source: SessionSubscription; promise: Promise<DesktopSessionView> }
  >()
  private readonly snapshotListeners = new Set<
    (ownerId: number, view: DesktopSessionView) => void
  >()
  private nextPrimarySubscriptionId = 1

  hasPrimary(webContentsId: number, sessionId: string): boolean {
    const sub = this.bindings.source(webContentsId, primarySubscriptionSlot)
    return sub?.sessionId === sessionId
  }

  onOwnerSnapshot(listener: (ownerId: number, view: DesktopSessionView) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  closeAuxSession(webContentsId: number, input: CloseDesktopAuxSessionInput): void {
    const slot = auxiliarySubscriptionSlot(requireString(input.subscriptionId, "辅助订阅 ID"))
    const source = this.bindings.source(webContentsId, slot)
    if (source) this.bindings.retireSource(webContentsId, slot, source)
  }

  acknowledgeUpdate(ownerId: number, ack: DesktopSessionUpdateAck): DesktopSessionUpdateAckResult {
    return this.delivery.acknowledgeUpdate(ownerId, ack)
  }

  requestUpdateResync(ownerId: number, request: DesktopSessionResyncRequest): DesktopSessionUpdateAckResult {
    return this.delivery.requestUpdateResync(ownerId, request)
  }

  clearAll(): void {
    this.workflowRevisions.clear()
    this.bindings.clearAll()
  }

  pendingPrimaryOpen(ownerId: number, sessionId: string): Promise<DesktopSessionView> | undefined {
    const pending = this.pendingPrimaryOpens.get(ownerId)
    if (pending?.source.sessionId === sessionId && this.bindings.isCurrent(ownerId, primarySubscriptionSlot, pending.source))
      return pending.promise
  }

  async waitForPendingHostBinding(ownerId: number, sessionId: string, caller?: AbortSignal): Promise<void> {
    const source = this.bindings.source(ownerId, primarySubscriptionSlot)
    const pending = this.pendingPrimaryOpen(ownerId, sessionId)
    if (!source || !pending) return
    const timer = new AbortController()
    const signal = AbortSignal.any([source.controller.signal, timer.signal, ...(caller ? [caller] : [])])
    try {
      // A new selection, even for the same ID, cannot take over this request.
      const view = await Promise.race([pending, delay(5_000, undefined, { signal, ref: false })])
      signal.throwIfAborted()
      if (!view) throw new Error("等待宿主绑定超时。")
    } finally {
      timer.abort()
    }
  }

  async openSession(
    client: SessionSubscriptionClient,
    webContents: WebContents,
    sessionIdInput: string,
    access: PrimarySessionAccess = { client }
  ): Promise<DesktopSessionView> {
    access.scopedSignal?.throwIfAborted()
    return this.openPrimary(webContents, sessionIdInput, () => ({ client, access }))
  }

  async openPrimary(
    webContents: WebContents,
    sessionIdInput: string,
    prepare: (signal: AbortSignal) => PrimarySource | Promise<PrimarySource>
  ): Promise<DesktopSessionView> {
    // Concurrent opens of the same view share its initial snapshot instead of
    // replacing the subscription and aborting a request another caller awaits.
    const sessionId = requireString(sessionIdInput, "会话 ID")
    return this.pendingPrimaryOpen(webContents.id, sessionId) ??
      this.selectPrimary(webContents, sessionId, prepare)
  }

  async bindPrimary(
    webContents: WebContents,
    sessionId: string,
    prepare: (signal: AbortSignal) => PrimarySource | Promise<PrimarySource>
  ): Promise<void> {
    await this.selectPrimary(webContents, requireString(sessionId, "会话 ID"), prepare)
  }

  private async selectPrimary(
    webContents: WebContents,
    sessionId: string,
    prepare: (signal: AbortSignal) => PrimarySource | Promise<PrimarySource>
  ): Promise<DesktopSessionView> {
    const source = { sessionId, controller: new AbortController() }
    this.bindings.startPrimary(webContents, source)
    const promise = this.openPrimarySession(webContents, source, prepare)
    const entry = { source, promise }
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
    webContents: WebContents,
    source: SessionSubscription,
    prepare: (signal: AbortSignal) => PrimarySource | Promise<PrimarySource>
  ): Promise<DesktopSessionView> {
    const { controller, sessionId } = source
    const ownerId = webContents.id
    try {
      const { client, access } = await prepare(controller.signal)
      this.bindings.usePrimaryAccess(ownerId, source, access)
      const stream = this.sessionStream(client, source, this.primaryCursor(webContents, sessionId, access))
      const { snapshot, iterator } = await this.readInitial(stream, ownerId, primarySubscriptionSlot, source)
      controller.signal.throwIfAborted()
      const initialView = this.toView(snapshot.state, sessionId, snapshot.source)
      this.observeBinding(ownerId, primarySubscriptionSlot, source, snapshot)
      const subscriptionId = `primary:${this.nextPrimarySubscriptionId++}`
      setTimeout(() => {
        void this.pumpSession(
          stream, webContents, primarySubscriptionSlot, sessionId, controller,
          iterator, subscriptionId, snapshot, access.scopedSignal !== undefined
        )
      }, 0)
      for (const listener of this.snapshotListeners) listener(ownerId, initialView)
      return initialView
    } catch (error) {
      this.retireFailedSource(ownerId, primarySubscriptionSlot, source, error)
      throw error
    }
  }

  async openAuxSession(
    prepare: SessionSubscriptionClient | (() => Promise<SessionSubscriptionClient>),
    webContents: WebContents,
    input: OpenDesktopAuxSessionInput
  ): Promise<DesktopSessionView> {
    const subscriptionId = requireString(input.subscriptionId, "辅助订阅 ID")
    const sessionId = requireString(input.sessionId, "会话 ID")
    const slot = auxiliarySubscriptionSlot(subscriptionId)
    const controller = new AbortController()
    const subscription = { controller, sessionId }
    this.bindings.startAuxiliary(webContents, slot, subscription)
    const { stream, snapshot, iterator } = await (async () => {
      const pending = this.pendingPrimaryOpens.get(webContents.id)
      if (pending && this.bindings.isCurrent(webContents.id, primarySubscriptionSlot, pending.source)) {
        await this.waitForPendingHostBinding(webContents.id, pending.source.sessionId, controller.signal)
        pending.source.controller.signal.throwIfAborted()
        controller.signal.throwIfAborted()
      }
      const root = this.bindings.primarySession(webContents.id)
      const client = typeof prepare === "function" ? await prepare() : prepare
      controller.signal.throwIfAborted()
      this.bindings.useAuxiliaryClient(webContents.id, subscription, client, root)
      const stream = this.sessionStream(client, subscription)
      return { stream, ...await this.readInitial(stream, webContents.id, slot, subscription) }
    })().catch(error => {
      this.retireFailedSource(webContents.id, slot, subscription, error)
      throw error
    })
    controller.signal.throwIfAborted()
    this.observeBinding(webContents.id, slot, subscription, snapshot)
    setTimeout(() => {
      void this.pumpSession(
        stream,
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
    if (this.bindings.observesSession(webContents.id, slot, subscription))
      for (const listener of this.snapshotListeners) listener(webContents.id, initialView)
    return initialView
  }

  private primaryCursor(owner: WebContents, sessionId: string, access: PrimarySessionAccess) {
    if (!access.scopedSignal) return
    const document = this.bindings.documentSignal(owner)
    const previous = this.documentCursors.get(document)
    if (previous?.grant === access.scopedSignal && previous.client === access.client && previous.sessionId === sessionId)
      return previous
    const current = { grant: access.scopedSignal, client: access.client, sessionId, cursor: 0 }
    this.documentCursors.set(document, current)
    return current
  }

  private sessionStream(client: SessionSubscriptionClient, source: SessionSubscription, position = { cursor: 0 }) {
    const verified = {
      events: client.events,
      sessions: {
        getState: async (...args: Parameters<SessionSubscriptionClient["sessions"]["getState"]>) => {
          const snapshot = await client.sessions.getState(...args)
          // syncEvents keeps its old reducer state when a snapshot moves the cursor backwards.
          // The Main host needs a newly verified snapshot before issuing another binding.
          if (snapshot.session.id !== source.sessionId || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < position.cursor)
            throw new Error("后台快照与当前会话不同步。")
          return snapshot
        },
      },
    }
    return async function* () {
      for await (const update of syncEvents(verified, {
        partView: "summary", sessionId: source.sessionId, signal: source.controller.signal,
      })) {
        position.cursor = Math.max(position.cursor, update.state.lastSeq)
        yield update
      }
    }
  }

  private async readInitial(
    stream: () => AsyncGenerator<SyncEventUpdate>,
    ownerId: number,
    slot: string,
    source: SessionSubscription
  ) {
    const first = await readSubscriptionSnapshot(
      this.bindings, ownerId, slot, source,
      stream,
      "无法加载会话状态。"
    )
    if (first.snapshot.state.buckets[source.sessionId]?.session?.id !== source.sessionId)
      throw new Error("后台未返回所请求的会话。")
    return first
  }

  private observeBinding(ownerId: number, slot: string, source: SessionSubscription, update: SyncEventUpdate) {
    this.bindings.observe(ownerId, slot, source, update.source === "reconnecting" ? undefined : update.state)
  }

  private retireFailedSource(ownerId: number, slot: string, source: SessionSubscription, error: unknown) {
    if (slot === primarySubscriptionSlot && error instanceof VykorApiError &&
        (error.status === 401 || error.status === 403) &&
        this.bindings.isCurrent(ownerId, slot, source)) {
      this.bindings.closeOwner(ownerId)
    } else {
      this.bindings.retireSource(ownerId, slot, source, error instanceof VykorApiError && [404, 410].includes(error.status))
    }
  }

  private notifySnapshot(ownerId: number, sessionId: string, update: SyncEventUpdate) {
    if (!this.snapshotListeners.size) return
    const view = this.toView(update.state, sessionId, update.source)
    for (const listener of this.snapshotListeners) listener(ownerId, view)
  }

  private async pumpSession(
    stream: () => AsyncGenerator<SyncEventUpdate>,
    webContents: WebContents,
    slot: string,
    sessionId: string,
    controller: AbortController,
    iterator: AsyncIterator<SyncEventUpdate>,
    subscriptionId: string,
    initialUpdate: SyncEventUpdate,
    scopedPrimary = false
  ): Promise<void> {
    const subscription = this.bindings.source(webContents.id, slot)
    if (!subscription || subscription.controller !== controller) return
    const delivery = scopedPrimary ? undefined : this.delivery.attach(webContents, slot, subscription, subscriptionId)

    try {
      await pumpSubscription<SyncEventUpdate>({
        initialIterator: iterator,
        initialValue: initialUpdate,
        createIterator: stream,
        isActive: () =>
          !controller.signal.aborted &&
          !webContents.isDestroyed() &&
          this.bindings.isCurrent(webContents.id, slot, subscription),
        onUpdate: (update) => {
          if (update.event?.sessionId === sessionId && update.event.type.startsWith("workflow.")) {
            this.workflowRevisions.set(
              sessionId,
              Math.max(this.workflowRevisions.get(sessionId) ?? 0, update.event.seq)
            )
          }
          if (update.state.buckets[sessionId]?.session?.id !== sessionId) {
            this.bindings.retireSource(webContents.id, slot, subscription, true)
            return
          }
          const observed = this.bindings.observesSession(webContents.id, slot, subscription)
          this.observeBinding(webContents.id, slot, subscription, update)
          const delta = toDesktopSessionPartDelta(update, sessionId)
          if (!delta && (observed || this.bindings.observesSession(webContents.id, slot, subscription)))
            this.notifySnapshot(webContents.id, sessionId, update)
          delivery?.update(update, delta)
        },
        onReconnecting: (last) => {
          const observed = this.bindings.observesSession(webContents.id, slot, subscription)
          const reconnecting: SyncEventUpdate = { state: last.state, source: "reconnecting" }
          this.observeBinding(webContents.id, slot, subscription, reconnecting)
          if (observed) this.notifySnapshot(webContents.id, sessionId, reconnecting)
          delivery?.update(reconnecting)
        },
        onError: (error) => {
          if (error instanceof VykorApiError && [401, 403, 404, 410].includes(error.status)) {
            this.retireFailedSource(webContents.id, slot, subscription, error)
            return
          }
          if (!controller.signal.aborted && !webContents.isDestroyed()) {
            console.error(`[session] sync failed for ${sessionId}`, error)
          }
        },
      })
    } finally {
      delivery?.dispose()
    }
  }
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
