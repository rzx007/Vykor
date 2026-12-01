import { useEffect, useState } from "react"
import type { DesktopSessionPart } from "@shared/session-types"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery, useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { usesDirectSessionRead } from "@renderer/stores/desktop-session/session-observation"

function detailIdentity(part?: DesktopSessionPart): string {
  if (!part) return ""
  // Millisecond timestamps are not revisions. Include the observed settlement and body availability.
  return JSON.stringify([
    part.sessionId,
    part.messageId,
    part.id,
    part.updatedAt,
    part.status,
    part.isError,
    part.input !== undefined,
    part.output !== undefined,
    part.bodyView?.input,
    part.bodyView?.output,
    part.metadata.executionState,
    part.metadata.failureKind,
  ])
}

function withBodies(current: DesktopSessionPart, full?: DesktopSessionPart): DesktopSessionPart {
  if (!full) return current
  return {
    ...current,
    input: full.input,
    output: full.output,
    bodyView: {
      input: full.input === undefined ? "unavailable" : "full",
      output: full.output === undefined ? "unavailable" : "full",
    },
  }
}

/** Detail belongs only to the currently expanded source, never the session summary store. */
export function useToolDetails(
  call: DesktopSessionPart,
  result?: DesktopSessionPart,
  enabled = false
) {
  const primary = useDesktopSessionStore(state => state.activeSessionId === call.sessionId &&
    usesDirectSessionRead(state.sessionView?.session))
  const direct = typeof window === "undefined" || !window.desktop || primary
  const connection = useSidebarConnection()
  const key = `${direct ? sidebarQuery.revision() : "native"}:${detailIdentity(call)}:${detailIdentity(result)}`
  const needsDetail = [call, result].some(
    (part) => part?.bodyView?.input === "preview" || part?.bodyView?.output === "preview"
  )
  const [loaded, setLoaded] = useState<{
    key: string
    call?: DesktopSessionPart
    result?: DesktopSessionPart
    error?: string
  }>()
  useEffect(() => {
    if (!enabled || !needsDetail) {
      setLoaded(undefined)
      return
    }
    const controller = new AbortController()
    const read = async (part: DesktopSessionPart): Promise<DesktopSessionPart> => {
      if (part.bodyView?.input !== "preview" && part.bodyView?.output !== "preview") return part
      if (direct && !connection) throw new Error(sidebarQuery.reason)
      const detail = direct
        ? await connection!.readPart({ sessionID: part.sessionId, messageID: part.messageId, partID: part.id }, controller.signal)
        : await window.desktop.sessions.getMessagePart({ sessionId: part.sessionId, messageId: part.messageId, partId: part.id })
      if (
        detail.sessionId !== part.sessionId ||
        detail.messageId !== part.messageId ||
        detail.id !== part.id ||
        detail.updatedAt < part.updatedAt
      )
        throw new Error("内容已变化")
      return detail as DesktopSessionPart
    }
    void Promise.all([read(call), result ? read(result) : Promise.resolve(undefined)]).then(
      ([fullCall, fullResult]) => {
        if (!controller.signal.aborted) setLoaded({ key, call: fullCall, result: fullResult })
      },
      () => {
        if (!controller.signal.aborted) setLoaded({ key, error: "完整详情不可用；当前仅显示预览。" })
      }
    )
    return () => controller.abort()
    // Only identity, settlement and bounded availability fields invalidate this read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, needsDetail, direct, connection])
  const detail = enabled && loaded?.key === key ? loaded : undefined
  return {
    call: withBodies(call, detail?.call),
    result: result ? withBodies(result, detail?.result) : undefined,
    preview: needsDetail && !detail?.call,
    error: detail?.error,
  }
}
