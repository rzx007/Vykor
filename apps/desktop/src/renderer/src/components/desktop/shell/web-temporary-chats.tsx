import { useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import type { DesktopProject, DesktopSessionRecord } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { closeOwnedTemporary, createOwnedTemporary, type TemporarySessionRequest } from "@renderer/stores/desktop-session/ordinary-temporary"
import type { WebComposerMemory } from "./web-prompt-composer"

export interface WebTemporaryChat {
  request: TemporarySessionRequest
  session?: DesktopSessionRecord
  draft: WebComposerMemory
  error?: string
  busy: boolean
  closing?: boolean
}

/** This page owns only the IDs it allocated. A shared token is not a page boundary. */
export function useWebTemporaryChats(
  connection: SidebarConnection | undefined,
  access: Awaited<ReturnType<SidebarConnection["writeAccess"]>> | undefined,
  onOpen: (entry: WebTemporaryChat, navigation: number, signal?: AbortSignal) => void,
) {
  const [entries, setEntries] = useState<WebTemporaryChat[]>([])
  const current = useRef(entries)
  current.current = entries
  const [error, setError] = useState("")
  const [projectId, setProjectId] = useState("")
  const inFlight = useRef(new Set<string>())
  function update(id: string, change: Partial<WebTemporaryChat>): void {
    current.current = current.current.map(entry => entry.request.sessionID === id ? { ...entry, ...change } : entry)
    setEntries(current.current)
  }
  async function create(entry: WebTemporaryChat, retry: boolean, navigation: number, signal?: AbortSignal): Promise<void> {
    const id = entry.request.sessionID
    if (!connection || inFlight.current.has(id)) return
    inFlight.current.add(id)
    update(id, { busy: true, error: undefined })
    try {
      const result = await createOwnedTemporary(connection, entry.request, retry, signal)
      signal?.throwIfAborted()
      connection.signal.throwIfAborted()
      const session = desktopSessionRecord(result.session)
      if (session.id !== id || session.storage !== "memory" || session.parentId !== entry.request.parentSessionID)
        throw new Error("临时聊天的来源不匹配，未打开。")
      update(id, { session, busy: false })
      onOpen({ ...entry, session, busy: false }, navigation, signal)
    } catch (reason) {
      update(id, { busy: false, error: "创建结果待核对。" + (reason instanceof Error ? reason.message : String(reason)) })
    } finally { inFlight.current.delete(id) }
  }
  function start(navigation: number, parent?: { session: DesktopSessionRecord; signal: AbortSignal; quote?: string }, project?: string): void {
    if (!connection || !access?.libraryID || !access.clientID) {
      setError("临时聊天需要新版 daemon 提供客户端身份。")
      return
    }
    const existing = current.current.find(entry => (!entry.session || parent) && !entry.closing &&
      entry.request.libraryID === access.libraryID && entry.request.clientID === access.clientID &&
      entry.request.parentSessionID === parent?.session.id && entry.request.projectId === project)
    if (existing) {
      if (parent?.quote?.trim()) existing.draft.text += `${existing.draft.text ? "\n\n" : ""}引用主聊天：\n${parent.quote}`
      if (existing.session) onOpen(existing, navigation, parent?.signal)
      else void create(existing, true, navigation, parent?.signal)
      return
    }
    const entry: WebTemporaryChat = {
      request: { libraryID: access.libraryID, clientID: access.clientID, sessionID: `temporary-${crypto.randomUUID()}`,
        ...(parent ? { parentSessionID: parent.session.id } : { projectId: project }) },
      draft: { text: parent?.quote?.trim() ? `引用主聊天：\n${parent.quote}` : "", attachments: [], pending: [] }, busy: false,
    }
    current.current = [...current.current, entry]
    setEntries(current.current)
    setError("")
    void create(entry, false, navigation, parent?.signal)
  }
  async function close(entry: WebTemporaryChat): Promise<boolean> {
    const id = entry.request.sessionID
    if (!connection || inFlight.current.has(id)) return false
    inFlight.current.add(id)
    update(id, { busy: true, closing: true, error: undefined })
    try {
      await closeOwnedTemporary(connection, entry.request)
      const removed = new Set([id])
      for (let count = 0; count < current.current.length; count++) for (const item of current.current) {
        if (item.request.clientID === entry.request.clientID && item.request.libraryID === entry.request.libraryID &&
            item.request.parentSessionID && removed.has(item.request.parentSessionID)) removed.add(item.request.sessionID)
      }
      current.current = current.current.filter(item => !removed.has(item.request.sessionID))
      setEntries(current.current)
      return true
    } catch (reason) {
      update(id, { busy: false, closing: true, error: "关闭结果待核对。" + (reason instanceof Error ? reason.message : String(reason)) })
      return false
    } finally { inFlight.current.delete(id) }
  }
  return { entries, start, close, retry: (entry: WebTemporaryChat, navigation: number) => create(entry, true, navigation),
    creation(projects: DesktopProject[], navigation: number) {
      const selected = projects.some(project => project.id === projectId) ? projectId : projects[0]?.id
      return <div className="mt-3 grid gap-2" aria-label="临时聊天创建">
        <label className="grid gap-1 text-sm">临时聊天项目
          <select aria-label="临时聊天项目" className="rounded border bg-background p-1" value={selected ?? ""}
            onChange={event => setProjectId(event.target.value)}>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <Button type="button" size="sm" variant="outline" disabled={!selected || !access?.operations.includes("create")}
          onClick={() => start(navigation, undefined, selected)}>临时聊天</Button>
        {!access?.clientID && <p role="status" className="text-sm">临时聊天需要新版 daemon 提供客户端身份。</p>}
        {error && <p role="alert" className="text-sm">{error}</p>}
      </div>
    },
  }
}
