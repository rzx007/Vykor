import { randomUUID } from "node:crypto"
import type { DesktopExtensionEntry } from "../../../shared/desktop-extension-types"
import type { ExtensionSession } from "./session-access"

export const sessionPlacement = (placement: string) =>
  placement === "conversation.view" || placement === "tools.panel"
export const acceptsSession = (entry: DesktopExtensionEntry) =>
  sessionPlacement(entry.placement) ||
  !!entry.component ||
  (entry.placement === "shell.floating" && entry.followSession === true)
export const sessionDenied = (): never => {
  throw new Error("当前视图没有可用的会话或所需权限。")
}

export interface SessionBinding {
  id: string
  owner: number
  entry: DesktopExtensionEntry
  client: object
  sessionId?: string
  visible: boolean
  reads?: AbortController
  viewEpoch: number
  subscribed?: boolean
  notified?: { token?: object; cursor: number | null }
  replaced: boolean
  page?: { token: object; route: object; epoch: number; scope: string }
  action?: { id: string; scope: SessionScope; revision: number; messageId?: string; text?: string }
}
export function abortSessionReads(binding: SessionBinding) {
  binding.reads?.abort()
  binding.reads = undefined
}
export interface SessionScope {
  owner: number
  route?: object
  session?: ExtensionSession
  epoch: number
}

export interface SessionDependencies {
  primarySession?(owner: number): ExtensionSession | undefined
  onSessionUpdate?(listener: (owner: number) => void): () => void
  sessionChanged?(owner: number, bindingId: string): boolean | void
}
export class WindowSessions {
  private routes = new Map<number, { sessionId: string | null }>()
  private timers = new Map<number, ReturnType<typeof setTimeout>>()
  private stop?: () => void
  constructor(
    private deps: SessionDependencies,
    private bindings: () => Iterable<SessionBinding>
  ) {}

  route(owner: number, sessionId: string | null) {
    if (
      sessionId !== null &&
      (typeof sessionId !== "string" || !sessionId || sessionId.length > 1024)
    )
      sessionDenied()
    if (this.routes.get(owner)?.sessionId === sessionId) return
    this.routes.set(owner, { sessionId })
    for (const binding of this.bindings()) {
      if (binding.owner !== owner) continue
      binding.action = undefined
      abortSessionReads(binding)
    }
    this.changed(owner)
  }
  routeIdentity(owner: number) {
    return this.routes.get(owner)
  }
  primary(owner: number, client: object) {
    const route = this.routes.get(owner)
    const primary = this.deps.primarySession?.(owner)
    return primary && primary.client === client && primary.sessionId === route?.sessionId
      ? primary
      : undefined
  }
  capture(binding: SessionBinding): SessionScope {
    const primary =
      binding.visible && acceptsSession(binding.entry)
        ? this.primary(binding.owner, binding.client)
        : undefined
    return {
      owner: binding.owner,
      route: this.routes.get(binding.owner),
      epoch: binding.viewEpoch,
      session:
        primary && (!binding.sessionId || binding.sessionId === primary.sessionId)
          ? primary
          : undefined,
    }
  }
  check(binding: SessionBinding, original: SessionScope) {
    const now = this.capture(binding)
    if (
      now.route !== original.route ||
      now.epoch !== original.epoch ||
      now.session?.token !== original.session?.token
    )
      return sessionDenied()
    return now.session
  }
  pageScope(binding: SessionBinding, scope: SessionScope) {
    if (!scope.session || !scope.route) return sessionDenied()
    const page = binding.page
    if (
      !page ||
      page.token !== scope.session.token ||
      page.route !== scope.route ||
      page.epoch !== scope.epoch
    ) {
      binding.page = {
        token: scope.session.token,
        route: scope.route,
        epoch: scope.epoch,
        scope: randomUUID(),
      }
    }
    return binding.page!.scope
  }
  visible(binding: SessionBinding, value: boolean) {
    if (typeof value !== "boolean") return sessionDenied()
    if (binding.visible === value) return
    binding.visible = value
    binding.viewEpoch++
    abortSessionReads(binding)
    binding.action = undefined
    this.refresh()
    if (value && binding.subscribed) this.changed(binding.owner)
  }
  subscribe(binding: SessionBinding, enabled: boolean) {
    binding.subscribed = enabled
    const session = this.capture(binding).session
    const cursor = session?.state.lastSeq ?? null
    binding.notified = { token: session?.token, cursor }
    this.refresh()
    return { cursor }
  }
  refresh() {
    const owners = new Set<number>()
    for (const b of this.bindings())
      if (b.subscribed && b.visible && !b.replaced) owners.add(b.owner)
    for (const [owner, timer] of this.timers)
      if (!owners.has(owner)) {
        clearTimeout(timer)
        this.timers.delete(owner)
      }
    if (owners.size && !this.stop)
      this.stop = this.deps.onSessionUpdate?.((owner) => this.changed(owner))
    if (!owners.size) {
      this.stop?.()
      this.stop = undefined
    }
  }
  catalogAvailable(owner: number) {
    this.changed(owner)
  }
  private changed(owner: number) {
    if (
      this.timers.has(owner) ||
      !Array.from(this.bindings()).some(
        (b) => b.owner === owner && b.visible && b.subscribed && !b.replaced
      )
    )
      return
    const timer = setTimeout(() => {
      this.timers.delete(owner)
      for (const binding of this.bindings()) {
        if (binding.owner !== owner || !binding.visible || !binding.subscribed || binding.replaced)
          continue
        const session = this.capture(binding).session,
          cursor = session?.state.lastSeq ?? null
        if (binding.notified?.token === session?.token && binding.notified?.cursor === cursor)
          continue
        if (this.deps.sessionChanged?.(owner, binding.id) !== false)
          binding.notified = { token: session?.token, cursor }
      }
    }, 200)
    this.timers.set(owner, timer)
  }
}
