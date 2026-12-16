import { useEffect, useState } from "react"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import type { DesktopComposerCatalog, DesktopSessionPart } from "@shared/session-types"
import { parseDesktopContextUsageSnapshot } from "@shared/parse-context-usage-snapshot"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"

export function useComposerCatalog(
  cwd: string | null,
  enabled = true,
  sessionId?: string,
  auxiliary?: SessionReadAccess,
  parts?: readonly DesktopSessionPart[]
) {
  const connection = useSidebarConnection()
  const project = useDesktopSessionStore(state => state.workspaceMode === "project" ? state.selectedProject : null)
  const primary = useDesktopSessionStore(state => state.sessionReadAccess)
  const access = auxiliary ?? (primary?.sessionID === sessionId ? primary : undefined)
  const projectId = sessionId ? undefined : project?.id
  const lastSkillInstall = parts?.findLast((part) =>
    part.sessionId === sessionId && part.type === "tool" && part.toolName === "InstallSkill" &&
    part.status === "completed" && !part.isError
  )?.id
  const [snapshot, setSnapshot] = useState<
    (DesktopComposerCatalog & {
      cwd: string; sessionId?: string; projectId?: string; connection: typeof connection; access?: SessionReadAccess; error?: string
    }) | null
  >(null)

  useEffect(() => {
    if (!cwd || !enabled || !connection || project?.localOnly || (sessionId && !access)) return
    const current = new AbortController()
    const signal = AbortSignal.any([current.signal, connection.signal, ...(access ? [access.signal] : [])])
    // Give React's development-mode effect cleanup a chance to discard the first load.
    queueMicrotask(() => {
      if (signal.aborted) return
      const state = useDesktopSessionStore.getState()
      if (sessionId && !auxiliary && state.activeSessionId !== sessionId) return
      const request = connection.composerCatalog(sessionId ? { sessionID: sessionId } : { projectId }, { signal })
      if (sessionId && !auxiliary) {
        void state.refreshContextUsage({
          fromCatalog: request.then(
            ({ contextUsage }) => signal.aborted ? null : parseDesktopContextUsageSnapshot(contextUsage),
            () => signal.aborted ? null : undefined
          ),
        })
      }
      void request.then(
        (catalog) => {
          if (!signal.aborted) setSnapshot({ cwd, sessionId, projectId, connection, access, ...catalog,
            contextUsage: parseDesktopContextUsageSnapshot(catalog.contextUsage) })
        },
        () => {
          if (!signal.aborted) {
            setSnapshot({ cwd, sessionId, projectId, connection, access, commands: [], plugins: [],
              error: "命令或插件列表暂时无法加载，请稍后重试。" })
          }
        }
      )
    })
    return () => current.abort()
  }, [cwd, enabled, sessionId, connection, projectId, project?.localOnly, access, auxiliary, lastSkillInstall])

  return enabled && snapshot?.cwd === cwd && snapshot.connection === connection && snapshot.sessionId === sessionId &&
    snapshot.projectId === projectId && snapshot.access === access &&
    (!sessionId || access && !access.signal.aborted) ? snapshot : null
}
