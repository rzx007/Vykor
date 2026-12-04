import {
  IncompatibleProtocolError,
  VykorApiError,
  VykorClient,
  normalizeDaemonBaseUrl,
  type AgentSessionViewTarget,
  type SessionRecord,
  type SessionSubscriptionView,
} from "@rzx/client"
import { useSyncExternalStore } from "react"
import { DESKTOP_DOCUMENT_HEADER, SESSION_ACCESS_TOKEN_PATTERN, type PermissionRequestRecord } from "@vykor/protocol"
import type {
  DesktopProject,
  DesktopSessionConnection,
  DesktopSessionHostInfo,
  DesktopSessionRecord,
  DesktopSessionSearchResult,
} from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import { isChannelSession, samePath, sortSessions } from "./helpers"

function pathKey(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "")
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized
}

function sidebarSession(
  session: SessionRecord,
  host?: DesktopSessionHostInfo
): DesktopSessionRecord {
  const cwd = pathKey(session.cwd)
  const managed = host?.managedWorkspaceRoots.some(
    (root) => cwd === pathKey(root) || cwd.startsWith(pathKey(root) + "/")
  )
  return desktopSessionRecord(session, managed)
}

type DesktopPlatformConnection = Pick<VykorClient,
  "attachments" | "auth" | "channels" | "development" | "knowledge" | "maintenance" |
  "mcp" | "permissions" | "pluginApps" | "plugins" | "projects" | "protocol" | "providers" |
  "runtime" | "schedule" | "skills" | "system" | "terminal"
>

type SidebarSessionMethods = Pick<VykorClient["session"],
  "prepare" | "library" | "writeAccess" | "prompt" | "reconcilePrompt" | "create" |
  "reconcileCreation" | "createTemporary" | "forkSideChat" | "temporaryStatus" | "destroyTemporary" |
  "agentStatus" | "models" | "composerCatalog" | "contextUsage" | "rename" | "pin" |
  "configure" | "fork" | "archive" | "delete" | "compact" | "editLatestPrompt" |
  "goal" | "goalRequest" | "createGoal" | "updateGoal" | "applyGoalAction" |
  "listWorkflows" | "readWorkflow" | "cancelWorkflow" | "promoteQueuedPrompt" |
  "cancelQueuedPrompt" | "interrupt" | "replyPermission" | "retrySessionHandoff"
>

export interface SidebarConnection extends SidebarSessionMethods {
  platform?: DesktopPlatformConnection
  baseUrl: string
  signal: AbortSignal
  readAccessId?: string
  desktopExtensions: Pick<VykorClient["desktopExtensions"], "catalog" | "subscribe">
  attachments: Pick<
    VykorClient["attachments"],
    "uploadDraft" | "draftStatus" | "getScoped" | "downloadScoped" | "discardDraft"
  >
  libraryID?: string
  readSession(sessionID: string): Promise<Pick<SessionRecord, "id" | "storage"> | null>
  hasPromptInput(input: { sessionID: string; inputID: string }, signal?: AbortSignal): Promise<boolean>
  capabilities: VykorClient["protocol"]["capabilities"]
  readPermission(sessionID: string, requestID: string, signal: AbortSignal): Promise<PermissionRequestRecord | undefined>
  listFiles(
    sessionID: string,
    path: string,
    signal: AbortSignal
  ): ReturnType<VykorClient["file"]["list"]>
  readFile(
    sessionID: string,
    path: string,
    signal: AbortSignal
  ): ReturnType<VykorClient["file"]["readText"]>
  readPart(
    input: Parameters<VykorClient["session"]["messagePart"]>[0],
    signal: AbortSignal
  ): ReturnType<VykorClient["session"]["messagePart"]>
  readPartImage(
    input: Parameters<VykorClient["session"]["messagePartImage"]>[0],
    signal: AbortSignal
  ): ReturnType<VykorClient["session"]["messagePartImage"]>
  observeActivity: VykorClient["session"]["activity"]
  observe(
    sessionID: string,
    signal: AbortSignal,
    agent?: AgentSessionViewTarget
  ): AsyncIterable<SessionSubscriptionView>
  list(host?: DesktopSessionHostInfo): Promise<{
    projects: DesktopProject[]
    sessions: DesktopSessionRecord[]
    archivedSessions: DesktopSessionRecord[]
  }>
  search(
    query: string,
    signal?: AbortSignal,
    host?: DesktopSessionHostInfo
  ): Promise<DesktopSessionSearchResult[]>
}

export class SidebarQuery {
  private current?: {
    identity: string
    connection: SidebarConnection
    abort: AbortController
  }
  private readonly listeners = new Set<() => void>()
  private version = 0
  reason = "正在连接后台。"

  constructor(private readonly fetchImpl?: typeof fetch) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  revision = (): number => this.version

  get connection(): SidebarConnection | undefined {
    return this.current?.connection
  }

  connect(
    descriptor: DesktopSessionConnection | { baseUrl: string; token: string }
  ): SidebarConnection {
    const baseUrl = normalizeDaemonBaseUrl(descriptor.baseUrl)
    const desktop = "connectionId" in descriptor
    const { hostname } = new URL(baseUrl)
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(hostname)
    const identity = desktop ? descriptor.connectionId : descriptor.token.trim()
    if (this.current?.connection.baseUrl === baseUrl && this.current.identity === identity)
      return this.current.connection
    this.disconnect("会话连接已切换。")
    if (desktop && (!local || !identity)) throw new Error("桌面后台连接信息无效。")
    if (!local && !baseUrl.startsWith("https://"))
      throw new Error("非本机 daemon 地址必须使用 HTTPS。")
    if (!desktop && !SESSION_ACCESS_TOKEN_PATTERN.test(identity))
      throw new Error("请输入由 daemon 签发的普通会话凭据。")
    const abort = new AbortController()
    const client = new VykorClient({
      baseUrl,
      token: desktop ? undefined : identity,
      handshakeTimeoutMs: 15_000,
      fetch: (input, init) => {
        const headers = desktop ? new Headers(init?.headers) : undefined
        headers?.set(DESKTOP_DOCUMENT_HEADER, identity)
        return (this.fetchImpl ?? fetch)(input, {
          ...init,
          ...(headers && { headers, redirect: "error", credentials: "omit", cache: "no-store" }),
          signal: init?.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal,
        })
      },
    })
    let libraryID: string | undefined
    const rememberLibrary = (id: string) => {
      libraryID = id
      return id
    }
    const onReadError = (error: unknown, scope: "directory" | "target" = "directory"): void => {
      if (
        error instanceof IncompatibleProtocolError ||
        (error instanceof VykorApiError &&
          (error.status === 401 ||
            error.status === 426 ||
            (!desktop && (error.status === 409 || (scope === "directory" && error.status === 403)))))
      ) {
        this.disconnect(error.message)
      }
    }
    // A denied or conflicting operation can still belong to a usable connection.
    const onOperationError = (error: unknown) => {
      if (error instanceof VykorApiError && error.status === 401) this.disconnect(error.message)
    }
    const runRequest = async <T>(
      query: (signal: AbortSignal) => Promise<T>,
      caller: AbortSignal | undefined,
      onError: (error: unknown) => void
    ): Promise<T> => {
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(15_000),
        ...(caller ? [caller] : []),
      ])
      try {
        const result = await query(signal)
        signal.throwIfAborted()
        return result
      } catch (error) {
        signal.throwIfAborted()
        onError(error)
        throw error
      }
    }
    const read = <T>(query: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal) =>
      runRequest(query, caller, onReadError)
    const readTarget = <T>(query: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal) =>
      runRequest(query, caller, error => onReadError(error, "target"))
    const runOperation = <T>(query: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal) =>
      runRequest(query, caller, onOperationError)
    type RequestOptions = { signal?: AbortSignal }
    const operation = <Input, Result>(method: (input: Input, options?: RequestOptions) => Promise<Result>) =>
      (input: Input, options?: RequestOptions) =>
        runOperation(signal => method(input, { signal }), options?.signal)
    const subscribe = async function* <T>(stream: (signal: AbortSignal) => AsyncIterable<T>, caller?: AbortSignal) {
      const signal = caller ? AbortSignal.any([abort.signal, caller]) : abort.signal
      try {
        yield* stream(signal)
      } catch (error) {
        signal.throwIfAborted()
        onReadError(error, "target")
        throw error
      }
    }
    const session = client.session
    const connection: SidebarConnection = {
      baseUrl,
      signal: abort.signal,
      ...(desktop && { readAccessId: descriptor.connectionId, platform: client }),
      desktopExtensions: client.desktopExtensions,
      hasPromptInput: ({ sessionID, inputID }, caller) =>
        readTarget(async (signal) => {
          const snapshot = await client.sessions.getState(sessionID, { signal })
          return snapshot.inputs.some(input => input.id === inputID)
        }, caller),
      attachments: client.attachments,
      get libraryID() {
        return libraryID
      },
      library: (options) =>
        readTarget(async signal => rememberLibrary(await session.library({ signal })), options?.signal),
      readSession: (sessionID) => readTarget(async (signal) => {
        try {
          const { session } = await client.sessions.getState(sessionID, { partView: "summary", signal })
          return { id: session.id, storage: session.storage }
        } catch (error) {
          if (error instanceof VykorApiError && error.status === 404) return null
          throw error
        }
      }),
      writeAccess: (options) =>
        runOperation(async (signal) => {
          const access = await session.writeAccess({ signal })
          if (access.libraryID) rememberLibrary(access.libraryID)
          return access
        }, options?.signal),
      prepare: session.prepare.bind(session),
      prompt: operation(session.prompt.bind(session)),
      reconcilePrompt: operation(session.reconcilePrompt.bind(session)),
      create: operation(session.create.bind(session)),
      reconcileCreation: operation(session.reconcileCreation.bind(session)),
      createTemporary: operation(session.createTemporary.bind(session)),
      forkSideChat: operation(session.forkSideChat.bind(session)),
      temporaryStatus: operation(session.temporaryStatus.bind(session)),
      destroyTemporary: operation(session.destroyTemporary.bind(session)),
      agentStatus: (input, options) => readTarget(signal => session.agentStatus(input, { signal }), options?.signal),
      models: (input, options) => runOperation(signal => session.models(input, { signal }), options?.signal),
      composerCatalog: operation(session.composerCatalog.bind(session)),
      contextUsage: operation(session.contextUsage.bind(session)),
      rename: operation(session.rename.bind(session)),
      pin: operation(session.pin.bind(session)),
      configure: operation(session.configure.bind(session)),
      fork: operation(session.fork.bind(session)),
      archive: operation(session.archive.bind(session)),
      delete: operation(session.delete.bind(session)),
      compact: operation(session.compact.bind(session)),
      editLatestPrompt: operation(session.editLatestPrompt.bind(session)),
      goal: operation(session.goal.bind(session)),
      goalRequest: operation(session.goalRequest.bind(session)),
      createGoal: operation(session.createGoal.bind(session)),
      updateGoal: operation(session.updateGoal.bind(session)),
      applyGoalAction: operation(session.applyGoalAction.bind(session)),
      listWorkflows: operation(session.listWorkflows.bind(session)),
      readWorkflow: operation(session.readWorkflow.bind(session)),
      cancelWorkflow: operation(session.cancelWorkflow.bind(session)),
      retrySessionHandoff: operation(session.retrySessionHandoff.bind(session)),
      capabilities: (options) =>
        runOperation(signal => client.protocol.capabilities({ ...options, signal }), options?.signal),
      promoteQueuedPrompt: operation(session.promoteQueuedPrompt.bind(session)),
      cancelQueuedPrompt: operation(session.cancelQueuedPrompt.bind(session)),
      interrupt: operation(session.interrupt.bind(session)),
      replyPermission: operation(session.replyPermission.bind(session)),
      readPermission: (sessionID, requestID, caller) =>
        readTarget(async (signal) => {
          const state = await client.sessions.getState(sessionID, { signal, partView: "summary" })
          return state.permissions.find(permission => permission.id === requestID)
        }, caller),
      listFiles: (sessionID, path, signal) =>
        readTarget(request => client.file.list({ sessionID, path }, { signal: request }), signal),
      readFile: (sessionID, path, signal) =>
        readTarget(request => client.file.readText({ sessionID, path }, { signal: request }), signal),
      readPart: (input, signal) =>
        readTarget(request => session.messagePart(input, { signal: request }), signal),
      readPartImage: (input, signal) => session.messagePartImage(input, { signal }),
      observe(sessionID, caller, agent) {
        return subscribe(async function* (signal) {
          for await (const view of session.subscribe({ sessionID, signal, agent, textDeltaBatchMs: 40 })) {
            rememberLibrary(view.libraryID)
            yield view
          }
        }, caller)
      },
      observeActivity: (options) => subscribe(signal => session.activity({ signal }), options?.signal),
      list: (host) =>
        read(async (signal) => {
          const [records, projectRecords] = await Promise.all([
            client.session.list({ includeArchived: true, limit: 400 }, { signal }),
            client.session.projects({ signal }),
          ])
          const recordsByWorkspace = records.map((session) => sidebarSession(session, host))
          const channelPaths = new Set(
            recordsByWorkspace.filter(isChannelSession).map((item) => pathKey(item.cwd))
          )
          const legacyRoot = host?.documentsDir && pathKey(host.documentsDir) + "/Vykor/"
          const projects = projectRecords
            .filter((project) => {
              const path = pathKey(project.path)
              const legacy =
                legacyRoot &&
                path.toLowerCase().startsWith(legacyRoot.toLowerCase()) &&
                /^\d{4}-\d{2}-\d{2}\/x[1-9]\d*$/.test(path.slice(legacyRoot.length))
              return !legacy && !channelPaths.has(path)
            })
            .map((project) => ({ ...project, available: true }))
          const grouped = recordsByWorkspace.map((session) =>
            !session.projectId && !projects.some((project) => samePath(project.path, session.cwd))
              ? { ...session, workspaceMode: "outside_project" as const }
              : session
          )
          return {
            projects,
            sessions: sortSessions(grouped.filter((session) => session.status !== "archived")),
            archivedSessions: sortSessions(
              grouped.filter((session) => session.status === "archived")
            ),
          }
        }),
      search: (query, caller, host) =>
        read(
          async (signal) =>
            (await client.session.search({ query, limit: 30 }, { signal })).map((result) => ({
              ...result,
              session: sidebarSession(result.session, host),
            })),
          caller
        ),
    }
    this.current = { identity, connection, abort }
    this.notify()
    return connection
  }

  disconnect(reason: string): void {
    this.reason = reason
    if (!this.current) return
    const { abort } = this.current
    this.current = undefined
    abort.abort(new DOMException(reason, "AbortError"))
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
