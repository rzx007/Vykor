import { IncompatibleProtocolError, VykorApiError, VykorClient, normalizeDaemonBaseUrl, type SessionRecord, type SessionSubscriptionView } from "@rzx/client"
import { useSyncExternalStore } from "react"
import { SESSION_ACCESS_TOKEN_PATTERN } from "@vykor/protocol"
import type { DesktopProject, DesktopSessionConnection, DesktopSessionHostInfo, DesktopSessionRecord, DesktopSessionSearchResult } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import { isChannelSession, samePath, sortSessions } from "./helpers"

function pathKey(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "")
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized
}

function sidebarSession(session: SessionRecord, host?: DesktopSessionHostInfo): DesktopSessionRecord {
  const cwd = pathKey(session.cwd)
  const managed = host?.managedWorkspaceRoots.some(root =>
    cwd === pathKey(root) || cwd.startsWith(pathKey(root) + "/"))
  return desktopSessionRecord(session, managed)
}

export interface SidebarConnection {
  baseUrl: string
  signal: AbortSignal
  writeAccess: VykorClient["session"]["writeAccess"]
  prompt: VykorClient["session"]["prompt"]
  reconcilePrompt: VykorClient["session"]["reconcilePrompt"]
  create: VykorClient["session"]["create"]
  reconcileCreation: VykorClient["session"]["reconcileCreation"]
  models: VykorClient["session"]["models"]
  promoteQueuedPrompt: VykorClient["session"]["promoteQueuedPrompt"]
  cancelQueuedPrompt: VykorClient["session"]["cancelQueuedPrompt"]
  interrupt: VykorClient["session"]["interrupt"]
  replyPermission: VykorClient["session"]["replyPermission"]
  listFiles(sessionID: string, path: string, signal: AbortSignal): ReturnType<VykorClient["file"]["list"]>
  readFile(sessionID: string, path: string, signal: AbortSignal): ReturnType<VykorClient["file"]["readText"]>
  readPart(input: Parameters<VykorClient["session"]["messagePart"]>[0], signal: AbortSignal): ReturnType<VykorClient["session"]["messagePart"]>
  observe(sessionID: string, signal: AbortSignal): AsyncIterable<SessionSubscriptionView>
  list(host?: DesktopSessionHostInfo): Promise<{
    projects: DesktopProject[]
    sessions: DesktopSessionRecord[]
    archivedSessions: DesktopSessionRecord[]
  }>
  search(query: string, signal?: AbortSignal, host?: DesktopSessionHostInfo): Promise<DesktopSessionSearchResult[]>
}

export class SidebarQuery {
  private current?: { credential: DesktopSessionConnection; connection: SidebarConnection; abort: AbortController; timer?: ReturnType<typeof setTimeout> }
  private readonly listeners = new Set<() => void>()
  private version = 0
  reason = "请先连接 daemon 并授权会话列表。"

  constructor(private readonly fetchImpl?: typeof fetch) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  revision = (): number => this.version

  get connection(): SidebarConnection | undefined { return this.current?.connection }

  connect(credential: Pick<DesktopSessionConnection, "baseUrl" | "token"> & { expiresAt?: number }): SidebarConnection {
    const baseUrl = normalizeDaemonBaseUrl(credential.baseUrl)
    const token = credential.token.trim()
    const expiresAt = credential.expiresAt ?? Infinity
    if (this.current?.credential.baseUrl === baseUrl && this.current.credential.token === token)
      return this.current.connection
    this.disconnect("会话连接已切换。")
    if (!/^https:\/\//.test(baseUrl) && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname))
      throw new Error("非本机 daemon 地址必须使用 HTTPS。")
    if (!SESSION_ACCESS_TOKEN_PATTERN.test(token))
      throw new Error("请输入由 daemon 签发的普通会话凭据。")
    if (expiresAt <= Date.now()) throw new Error("会话凭据已过期，请重新授权。")
    const abort = new AbortController()
    const client = new VykorClient({ baseUrl, token, fetch: this.fetchImpl, handshakeTimeoutMs: 15_000 })
    const handleError = (error: unknown, disconnectOnForbidden = false): void => {
      if (error instanceof IncompatibleProtocolError ||
        (error instanceof VykorApiError && (error.status === 401 || error.status === 426 || error.status === 409 ||
          (disconnectOnForbidden && error.status === 403)))) {
        this.disconnect(error.message)
      }
    }
    const run = async <T,>(query: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal, disconnectOnForbidden = true, write = false): Promise<T> => {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15_000), ...(caller ? [caller] : [])])
      try {
        const result = await query(signal)
        signal.throwIfAborted()
        return result
      } catch (error) {
        signal.throwIfAborted()
        if (!write || error instanceof VykorApiError && error.status === 401) handleError(error, disconnectOnForbidden)
        throw error
      }
    }
    const connection: SidebarConnection = {
      baseUrl,
      signal: abort.signal,
      writeAccess: options => run(signal => client.session.writeAccess({ signal }), options?.signal, false, true),
      prompt: (input, options) => run(signal => client.session.prompt(input, { signal }), options?.signal, false, true),
      reconcilePrompt: (input, options) => run(signal => client.session.reconcilePrompt(input, { signal }), options?.signal, false, true),
      create: (input, options) => run(signal => client.session.create(input, { signal }), options?.signal, false, true),
      reconcileCreation: (input, options) => run(signal => client.session.reconcileCreation(input, { signal }), options?.signal, false, true),
      models: (input, options) => run(signal => client.session.models(input, { signal }), options?.signal, false, true),
      promoteQueuedPrompt: (input, options) => run(signal => client.session.promoteQueuedPrompt(input, { signal }), options?.signal, false, true),
      cancelQueuedPrompt: (input, options) => run(signal => client.session.cancelQueuedPrompt(input, { signal }), options?.signal, false, true),
      interrupt: (input, options) => run(signal => client.session.interrupt(input, { signal }), options?.signal, false, true),
      replyPermission: (input, options) => run(signal => client.session.replyPermission(input, { signal }), options?.signal, false, true),
      listFiles: (sessionID, path, signal) => run(
        request => client.file.list({ sessionID, path }, { signal: request }), signal, false),
      readFile: (sessionID, path, signal) => run(
        request => client.file.readText({ sessionID, path }, { signal: request }), signal, false),
      readPart: (input, signal) => run(
        request => client.session.messagePart(input, { signal: request }), signal, false),
      async *observe(sessionID, caller) {
        const signal = AbortSignal.any([abort.signal, caller])
        try {
          yield* client.session.subscribe({ sessionID, signal })
        } catch (error) {
          signal.throwIfAborted()
          handleError(error)
          throw error
        }
      },
      list: host => run(async signal => {
        const [records, projectRecords] = await Promise.all([
          client.session.list({ includeArchived: true, limit: 400 }, { signal }),
          client.session.projects({ signal }),
        ])
        const recordsByWorkspace = records.map(session => sidebarSession(session, host))
        const channelPaths = new Set(recordsByWorkspace.filter(isChannelSession).map(item => pathKey(item.cwd)))
        const legacyRoot = host?.documentsDir && pathKey(host.documentsDir) + "/Vykor/"
        const projects = projectRecords.filter(project => {
          const path = pathKey(project.path)
          const legacy = legacyRoot && path.toLowerCase().startsWith(legacyRoot.toLowerCase())
            && /^\d{4}-\d{2}-\d{2}\/x[1-9]\d*$/.test(path.slice(legacyRoot.length))
          return !legacy && !channelPaths.has(path)
        }).map(project => ({ ...project, available: true }))
        const grouped = recordsByWorkspace.map(session =>
          !session.projectId && !projects.some(project => samePath(project.path, session.cwd))
            ? { ...session, workspaceMode: "outside_project" as const } : session)
        return {
          projects,
          sessions: sortSessions(grouped.filter(session => session.status !== "archived")),
          archivedSessions: sortSessions(grouped.filter(session => session.status === "archived")),
        }
      }),
      search: (query, caller, host) => run(async signal =>
        (await client.session.search({ query, limit: 30 }, { signal }))
          .map(result => ({ ...result, session: sidebarSession(result.session, host) })), caller),
    }
    const timer = Number.isFinite(expiresAt)
      ? setTimeout(() => this.disconnect("会话凭据已过期，请重新授权。"), expiresAt - Date.now()) : undefined
    this.current = { credential: { baseUrl, token, expiresAt }, connection, abort, timer }
    this.notify()
    return connection
  }

  disconnect(reason: string): void {
    this.reason = reason
    if (!this.current) return
    const { abort, timer } = this.current
    this.current = undefined
    abort.abort(new DOMException(reason, "AbortError"))
    clearTimeout(timer)
    this.notify()
  }

  private notify(): void {
    this.version += 1
    for (const listener of this.listeners) listener()
  }
}

export const sidebarQuery = new SidebarQuery()

export function useSidebarConnection(): SidebarConnection | undefined {
  useSyncExternalStore(sidebarQuery.subscribe, sidebarQuery.revision, sidebarQuery.revision)
  return sidebarQuery.connection
}
