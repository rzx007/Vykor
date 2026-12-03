import { setTimeout as delay } from "node:timers/promises"
import type { WebContents } from "electron"
import {
  syncEvents,
  VykorApiError,
  selectSessionRuns,
  type SessionRunRecord,
  type SessionRecord,
  type VykorClient,
  type SyncEventUpdate,
} from "@rzx/client"

import type { BindDesktopAgentSessionInput } from "../../../shared/session-types"
import { pumpSubscription } from "./session-subscription-pump"
import { readSubscriptionSnapshot, type SessionSubscription } from "./session-subscriptions"
import {
  agentsSlot,
  primarySubscriptionSlot,
  WindowSessionBindings,
  type PrimarySessionAccess,
} from "./window-session-bindings"

type SessionSubscriptionClient = Parameters<typeof syncEvents>[0]
type PrimarySource = { client: SessionSubscriptionClient; access: PrimarySessionAccess }
export interface HostSessionStatus {
  session: Pick<SessionRecord, "id" | "status">
  runs: { id: string; status: SessionRunRecord["status"] }[]
  syncStatus: "connected" | "reconnecting"
}

export class SessionSubscriptionService {
  private readonly documentCursors = new WeakMap<
    AbortSignal,
    {
      grant: AbortSignal
      client: object
      sessions: Map<string, { cursor: number }>
    }
  >()
  private readonly pendingPrimaryOpens = new Map<
    number,
    {
      source: SessionSubscription
      promise: Promise<HostSessionStatus>
    }
  >()
  private readonly snapshotListeners = new Set<
    (ownerId: number, status: HostSessionStatus) => void
  >()
  private readonly agentBindings = new WeakMap<SessionSubscription, string>()

  constructor(readonly bindings = new WindowSessionBindings()) {}

  hasPrimary(webContentsId: number, sessionId: string): boolean {
    const sub = this.bindings.source(webContentsId, primarySubscriptionSlot)
    return sub?.sessionId === sessionId
  }

  onOwnerSnapshot(listener: (ownerId: number, view: HostSessionStatus) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  closeAgentBinding(ownerId: number, bindingId: string): void {
    const source = this.bindings.source(ownerId, agentsSlot)
    if (source && this.agentBindings.get(source) === bindingId)
      this.bindings.retireSource(ownerId, agentsSlot, source)
  }

  async bindAgent(
    webContents: WebContents,
    input: BindDesktopAgentSessionInput,
    prepare: () => Promise<{ client: VykorClient; scopedClient: VykorClient; signal: AbortSignal }>
  ): Promise<void> {
    const sessionId = requireString(input?.sessionId, "会话 ID")
    const parentSessionId = requireString(input?.parentSessionId, "父会话 ID")
    const taskId = requireString(input?.taskId, "任务 ID")
    const bindingId = requireString(input?.bindingId, "绑定 ID")
    const owner = webContents.id
    const primary = this.bindings.source(owner, primarySubscriptionSlot)
    if (primary?.sessionId !== parentSessionId) throw new Error("原主会话已切换。")
    const source = { sessionId, controller: new AbortController() }
    this.bindings.startAuxiliary(webContents, agentsSlot, source)
    this.agentBindings.set(source, bindingId)
    const { signal } = source.controller
    const retire = () => this.bindings.retireSource(owner, agentsSlot, source)
    const selectionSignal = AbortSignal.any([signal, primary.controller.signal])
    selectionSignal.addEventListener("abort", retire, { once: true, signal })
    try {
      await this.waitForPendingHostBinding(owner, parentSessionId, selectionSignal)
      selectionSignal.throwIfAborted()
      const root = this.bindings.primarySession(owner)
      if (!root || root.sessionId !== parentSessionId) throw new Error("原主会话不可用。")
      const access = await prepare()
      if (access.client !== root.client) throw new Error("原主会话连接已切换。")
      const current = AbortSignal.any([selectionSignal, access.signal, root.signal])
      current.throwIfAborted()
      const stream = access.scopedClient.session
        .observeAgentStatus(
          {
            sessionID: sessionId,
            agent: { parentSessionID: parentSessionId, taskID: taskId },
          },
          { signal: current }
        )
        [Symbol.asyncIterator]()
      const first = await stream.next()
      current.throwIfAborted()
      if (first.done || first.value.sessionID !== sessionId)
        throw new Error("原子智能体会话不可用。")
      if (!this.bindings.verifyAgent(owner, source, root, taskId))
        throw new Error("子智能体的会话关系已变化。")
      const publish = (
        status: SessionRecord["status"],
        syncStatus: "connected" | "reconnecting"
      ) => {
        this.publish(owner, { session: { id: sessionId, status }, runs: [], syncStatus })
      }
      publish(first.value.status, "connected")
      void (async () => {
        let latest = first.value.status
        try {
          while (!current.aborted) {
            const next = await stream.next()
            if (next.done || current.aborted || next.value.sessionID !== sessionId) break
            latest = next.value.status
            if (!this.bindings.getOwnerSessionToken(owner, sessionId)) break
            publish(latest, "connected")
          }
        } catch {
          // The native binding expires as soon as its independently checked status stops.
        } finally {
          if (this.bindings.isCurrent(owner, agentsSlot, source)) publish(latest, "reconnecting")
          retire()
          await stream.return?.()
        }
      })().catch(() => undefined)
    } catch (error) {
      retire()
      throw error
    }
  }

  clearAll(): void {
    this.bindings.clearAll()
  }

  pendingPrimaryOpen(ownerId: number, sessionId: string): Promise<HostSessionStatus> | undefined {
    const pending = this.pendingPrimaryOpens.get(ownerId)
    if (
      pending?.source.sessionId === sessionId &&
      this.bindings.isCurrent(ownerId, primarySubscriptionSlot, pending.source)
    )
      return pending.promise
  }

  async waitForPendingHostBinding(
    ownerId: number,
    sessionId: string,
    caller?: AbortSignal
  ): Promise<void> {
    const source = this.bindings.source(ownerId, primarySubscriptionSlot)
    const pending = this.pendingPrimaryOpen(ownerId, sessionId)
    if (!source || !pending) return
    const timer = new AbortController()
    const signal = AbortSignal.any([
      source.controller.signal,
      timer.signal,
      ...(caller ? [caller] : []),
    ])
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
  ): Promise<HostSessionStatus> {
    access.scopedSignal?.throwIfAborted()
    return this.openPrimary(webContents, sessionIdInput, () => ({ client, access }))
  }

  async openPrimary(
    webContents: WebContents,
    sessionIdInput: string,
    prepare: (signal: AbortSignal) => PrimarySource | Promise<PrimarySource>
  ): Promise<HostSessionStatus> {
    // Concurrent opens of the same view share its initial snapshot instead of
    // replacing the subscription and aborting a request another caller awaits.
    const sessionId = requireString(sessionIdInput, "会话 ID")
    return (
      this.pendingPrimaryOpen(webContents.id, sessionId) ??
      this.selectPrimary(webContents, sessionId, prepare)
    )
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
  ): Promise<HostSessionStatus> {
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
  ): Promise<HostSessionStatus> {
    const { controller, sessionId } = source
    const ownerId = webContents.id
    try {
      const { client, access } = await prepare(controller.signal)
      this.bindings.usePrimaryAccess(ownerId, source, access)
      const stream = this.sessionStream(
        client,
        source,
        this.primaryCursor(webContents, sessionId, access)
      )
      const { snapshot, iterator } = await this.readInitial(
        stream,
        ownerId,
        primarySubscriptionSlot,
        source
      )
      controller.signal.throwIfAborted()
      this.observeBinding(ownerId, primarySubscriptionSlot, source, snapshot)
      const initialView = this.hostStatus(snapshot, sessionId)
      setTimeout(() => {
        void this.pumpSession(stream, webContents, source, iterator, snapshot)
      }, 0)
      this.publish(ownerId, initialView)
      return initialView
    } catch (error) {
      this.retireFailedSource(ownerId, primarySubscriptionSlot, source, error)
      throw error
    }
  }

  private primaryCursor(owner: WebContents, sessionId: string, access: PrimarySessionAccess) {
    if (!access.scopedSignal) return
    const document = this.bindings.documentSignal(owner)
    let scope = this.documentCursors.get(document)
    if (scope?.grant !== access.scopedSignal || scope.client !== access.client) {
      scope = { grant: access.scopedSignal, client: access.client, sessions: new Map() }
      this.documentCursors.set(document, scope)
    }
    let position = scope.sessions.get(sessionId)
    if (!position) {
      position = { cursor: 0 }
      scope.sessions.set(sessionId, position)
    }
    return position
  }

  private sessionStream(
    client: SessionSubscriptionClient,
    source: SessionSubscription,
    position = { cursor: 0 }
  ) {
    const verified = {
      events: client.events,
      sessions: {
        getState: async (
          ...args: Parameters<SessionSubscriptionClient["sessions"]["getState"]>
        ) => {
          const snapshot = await client.sessions.getState(...args)
          // syncEvents keeps its old reducer state when a snapshot moves the cursor backwards.
          // The Main host needs a newly verified snapshot before issuing another binding.
          if (
            snapshot.session.id !== source.sessionId ||
            !Number.isSafeInteger(snapshot.cursor) ||
            snapshot.cursor < position.cursor
          )
            throw new Error("后台快照与当前会话不同步。")
          return snapshot
        },
      },
    }
    return async function* () {
      for await (const update of syncEvents(verified, {
        partView: "summary",
        sessionId: source.sessionId,
        signal: source.controller.signal,
        textDeltaBatchMs: 40,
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
      this.bindings,
      ownerId,
      slot,
      source,
      stream,
      "无法加载会话状态。"
    )
    if (first.snapshot.state.buckets[source.sessionId]?.session?.id !== source.sessionId)
      throw new Error("后台未返回所请求的会话。")
    return first
  }

  private observeBinding(
    ownerId: number,
    slot: string,
    source: SessionSubscription,
    update: SyncEventUpdate
  ) {
    this.bindings.observe(
      ownerId,
      slot,
      source,
      update.source === "reconnecting" ? undefined : update.state
    )
  }

  private retireFailedSource(
    ownerId: number,
    slot: string,
    source: SessionSubscription,
    error: unknown
  ) {
    if (
      slot === primarySubscriptionSlot &&
      error instanceof VykorApiError &&
      (error.status === 401 || error.status === 403) &&
      this.bindings.isCurrent(ownerId, slot, source)
    ) {
      this.bindings.closeOwner(ownerId)
    } else {
      this.bindings.retireSource(
        ownerId,
        slot,
        source,
        error instanceof VykorApiError && [404, 410].includes(error.status)
      )
    }
  }

  private hostStatus(update: SyncEventUpdate, sessionId: string): HostSessionStatus {
    const bucket = update.state.buckets[sessionId]
    const session = bucket?.session
    if (!session) throw new Error(`会话 ${sessionId} 不存在。`)
    return {
      session: { id: session.id, status: session.status },
      runs: selectSessionRuns(bucket).map(({ id, status }) => ({ id, status })),
      syncStatus: update.source === "reconnecting" ? "reconnecting" : "connected",
    }
  }

  private publish(owner: number, status: HostSessionStatus): void {
    for (const listener of this.snapshotListeners) listener(owner, status)
  }

  private async pumpSession(
    stream: () => AsyncGenerator<SyncEventUpdate>,
    webContents: WebContents,
    source: SessionSubscription,
    iterator: AsyncIterator<SyncEventUpdate>,
    initialUpdate: SyncEventUpdate
  ): Promise<void> {
    const owner = webContents.id
    const { sessionId, controller } = source
    const slot = primarySubscriptionSlot
    await pumpSubscription<SyncEventUpdate>({
      initialIterator: iterator,
      initialValue: initialUpdate,
      createIterator: stream,
      isActive: () =>
        !controller.signal.aborted &&
        !webContents.isDestroyed() &&
        this.bindings.isCurrent(owner, slot, source),
      onUpdate: (update) => {
        if (update.state.buckets[sessionId]?.session?.id !== sessionId) {
          this.bindings.retireSource(owner, slot, source, true)
          return
        }
        this.observeBinding(owner, slot, source, update)
        if (update.event?.type !== "session.message.part.delta")
          this.publish(owner, this.hostStatus(update, sessionId))
      },
      onReconnecting: (last) => {
        const update: SyncEventUpdate = { state: last.state, source: "reconnecting" }
        this.observeBinding(owner, slot, source, update)
        this.publish(owner, this.hostStatus(update, sessionId))
      },
      onError: (error) => {
        if (error instanceof VykorApiError && [401, 403, 404, 410].includes(error.status)) {
          this.retireFailedSource(owner, slot, source, error)
          return
        }
        if (!controller.signal.aborted && !webContents.isDestroyed())
          console.error(`[session] sync failed for ${sessionId}`, error)
      },
    })
  }
}
function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空。`)
  return value.trim()
}
