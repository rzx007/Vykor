import type { AgentSessionViewTarget, SessionSubscriptionView } from "@rzx/client"
import { isOrdinarySessionReadTarget } from "@vykor/protocol"
import type { DesktopSessionRecord } from "@shared/session-types"
import type { SidebarConnection } from "./sidebar-query"

export function usesDirectSessionRead(session?: DesktopSessionRecord): boolean {
  return (
    !session ||
    isOrdinarySessionReadTarget(session) ||
    (session.storage === "memory" &&
      session.metadata.childId === undefined &&
      session.metadata.origin !== "child_session")
  )
}

export interface SessionReadAccess {
  sessionID: string
  libraryID?: string
  recovery?: string
  connection: SidebarConnection
  signal: AbortSignal
  agent?: AgentSessionViewTarget
  sideChatParentId?: string
}

export class StaleSessionSnapshotError extends Error {
  constructor() {
    super("后台快照与当前会话不同步。")
  }
}

// 重开会话会换一个 SDK 迭代器。当前连接只保留最近观察的会话及已核实的位置。
type ObservedPosition = { libraryID: string; cursor: number }
const lastObserved = new WeakMap<SidebarConnection, Map<string, ObservedPosition>>()

/** Deliver state changes promptly and batch consecutive text chunks, including in background tabs. */
export function observeSession(
  connection: SidebarConnection,
  sessionID: string,
  update: (view: SessionSubscriptionView, access?: SessionReadAccess) => void,
  onError: (error: unknown) => void,
  signal: AbortSignal,
  agent?: AgentSessionViewTarget,
  sideChatParentId?: string
): Promise<void> {
  const viewKey = JSON.stringify([
    sessionID,
    agent?.parentSessionID,
    agent?.taskID,
    sideChatParentId,
  ])
  const positions = lastObserved.get(connection) ?? new Map<string, ObservedPosition>()
  lastObserved.set(connection, positions)
  let previous = positions.get(viewKey)
  const current = AbortSignal.any([connection.signal, signal])
  let recovery: string | undefined
  let connected: AbortController | undefined
  let access: SessionReadAccess | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: SessionSubscriptionView | undefined
  const clear = (): void => {
    clearTimeout(timer)
    timer = undefined
    pending = undefined
  }
  current.addEventListener("abort", clear, { once: true })
  return (async () => {
    try {
      for await (const view of connection.observe(sessionID, current, agent)) {
        if (current.aborted) return
        if (previous?.libraryID === view.libraryID && view.cursor < previous.cursor) {
          throw new StaleSessionSnapshotError()
        }
        previous = { libraryID: view.libraryID, cursor: view.cursor }
        const highest = positions.get(viewKey)
        if (highest?.libraryID !== view.libraryID || highest.cursor < view.cursor)
          positions.set(viewKey, previous)
        if (view.status === "reconnecting") {
          connected?.abort()
          connected = undefined
          access = undefined
        } else if (!connected) {
          if (view.session.storage === "memory" && !agent)
            recovery = (
              await connection.prepare(
                { sessionID, ...(recovery ? { recovery } : {}) },
                { signal: current, temporary: true }
              )
            ).recovery
          current.throwIfAborted()
          connected = new AbortController()
          access = {
            sessionID,
            libraryID: view.libraryID,
            recovery,
            connection,
            signal: AbortSignal.any([current, connected.signal]),
            agent,
            sideChatParentId,
          }
        }
        if (view.event?.type === "session.message.part.delta") {
          pending = view
          timer ??= setTimeout(() => {
            const latest = pending
            clear()
            if (latest && !current.aborted) update(latest, access)
          }, 40)
        } else {
          clear()
          update(view, access)
        }
      }
    } catch (error) {
      if (!current.aborted) onError(error)
    } finally {
      connected?.abort()
      clear()
      current.removeEventListener("abort", clear)
    }
  })()
}
