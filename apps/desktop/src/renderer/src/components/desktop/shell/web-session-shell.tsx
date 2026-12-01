import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { markStartupOverlayReady } from "@renderer/startup-overlay"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { samePath } from "@renderer/stores/desktop-session/helpers"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import type { DesktopSessionRecord } from "@shared/session-types"
import { DesktopSearchDialog } from "../search/desktop-search-dialog"
import { SessionFiles } from "../tools/files/session-files"
import {
  ArchivedSessionList, ProjectGroup, SessionList, SessionRow,
} from "../layout/main-layout/sidebar/sidebar-session-groups"

export default function WebSessionShell(): React.JSX.Element {
  const projects = useDesktopSessionStore(state => state.projects)
  const sessions = useDesktopSessionStore(state => state.sessions)
  const archived = useDesktopSessionStore(state => state.archivedSessions)
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:4310")
  const [token, setToken] = useState("")
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<DesktopSessionRecord>()
  const [filesOpen, setFilesOpen] = useState(false)
  const attempt = useRef(0)
  useSyncExternalStore(sidebarQuery.subscribe, sidebarQuery.revision)
  useEffect(() => {
    markStartupOverlayReady()
    return sidebarQuery.subscribe(() => {
      if (sidebarQuery.connection) return
      useDesktopSessionStore.setState({ projects: [], sessions: [], archivedSessions: [] })
      setSelected(undefined)
      setStatus(sidebarQuery.reason)
      setBusy(false)
    })
  }, [])

  async function connect(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const current = ++attempt.current
    setBusy(true)
    setStatus("正在连接 daemon…")
    try {
      const connection = sidebarQuery.connect({ baseUrl, token })
      try {
        const lists = await connection.list()
        if (connection.signal.aborted) return
        useDesktopSessionStore.setState(lists)
        setStatus("已连接")
      } catch (error) {
        if (connection.signal.aborted) return
        sidebarQuery.disconnect(error instanceof Error ? error.message : "无法连接 daemon。")
      }
    } catch (error) {
      if (attempt.current === current)
        setStatus(error instanceof Error ? error.message : "无法连接 daemon。")
    } finally {
      if (attempt.current === current) setBusy(false)
    }
  }

  const actions = { onOpen: setSelected }
  const belongs = (session: DesktopSessionRecord, project: (typeof projects)[number]) =>
    session.projectId ? session.projectId === project.id : samePath(session.cwd, project.path)
  const other = sessions.filter(session => !projects.some(project => belongs(session, project)))
  const activeSessionId = selected?.id ?? null
  const connected = sidebarQuery.connection !== undefined

  return (
    <main className="grid h-full bg-background text-foreground sm:grid-cols-[18rem_1fr]">
      <aside className="overflow-auto border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground" aria-label="会话侧栏">
        {connected ? <>
          <Button variant="ghost" size="sm" onClick={() => setSearch(true)}>搜索聊天</Button>
          <details open className="mt-3">
            <summary className="cursor-pointer px-2 py-1 text-sm">活动会话</summary>
            {projects.map(project => <ProjectGroup key={project.id} project={project}
              sessions={sessions.filter(session => belongs(session, project))}
              activeSessionId={activeSessionId} expanded={expanded[project.id] ?? true} running={false}
              onToggle={() => setExpanded(previous => ({ ...previous, [project.id]: !(previous[project.id] ?? true) }))}
              actions={actions} />)}
            <SessionList>
              {other.map(session => <SessionRow key={session.id} session={session}
                active={session.id === activeSessionId} nested={false} actions={actions} />)}
            </SessionList>
          </details>
          <ArchivedSessionList sessions={archived} activeSessionId={activeSessionId} actions={actions} />
        </> : <p className="px-2 py-1 text-sm text-sidebar-muted">授权后显示会话</p>}
      </aside>
      <div className="p-6">
        <form className="grid max-w-md gap-3" onSubmit={connect}>
          <h1 className="text-lg font-semibold">连接 daemon</h1>
          <label className="grid gap-1 text-sm">daemon 地址
            <Input required type="url" value={baseUrl} onChange={event => {
              attempt.current++
              sidebarQuery.disconnect("地址已修改，请重新连接。")
              setBaseUrl(event.target.value)
            }} />
          </label>
          <label className="grid gap-1 text-sm">普通会话凭据
            <Input required type="password" autoComplete="off" value={token} onChange={event => {
              attempt.current++
              sidebarQuery.disconnect("凭据已修改，请重新连接。")
              setToken(event.target.value)
            }} />
          </label>
          <Button className="justify-self-start" type="submit" disabled={busy}>{connected ? "刷新列表" : "连接"}</Button>
          <p role="status" className="text-sm text-muted-foreground">{status}</p>
        </form>
        {selected ? <section className="mt-8">
          <h2 className="text-lg font-medium">{selected.title || "未命名会话"}</h2>
          <p className="mt-1 text-sm text-muted-foreground break-all">{selected.cwd}</p>
          <Button variant="outline" size="sm" className="mt-3" aria-expanded={filesOpen}
            onClick={() => setFilesOpen(open => !open)}>会话文件</Button>
          {filesOpen && <div className="mt-2 h-80 overflow-hidden rounded-md border">
            <SessionFiles sessionID={selected.id} />
          </div>}
        </section> : null}
      </div>
      <DesktopSearchDialog readOnly open={search && connected} onOpenChange={setSearch}
        onOpenConversation={setSelected} />
    </main>
  )
}
