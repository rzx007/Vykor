import { useEffect, useState } from "react"
import type { ApprovedDesktopCatalog } from "@vykor/protocol"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

type CatalogState = {
  connection: SidebarConnection
  refresh: number
  catalogEpoch: number
  catalog?: ApprovedDesktopCatalog
  failed?: boolean
}

/** Reads only after the renderer's own scoped revision stream has caught up. */
export function useScopedDesktopCatalog(connection: SidebarConnection | undefined, refresh: number, catalogEpoch: number) {
  const [state, setState] = useState<CatalogState>()
  useEffect(() => {
    if (!connection?.readAccessId) return
    const lifetime = new AbortController()
    const owner = AbortSignal.any([lifetime.signal, connection.signal])
    let retry: number | undefined

    const start = async () => {
      if (owner.aborted) return
      const stream = new AbortController()
      const signal = AbortSignal.any([owner, stream.signal])
      const baseline = window.setTimeout(() => stream.abort(), 10_000)
      let read: AbortController | undefined
      let revision = -1
      try {
        for await (const update of connection.desktopExtensions.subscribe({ signal })) {
          if (signal.aborted) break
          if (update.revision <= revision) continue
          revision = update.revision
          window.clearTimeout(baseline)
          read?.abort()
          const current = read = new AbortController()
          const readSignal = AbortSignal.any([signal, current.signal, AbortSignal.timeout(10_000)])
          setState({ connection, refresh, catalogEpoch })
          void connection.desktopExtensions.catalog({ signal: readSignal }).then((catalog) => {
            if (readSignal.aborted || current !== read) return
            if (catalog.revision < revision) stream.abort()
            else setState({ connection, refresh, catalogEpoch, catalog })
          }).catch(() => {
            if (!signal.aborted && !current.signal.aborted) stream.abort()
          })
        }
      } catch {
        // Recovery must read from a new stream baseline, even when the connection token is unchanged.
      } finally {
        stream.abort()
        window.clearTimeout(baseline)
        if (!owner.aborted) {
          setState({ connection, refresh, catalogEpoch, failed: true })
          retry = window.setTimeout(() => void start(), 2500)
        }
      }
    }
    void start()
    return () => {
      lifetime.abort()
      window.clearTimeout(retry)
    }
  }, [connection, refresh, catalogEpoch])
  return state?.connection === connection && state?.refresh === refresh && state.catalogEpoch === catalogEpoch
    ? state : undefined
}
