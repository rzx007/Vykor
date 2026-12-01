import type { SessionSubscriptionView } from "@rzx/client"
import { isOrdinarySessionReadTarget } from "@vykor/protocol"
import type { DesktopSessionRecord } from "@shared/session-types"
import type { SidebarConnection } from "./sidebar-query"

export function usesDirectSessionRead(session?: DesktopSessionRecord): boolean {
  return typeof window !== "undefined" && typeof window.desktop?.sessions?.readAccess === "function" &&
    (!session || isOrdinarySessionReadTarget(session))
}

/** Deliver state changes promptly and batch consecutive text chunks, including in background tabs. */
export function observeSession(
  connection: SidebarConnection,
  sessionID: string,
  update: (view: SessionSubscriptionView) => void,
  onError: (error: unknown) => void,
  signal: AbortSignal,
): Promise<void> {
  const current = AbortSignal.any([connection.signal, signal])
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
        if (view.event?.type === "session.message.part.delta") {
          pending = view
          timer ??= setTimeout(() => {
            const latest = pending
            clear()
            if (latest && !current.aborted) update(latest)
          }, 40)
        } else {
          clear()
          update(view)
        }
      }
    } catch (error) {
      if (!current.aborted) onError(error)
    } finally {
      clear()
      current.removeEventListener("abort", clear)
    }
  })()
}
