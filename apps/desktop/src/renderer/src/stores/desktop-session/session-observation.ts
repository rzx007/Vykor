import type { SessionSubscriptionView } from "@rzx/client"
import { isOrdinarySessionReadTarget } from "@vykor/protocol"
import type { DesktopSessionRecord } from "@shared/session-types"
import type { SidebarConnection } from "./sidebar-query"

export function usesDirectSessionRead(session?: DesktopSessionRecord): boolean {
  return typeof window !== "undefined" && typeof window.desktop?.sessions?.readAccess === "function" &&
    (!session || isOrdinarySessionReadTarget(session))
}

export interface SessionReadAccess {
  sessionID: string
  connection: SidebarConnection
  signal: AbortSignal
}

export class StaleSessionSnapshotError extends Error {
  constructor() { super("后台快照与当前会话不同步。") }
}

// 重开会话会换一个 SDK 迭代器。当前连接只保留最近观察的会话及已核实的位置。
const lastObserved = new WeakMap<SidebarConnection, { sessionID: string; libraryID: string; cursor: number }>()

/** Deliver state changes promptly and batch consecutive text chunks, including in background tabs. */
export function observeSession(
  connection: SidebarConnection,
  sessionID: string,
  update: (view: SessionSubscriptionView, access?: SessionReadAccess) => void,
  onError: (error: unknown) => void,
  signal: AbortSignal,
): Promise<void> {
  const current = AbortSignal.any([connection.signal, signal])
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
      for await (const view of connection.observe(sessionID, current)) {
        if (current.aborted) return
        const previous = lastObserved.get(connection)
        if (previous?.sessionID === sessionID && previous.libraryID === view.libraryID && view.cursor < previous.cursor) {
          throw new StaleSessionSnapshotError()
        }
        lastObserved.set(connection, { sessionID, libraryID: view.libraryID, cursor: view.cursor })
        if (view.status === "reconnecting") {
          connected?.abort()
          connected = undefined
          access = undefined
        } else if (!connected) {
          connected = new AbortController()
          access = { sessionID, connection, signal: AbortSignal.any([current, connected.signal]) }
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
