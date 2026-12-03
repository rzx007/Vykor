import { useContext, useEffect, useState } from "react"
import type { DesktopSessionPart } from "@shared/session-types"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { TranscriptAccess } from "../../transcript/transcript-access"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"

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
    part.toolName === "Read" && part.bodyView?.output === "preview" ? part.output : undefined,
    part.metadata.executionState,
    part.metadata.failureKind,
  ])
}

function withBodies(current: DesktopSessionPart, full?: DesktopSessionPart): DesktopSessionPart {
  const view = current.bodyView
  if (!full || (view?.input !== "preview" && view?.output !== "preview")) return current
  // The expanded detail may predate a complete field in the current transcript.
  const input = view.input === "preview" || current.input === undefined ? full.input : current.input
  const output = view.output === "preview" || current.output === undefined ? full.output : current.output
  return {
    ...current,
    input,
    output,
    bodyView: {
      input: input === undefined ? "unavailable" : "full",
      output: output === undefined ? "unavailable" : "full",
    },
  }
}

/** Detail belongs only to the currently expanded source, never the session summary store. */
export function useToolDetails(
  call: DesktopSessionPart,
  result?: DesktopSessionPart,
  enabled = false
) {
  const primary = useDesktopSessionStore(state => state.activeSessionId === call.sessionId ? state.sessionReadAccess : undefined)
  const transcript = useContext(TranscriptAccess)
  const access = transcript === undefined ? primary : transcript
  const key = `${detailIdentity(call)}:${detailIdentity(result)}`
  const needsDetail = [call, result].some(
    (part) => part?.bodyView?.input === "preview" || part?.bodyView?.output === "preview"
  )
  const [loaded, setLoaded] = useState<{
    key: string
    access: SessionReadAccess
    call?: DesktopSessionPart
    result?: DesktopSessionPart
    error?: string
  }>()
  useEffect(() => {
    if (!enabled || !needsDetail || !access || access.signal.aborted) {
      setLoaded(undefined)
      return
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, access.signal])
    const read = async (part: DesktopSessionPart): Promise<DesktopSessionPart> => {
      if (part.bodyView?.input !== "preview" && part.bodyView?.output !== "preview") return part
      if (part.sessionId !== access.sessionID) throw new Error("内容不属于当前会话")
      const detail = await access.connection.readPart({
        sessionID: part.sessionId, messageID: part.messageId, partID: part.id, agent: access.agent,
      }, signal)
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
        if (!signal.aborted) setLoaded({ key, access, call: fullCall, result: fullResult })
      },
      () => {
        if (!signal.aborted) setLoaded({ key, access, error: "完整详情不可用；当前仅显示预览。" })
      }
    )
    return () => controller.abort()
    // Only identity, settlement and bounded availability fields invalidate this read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, needsDetail, access])
  const detail = enabled && !access?.signal.aborted && loaded?.key === key && loaded.access === access ? loaded : undefined
  return {
    call: withBodies(call, detail?.call),
    result: result ? withBodies(result, detail?.result) : undefined,
    preview: needsDetail && !detail?.call,
    error: detail?.error,
  }
}
