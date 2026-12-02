import type { SessionMessagePartRecord, SessionRecord, VykorClientState } from "@rzx/client"
import type { WebContents } from "electron"
import { IpcEvents } from "../../../shared/ipc-channels"
import { SessionSubscriptionRegistry, type SessionSubscription } from "./session-subscriptions"

export const primarySubscriptionSlot = "primary"
export const auxiliarySubscriptionSlot = (id: string) => `aux:${id}`
export const agentsSlot = auxiliarySubscriptionSlot("agents:details")

export interface PrimarySessionAccess {
  client: object
  scopedSignal?: AbortSignal
  getMessagePart?(
    messageId: string,
    partId: string,
    signal: AbortSignal
  ): Promise<SessionMessagePartRecord>
}

export interface WindowPrimarySession extends Pick<
  PrimarySessionAccess,
  "client" | "getMessagePart"
> {
  sessionId: string
  token: AbortSignal
  signal: AbortSignal
  state: VykorClientState
}

type PrimaryBinding = WindowPrimarySession & { lifetime: AbortController }

// The selection groups open auxiliary views across a refresh of the same view.
// Only the abortable references issued after verification authorize a request.
interface Selection {
  sessionId: string
  access: PrimarySessionAccess
  binding?: PrimaryBinding
}

interface AgentBinding {
  root: WindowPrimarySession
  taskId: string
  token: AbortSignal
}
export class WindowSessionBindings {
  private readonly sources = new SessionSubscriptionRegistry()
  private readonly selections = new Map<number, Selection>()
  private readonly agents = new WeakMap<SessionSubscription, AgentBinding>()
  private readonly owners = new WeakMap<SessionSubscription, WebContents>()
  private readonly documents = new WeakMap<WebContents, AbortController>()
  private readonly invalidations = new Set<(id: number) => void>()
  private readonly updates = new Set<(id: number) => void>()

  source(ownerId: number, slot: string) {
    return this.sources.get(ownerId, slot)
  }

  isCurrent(ownerId: number, slot: string, source: SessionSubscription) {
    return this.sources.isCurrent(ownerId, slot, source)
  }

  primarySession(ownerId: number): WindowPrimarySession | undefined {
    const binding = this.selections.get(ownerId)?.binding
    return binding && !binding.signal.aborted ? binding : undefined
  }

  getOwnerSessionId(ownerId: number) {
    return this.primarySession(ownerId)?.sessionId
  }

  getOwnerSessionRecord(ownerId: number): SessionRecord | undefined {
    const primary = this.primarySession(ownerId)
    return primary?.state.buckets[primary.sessionId]?.session
  }

  getOwnerPermission(ownerId: number, permissionId: string) {
    const primary = this.primarySession(ownerId)
    const permission = primary?.state.buckets[primary.sessionId]?.permissions[permissionId]
    if (permission && permission.sessionId === primary?.sessionId) return permission
  }

  getOwnerSessionToken(ownerId: number, sessionId: string): AbortSignal | undefined {
    const root = this.primarySession(ownerId)
    if (root?.sessionId === sessionId) return root.signal
    const child = this.sources.get(ownerId, agentsSlot)
    const proof = child && this.agents.get(child)
    if (
      child?.sessionId === sessionId &&
      proof &&
      proof.root === root &&
      !proof.token.aborted &&
      this.matchesAgent(root, sessionId, proof.taskId)
    )
      return proof.token
  }

  private matchesAgent(
    root: WindowPrimarySession,
    childSessionId: string,
    taskId: string
  ): boolean {
    const task = root.state.buckets[root.sessionId]?.tasks[taskId]
    return (
      task?.type === "agent" &&
      task.sessionId === root.sessionId &&
      task.childSessionId === childSessionId
    )
  }
  onOwnerInvalidated(listener: (id: number) => void): () => void {
    this.invalidations.add(listener)
    return () => {
      this.invalidations.delete(listener)
    }
  }

  onPrimaryUpdate(listener: (id: number) => void): () => void {
    this.updates.add(listener)
    return () => {
      this.updates.delete(listener)
    }
  }

  startPrimary(owner: WebContents, source: SessionSubscription) {
    const id = owner.id
    this.watch(owner, source)
    this.suspendPrimary(id)
    if (this.selections.get(id)?.sessionId !== source.sessionId) this.selections.delete(id)
    this.sources.set(id, primarySubscriptionSlot, source)
  }

  usePrimaryAccess(id: number, source: SessionSubscription, access: PrimarySessionAccess) {
    source.controller.signal.throwIfAborted()
    access.scopedSignal?.throwIfAborted()
    const previous = this.selections.get(id)
    const selection =
      previous?.sessionId === source.sessionId &&
      previous.access.client === access.client &&
      previous.access.scopedSignal === access.scopedSignal
        ? previous
        : { sessionId: source.sessionId, access }
    selection.access = access
    this.selections.set(id, selection)
    access.scopedSignal?.addEventListener(
      "abort",
      () => {
        if (this.sources.isCurrent(id, primarySubscriptionSlot, source)) this.closeOwner(id)
      },
      { once: true, signal: source.controller.signal }
    )
  }

  startAuxiliary(owner: WebContents, slot: string, source: SessionSubscription) {
    this.watch(owner, source)
    this.sources.set(owner.id, slot, source)
  }

  verifyAgent(
    ownerId: number,
    source: SessionSubscription,
    root: WindowPrimarySession,
    taskId: string
  ): boolean {
    if (
      !this.sources.isCurrent(ownerId, agentsSlot, source) ||
      this.primarySession(ownerId) !== root ||
      !this.matchesAgent(root, source.sessionId, taskId)
    )
      return false
    const token = AbortSignal.any([root.signal, source.controller.signal])
    this.agents.set(source, { root, taskId, token })
    return !token.aborted
  }
  observe(ownerId: number, slot: string, source: SessionSubscription, state?: VykorClientState) {
    if (!this.sources.isCurrent(ownerId, slot, source) || source.controller.signal.aborted) return
    if (!state) {
      this.suspendPrimary(ownerId)
      return
    }
    const selection = this.selections.get(ownerId)!
    if (selection.binding) selection.binding.state = state
    else {
      const lifetime = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, source.controller.signal])
      const { client, getMessagePart } = selection.access
      selection.binding = {
        client,
        getMessagePart,
        sessionId: source.sessionId,
        state,
        token: signal,
        signal,
        lifetime,
      }
    }
    const child = this.sources.get(ownerId, agentsSlot)
    const proof = child && this.agents.get(child)
    if (child && proof && !this.matchesAgent(selection.binding, child.sessionId, proof.taskId))
      this.retireSource(ownerId, agentsSlot, child)
    for (const listener of this.updates) listener(ownerId)
  }
  private suspendPrimary(ownerId: number) {
    const selection = this.selections.get(ownerId)
    const binding = selection?.binding
    if (!binding) return
    selection.binding = undefined
    binding.lifetime.abort()
    for (const listener of this.invalidations) listener(ownerId)
    for (const listener of this.updates) listener(ownerId)
  }

  retireSource(ownerId: number, slot: string, source: SessionSubscription, revokeImages = false) {
    if (!this.sources.isCurrent(ownerId, slot, source)) return
    if (slot === primarySubscriptionSlot) {
      this.suspendPrimary(ownerId)
      this.selections.delete(ownerId)
    }
    this.sources.delete(ownerId, slot)
    if (revokeImages) this.revokeImageAccess(source)
  }

  closeDeletedSessions(ownerId: number, sessionIds: readonly string[]) {
    for (const [slot, source] of this.sources.entries(ownerId))
      if (sessionIds.includes(source.sessionId)) this.retireSource(ownerId, slot, source, true)
  }

  closeOwner(ownerId: number) {
    this.suspendPrimary(ownerId)
    this.selections.delete(ownerId)
    this.sources.clearOwner(ownerId)
  }

  clearAll() {
    for (const ownerId of this.selections.keys()) this.suspendPrimary(ownerId)
    this.selections.clear()
    this.sources.clearAll()
  }

  private watch(owner: WebContents, source: SessionSubscription) {
    this.owners.set(source, owner)
    this.documentSignal(owner).throwIfAborted()
  }

  documentSignal(owner: WebContents): AbortSignal {
    const current = this.documents.get(owner)
    if (current) return current.signal
    if (owner.isDestroyed()) return AbortSignal.abort()
    const id = owner.id
    let document = new AbortController()
    this.documents.set(owner, document)
    const close = () => {
      document.abort()
      this.closeOwner(id)
    }
    const committed = () => {
      if (!document.signal.aborted) return
      document = new AbortController()
      this.documents.set(owner, document)
    }
    owner.once("destroyed", close)
    owner.on?.("render-process-gone", close)
    owner.on?.("did-navigate", committed)
    owner.on?.("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) close()
    })
    return document.signal
  }

  private revokeImageAccess(source: SessionSubscription) {
    const owner = this.owners.get(source)
    if (!owner || owner.isDestroyed()) return
    try {
      owner.send(IpcEvents.sessionImageAccessRevoked, source.sessionId)
    } catch {
      /* The window may already be closing. */
    }
  }
}
