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

export interface SidebarConnection {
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
  prepare: VykorClient["session"]["prepare"]
  library: VykorClient["session"]["library"]
  readSession(sessionID: string): Promise<Pick<SessionRecord, "id" | "storage"> | null>
  writeAccess: VykorClient["session"]["writeAccess"]
  prompt: VykorClient["session"]["prompt"]
  reconcilePrompt: VykorClient["session"]["reconcilePrompt"]
  hasPromptInput(input: { sessionID: string; inputID: string }, signal?: AbortSignal): Promise<boolean>
  create: VykorClient["session"]["create"]
  reconcileCreation: VykorClient["session"]["reconcileCreation"]
  createTemporary: VykorClient["session"]["createTemporary"]
  forkSideChat: VykorClient["session"]["forkSideChat"]
  temporaryStatus: VykorClient["session"]["temporaryStatus"]
  destroyTemporary: VykorClient["session"]["destroyTemporary"]
  agentStatus: VykorClient["session"]["agentStatus"]
  models: VykorClient["session"]["models"]
  composerCatalog: VykorClient["session"]["composerCatalog"]
  contextUsage: VykorClient["session"]["contextUsage"]
  rename: VykorClient["session"]["rename"]
  pin: VykorClient["session"]["pin"]
  configure: VykorClient["session"]["configure"]
  fork: VykorClient["session"]["fork"]
  archive: VykorClient["session"]["archive"]
  delete: VykorClient["session"]["delete"]
  compact: VykorClient["session"]["compact"]
  editLatestPrompt: VykorClient["session"]["editLatestPrompt"]
  goal: VykorClient["session"]["goal"]
  goalRequest: VykorClient["session"]["goalRequest"]
  createGoal: VykorClient["session"]["createGoal"]
  updateGoal: VykorClient["session"]["updateGoal"]
  applyGoalAction: VykorClient["session"]["applyGoalAction"]
  listWorkflows: VykorClient["session"]["listWorkflows"]
  readWorkflow: VykorClient["session"]["readWorkflow"]
  cancelWorkflow: VykorClient["session"]["cancelWorkflow"]
  capabilities: VykorClient["protocol"]["capabilities"]
  promoteQueuedPrompt: VykorClient["session"]["promoteQueuedPrompt"]
  cancelQueuedPrompt: VykorClient["session"]["cancelQueuedPrompt"]
  interrupt: VykorClient["session"]["interrupt"]
  replyPermission: VykorClient["session"]["replyPermission"]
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
    const handleError = (error: unknown, disconnectOnForbidden = false): void => {
      if (
        error instanceof IncompatibleProtocolError ||
        (error instanceof VykorApiError &&
          (error.status === 401 ||
            error.status === 426 ||
            (!desktop && (error.status === 409 || (disconnectOnForbidden && error.status === 403)))))
      ) {
        this.disconnect(error.message)
      }
    }
    const run = async <T>(
      query: (signal: AbortSignal) => Promise<T>,
      caller?: AbortSignal,
      disconnectOnForbidden = true,
      write = false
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
        if (!write || (error instanceof VykorApiError && error.status === 401))
          handleError(error, disconnectOnForbidden)
        throw error
      }
    }
    const connection: SidebarConnection = {
      baseUrl,
      signal: abort.signal,
      ...(desktop && { readAccessId: descriptor.connectionId, platform: client }),
      desktopExtensions: client.desktopExtensions,
      hasPromptInput: ({ sessionID, inputID }, caller) =>
        run(async (signal) => {
          const snapshot = await client.sessions.getState(sessionID, { signal })
          return snapshot.inputs.some(input => input.id === inputID)
        }, caller, false),
      attachments: {
        uploadDraft: (input, options) => client.attachments.uploadDraft(input, options),
        draftStatus: (input, options) => client.attachments.draftStatus(input, options),
        getScoped: (input, options) => client.attachments.getScoped(input, options),
        downloadScoped: (input, options) => client.attachments.downloadScoped(input, options),
        discardDraft: client.attachments.discardDraft.bind(client.attachments),
      },
      get libraryID() {
        return libraryID
      },
      library: (options) =>
        run(
          async (signal) => rememberLibrary(await client.session.library({ signal })),
          options?.signal,
          false
        ),
      readSession: (sessionID) => run(async (signal) => {
        try {
          const { session } = await client.sessions.getState(sessionID, { partView: "summary", signal })
          return { id: session.id, storage: session.storage }
        } catch (error) {
          if (error instanceof VykorApiError && error.status === 404) return null
          throw error
        }
      }, undefined, false),
      writeAccess: (options) =>
        run(
          async (signal) => {
            const access = await client.session.writeAccess({ signal })
            if (access.libraryID) rememberLibrary(access.libraryID)
            return access
          },
          options?.signal,
          false,
          true
        ),
      prepare: (input, options) => client.session.prepare(input, options),
      prompt: (input, options) =>
        run((signal) => client.session.prompt(input, { signal }), options?.signal, false, true),
      reconcilePrompt: (input, options) =>
        run(
          (signal) => client.session.reconcilePrompt(input, { signal }),
          options?.signal,
          false,
          true
        ),
      create: (input, options) =>
        run((signal) => client.session.create(input, { signal }), options?.signal, false, true),
      reconcileCreation: (input, options) =>
        run(
          (signal) => client.session.reconcileCreation(input, { signal }),
          options?.signal,
          false,
          true
        ),
      createTemporary: (input, options) =>
        run(
          (signal) => client.session.createTemporary(input, { signal }),
          options?.signal,
          false,
          true
        ),
      forkSideChat: (input, options) =>
        run(
          (signal) => client.session.forkSideChat(input, { signal }),
          options?.signal,
          false,
          true
        ),
      temporaryStatus: (input, options) =>
        run(
          (signal) => client.session.temporaryStatus(input, { signal }),
          options?.signal,
          false,
          true
        ),
      destroyTemporary: (input, options) =>
        run(
          (signal) => client.session.destroyTemporary(input, { signal }),
          options?.signal,
          false,
          true
        ),
      agentStatus: (input, options) =>
        run((signal) => client.session.agentStatus(input, { signal }), options?.signal, false),
      models: (input, options) =>
        run((signal) => client.session.models(input, { signal }), options?.signal, false, true),
      composerCatalog: (input, options) =>
        run(
          (signal) => client.session.composerCatalog(input, { signal }),
          options?.signal,
          false,
          true
        ),
      contextUsage: (input, options) =>
        run(
          (signal) => client.session.contextUsage(input, { signal }),
          options?.signal,
          false,
          true
        ),
      rename: (input, options) =>
        run((signal) => client.session.rename(input, { signal }), options?.signal, false, true),
      pin: (input, options) =>
        run((signal) => client.session.pin(input, { signal }), options?.signal, false, true),
      configure: (input, options) =>
        run((signal) => client.session.configure(input, { signal }), options?.signal, false, true),
      fork: (input, options) =>
        run((signal) => client.session.fork(input, { signal }), options?.signal, false, true),
      archive: (input, options) =>
        run((signal) => client.session.archive(input, { signal }), options?.signal, false, true),
      delete: (input, options) =>
        run((signal) => client.session.delete(input, { signal }), options?.signal, false, true),
      compact: (input, options) =>
        run((signal) => client.session.compact(input, { signal }), options?.signal, false, true),
      editLatestPrompt: (input, options) =>
        run(
          (signal) => client.session.editLatestPrompt(input, { signal }),
          options?.signal,
          false,
          true
        ),
      goal: (input, options) =>
        run((signal) => client.session.goal(input, { signal }), options?.signal, false, true),
      goalRequest: (input, options) =>
        run(
          (signal) => client.session.goalRequest(input, { signal }),
          options?.signal,
          false,
          true
        ),
      createGoal: (input, options) =>
        run((signal) => client.session.createGoal(input, { signal }), options?.signal, false, true),
      updateGoal: (input, options) =>
        run((signal) => client.session.updateGoal(input, { signal }), options?.signal, false, true),
      applyGoalAction: (input, options) =>
        run(
          (signal) => client.session.applyGoalAction(input, { signal }),
          options?.signal,
          false,
          true
        ),
      listWorkflows: (input, options) =>
        run(
          (signal) => client.session.listWorkflows(input, { signal }),
          options?.signal,
          false,
          true
        ),
      readWorkflow: (input, options) =>
        run(
          (signal) => client.session.readWorkflow(input, { signal }),
          options?.signal,
          false,
          true
        ),
      cancelWorkflow: (input, options) =>
        run(
          (signal) => client.session.cancelWorkflow(input, { signal }),
          options?.signal,
          false,
          true
        ),
      capabilities: (options) =>
        run(
          (signal) => client.protocol.capabilities({ ...options, signal }),
          options?.signal,
          false,
          true
        ),
      promoteQueuedPrompt: (input, options) =>
        run(
          (signal) => client.session.promoteQueuedPrompt(input, { signal }),
          options?.signal,
          false,
          true
        ),
      cancelQueuedPrompt: (input, options) =>
        run(
          (signal) => client.session.cancelQueuedPrompt(input, { signal }),
          options?.signal,
          false,
          true
        ),
      interrupt: (input, options) =>
        run((signal) => client.session.interrupt(input, { signal }), options?.signal, false, true),
      replyPermission: (input, options) =>
        run(
          (signal) => client.session.replyPermission(input, { signal }),
          options?.signal,
          false,
          true
        ),
      readPermission: (sessionID, requestID, caller) =>
        run(async signal => {
          const state = await client.sessions.getState(sessionID, { signal, partView: "summary" })
          return state.permissions.find(permission => permission.id === requestID)
        }, caller, false),
      listFiles: (sessionID, path, signal) =>
        run((request) => client.file.list({ sessionID, path }, { signal: request }), signal, false),
      readFile: (sessionID, path, signal) =>
        run(
          (request) => client.file.readText({ sessionID, path }, { signal: request }),
          signal,
          false
        ),
      readPart: (input, signal) =>
        run((request) => client.session.messagePart(input, { signal: request }), signal, false),
      readPartImage: (input, signal) => client.session.messagePartImage(input, { signal }),
      async *observe(sessionID, caller, agent) {
        const signal = AbortSignal.any([abort.signal, caller])
        try {
          for await (const view of client.session.subscribe({ sessionID, signal, agent })) {
            rememberLibrary(view.libraryID)
            yield view
          }
        } catch (error) {
          signal.throwIfAborted()
          handleError(error)
          throw error
        }
      },
      async *observeActivity(options) {
        const signal = options?.signal
          ? AbortSignal.any([abort.signal, options.signal])
          : abort.signal
        try {
          yield* client.session.activity({ signal })
        } catch (error) {
          signal.throwIfAborted()
          handleError(error)
          throw error
        }
      },
      list: (host) =>
        run(async (signal) => {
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
        run(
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
