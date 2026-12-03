import { useContext, useEffect, useState } from "react"
import type { DesktopSessionTask } from "@shared/session-types"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import type { AgentSessionStatus } from "@vykor/protocol"
import { TranscriptAccess } from "../../conversation-page/transcript/transcript-access"
import { agentTaskPresentation } from "./agent-task-model"

/** Read the same live snapshot used by JobRead while this task is visible. */
export function useAgentTaskPresentation(task?: DesktopSessionTask) {
  const sessionId = task?.sessionId
  const jobId = task?.id
  const runId = task?.runId
  const childId = task?.childSessionId
  const primary = useDesktopSessionStore(state => state.activeSessionId === sessionId ? state.sessionReadAccess : undefined)
  const transcript = useContext(TranscriptAccess)
  const access = transcript === undefined ? primary : transcript?.sessionID === sessionId ? transcript : undefined
  const running = task?.type === "agent" && task.status === "running" && Boolean(task.childSessionId)
  const key = JSON.stringify([sessionId, jobId, runId])
  const [now, setNow] = useState(() => Date.now())
  const [sample, setSample] = useState<{ key: string; status?: AgentSessionStatus; at: number; access: typeof access }>()

  useEffect(() => {
    if (!running || !sessionId || !jobId || !childId || !access) return
    const current = new AbortController()
    const signal = AbortSignal.any([current.signal, access.signal])
    let pending = false
    const poll = async () => {
      setNow(Date.now())
      if (pending) return
      pending = true
      const startedAt = Date.now()
      try {
        const status = await access.connection.agentStatus({
          sessionID: childId, agent: { parentSessionID: sessionId, taskID: jobId }, runID: runId,
        }, { signal })
        if (!signal.aborted && status.sessionID === childId) {
          setNow(Date.now())
          setSample({ key, status, at: startedAt, access })
        }
      } catch {
        if (!signal.aborted) setSample({ key, at: Date.now(), access })
      } finally {
        pending = false
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 15_000)
    return () => { current.abort(); window.clearInterval(timer) }
  }, [running, sessionId, jobId, childId, runId, key, access])

  const status = running && access && !access.signal.aborted && sample?.access === access &&
    sample.key === key && now - sample.at < 45_000 ? sample.status : undefined
  const activity = runId && status?.model ? { runId, model: status.model } : undefined
  return task ? { ...agentTaskPresentation(task, now, activity), needsInput: status?.needsInput === true } : undefined
}
