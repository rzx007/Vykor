import { useEffect, useRef, useState, type FormEvent } from "react"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { markStartupOverlayReady } from "@renderer/startup-overlay"
import {
  attachScopedSessionActivity,
  useDesktopSessionStore,
} from "@renderer/stores/desktop-session"
import { acceptSidebarRow } from "@renderer/stores/desktop-session/activity-state"
import { samePath, upsertSession } from "@renderer/stores/desktop-session/helpers"
import {
  sidebarQuery,
  useSidebarConnection,
  type SidebarConnection,
} from "@renderer/stores/desktop-session/sidebar-query"
import type { DesktopSessionRecord, DesktopSessionTask } from "@shared/session-types"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { DesktopSearchDialog } from "../search/desktop-search-dialog"
import { WebSessionCreation } from "./web-session-creation"
import { WebConversation } from "./web-conversation"
import { useWebTemporaryChats } from "./web-temporary-chats"
import {
  ArchivedSessionList,
  ProjectGroup,
  SessionList,
  SessionRow,
} from "../layout/main-layout/sidebar/sidebar-session-groups"

function applyWebSidebar(
  lists: Awaited<ReturnType<SidebarConnection["list"]>>,
  cursor: number
): void {
  useDesktopSessionStore.setState(({ activity }) => {
    const current = (row: DesktopSessionRecord) => acceptSidebarRow(activity, row.id, cursor)
    const sessions = lists.sessions.filter(current)
    const archivedSessions = lists.archivedSessions.filter(current)
    return {
      projects: lists.projects,
      sessions,
      archivedSessions,
      sidebarScope: {
        sessions: new Set([...sessions, ...archivedSessions].map((session) => session.id)),
        projects: new Set(lists.projects.map((project) => project.id)),
      },
    }
  })
}

export default function WebSessionShell(): React.JSX.Element {
  const projects = useDesktopSessionStore((state) => state.projects)
  const sessions = useDesktopSessionStore((state) => state.sessions)
  const archived = useDesktopSessionStore((state) => state.archivedSessions)
  const activity = useDesktopSessionStore((state) => state.activity.sessions)
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:4310")
  const [token, setToken] = useState("")
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<DesktopSessionRecord>()
  const [readRevision, setReadRevision] = useState(0)
  const [writeAccess, setWriteAccess] =
    useState<Awaited<ReturnType<SidebarConnection["writeAccess"]>>>()
  const [auxiliary, setAuxiliary] = useState<
    | { temporaryId: string; signal?: AbortSignal; revision?: number }
    | { task: DesktopSessionTask; parent: DesktopSessionRecord; signal: AbortSignal }
  >()
  const attempt = useRef(0)
  const navigationRevision = useRef(0)
  const connection = useSidebarConnection()
  const temporary = useWebTemporaryChats(connection, writeAccess, (entry, revision, signal) => {
    if (navigationRevision.current !== revision) return
    if (!entry.request.parentSessionID && entry.session) openSession(entry.session)
    else setAuxiliary({ temporaryId: entry.request.sessionID, signal, revision })
  })
  useEffect(() => {
    markStartupOverlayReady()
    const detach = sidebarQuery.subscribe(() => {
      if (sidebarQuery.connection) return
      useDesktopSessionStore.setState({
        projects: [],
        sessions: [],
        archivedSessions: [],
        sidebarScope: undefined,
      })
      setSelected(undefined)
      setAuxiliary(undefined)
      setWriteAccess(undefined)
      setStatus(sidebarQuery.reason)
      setBusy(false)
    })
    const detachActivity = attachScopedSessionActivity({
      refreshDirectory(connection) {
        const cursor = useDesktopSessionStore.getState().activity.cursor
        void connection
          .list()
          .then((lists) => {
            if (!connection.signal.aborted) applyWebSidebar(lists, cursor)
          })
          .catch(() => undefined)
      },
      sessionUnavailable(ids) {
        setSelected((value) => (value && ids.has(value.id) ? undefined : value))
        setAuxiliary((value) =>
          value &&
          ("task" in value
            ? ids.has(value.parent.id) || ids.has(value.task.childSessionId ?? "")
            : ids.has(value.temporaryId))
            ? undefined
            : value
        )
      },
    })
    return () => {
      detachActivity()
      detach()
    }
  }, [])

  async function connect(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const current = ++attempt.current
    setBusy(true)
    setStatus("正在连接 daemon…")
    try {
      const connection = sidebarQuery.connect({ baseUrl, token })
      try {
        const cursor = useDesktopSessionStore.getState().activity.cursor
        const [lists, writable] = await Promise.all([
          connection.list(),
          connection.writeAccess().catch(() => undefined),
        ])
        if (connection.signal.aborted) return
        applyWebSidebar(lists, cursor)
        setWriteAccess(writable)
        setReadRevision((revision) => revision + 1)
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

  function openSession(session: DesktopSessionRecord): void {
    navigationRevision.current++
    setAuxiliary(undefined)
    if (selected?.id === session.id) setReadRevision((revision) => revision + 1)
    setSelected(session)
    useDesktopSessionStore.getState().markActivitySessionRead(session.id)
  }
  const actions = { onOpen: openSession }
  const sessionCreated = (session: DesktopSessionRecord): void => {
    useDesktopSessionStore.setState((state) => ({
      sessions: upsertSession(state.sessions, session),
    }))
    openSession(session)
  }
  const sessionsDeleted = (ids: string[]): void => {
    const removed = new Set(ids)
    useDesktopSessionStore.setState((state) => ({
      sessions: state.sessions.filter((session) => !removed.has(session.id)),
      archivedSessions: state.archivedSessions.filter((session) => !removed.has(session.id)),
    }))
    setSelected((current) => (current && removed.has(current.id) ? undefined : current))
    setAuxiliary((current) =>
      current &&
      ("task" in current
        ? removed.has(current.parent.id) || removed.has(current.task.childSessionId ?? "")
        : removed.has(current.temporaryId))
        ? undefined
        : current
    )
  }
  const belongs = (session: DesktopSessionRecord, project: (typeof projects)[number]) =>
    session.projectId ? session.projectId === project.id : samePath(session.cwd, project.path)
  const other = sessions.filter((session) => !projects.some((project) => belongs(session, project)))
  const activeSessionId = selected?.id ?? null
  const connected = connection !== undefined
  const openedTemporary =
    auxiliary && "temporaryId" in auxiliary
      ? temporary.entries.find((entry) => entry.request.sessionID === auxiliary.temporaryId)
      : undefined
  function sideChat(
    session: DesktopSessionRecord,
    access: SessionReadAccess,
    quote?: string
  ): void {
    const revision = ++navigationRevision.current
    temporary.start(revision, { session, signal: access.signal, quote })
  }
  const selectedTemporary = selected
    ? temporary.entries.find((entry) => entry.request.sessionID === selected.id)
    : undefined
  const primaryConversation =
    selected && connection && !selectedTemporary?.closing ? (
      <WebConversation
        key={JSON.stringify([sidebarQuery.revision(), selected.id, readRevision])}
        connection={connection}
        session={selected}
        writeAccess={writeAccess}
        onOpenSideChat={sideChat}
        onCreated={sessionCreated}
        onDeleted={sessionsDeleted}
        memory={selectedTemporary?.draft}
        recovery={selectedTemporary?.request.recovery}
        onOpenAgent={(task, parent, access) => {
          navigationRevision.current++
          setAuxiliary({ task, parent, signal: access.signal })
        }}
      />
    ) : null

  return (
    <main className="grid h-full min-h-0 bg-background text-foreground sm:grid-cols-[18rem_minmax(0,1fr)]">
      <aside
        className="overflow-auto border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground"
        aria-label="会话侧栏"
      >
        {connected ? (
          <>
            <Button variant="ghost" size="sm" onClick={() => setSearch(true)}>
              搜索聊天
            </Button>
            {writeAccess?.libraryID &&
              connection &&
              writeAccess.operations.some(
                (operation) => operation === "create" || operation === "create.reconcile"
              ) && (
                <WebSessionCreation
                  key={writeAccess.libraryID}
                  connection={connection}
                  projects={projects}
                  access={{ ...writeAccess, libraryID: writeAccess.libraryID }}
                  getNavigationRevision={() => navigationRevision.current}
                  onCreated={(session, ownerRevision) => {
                    useDesktopSessionStore.setState((state) => ({
                      sessions: upsertSession(state.sessions, session),
                    }))
                    if (navigationRevision.current === ownerRevision) openSession(session)
                  }}
                />
              )}
            {temporary.creation(projects, navigationRevision.current)}
            {temporary.entries.length > 0 && (
              <div className="mt-3 grid gap-2" aria-label="本页临时聊天">
                {temporary.entries.filter(entry => entry.session || !entry.busy).map((entry) => (
                  <div
                    key={entry.request.sessionID}
                    data-temporary-id={entry.request.sessionID}
                    className="grid gap-1 text-sm"
                  >
                    {entry.session && !entry.closing && !entry.request.parentSessionID && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          openSession(entry.session!)
                        }}
                      >
                        {entry.request.parentSessionID ? "侧边聊天" : "临时聊天"} ·{" "}
                        {entry.session.title || "未命名"}
                      </Button>
                    )}
                    {!entry.session && !entry.closing && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={entry.busy}
                        onClick={() => void temporary.retry(entry, navigationRevision.current)}
                      >
                        重试打开
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={entry.busy}
                      onClick={() => {
                        void temporary.close(entry).then((closed) => {
                          if (closed)
                            setSelected((current) =>
                              current?.id === entry.request.sessionID ? undefined : current
                            )
                          if (closed)
                            setAuxiliary((current) =>
                              current &&
                              "temporaryId" in current &&
                              current.temporaryId === entry.request.sessionID
                                ? undefined
                                : current
                            )
                        })
                      }}
                    >
                      {entry.closing && !entry.busy ? "重试关闭" : "关闭临时聊天"}
                    </Button>
                    {entry.error && <p role="alert">{entry.error}</p>}
                  </div>
                ))}
              </div>
            )}
            <details open className="mt-3">
              <summary className="cursor-pointer px-2 py-1 text-sm">活动会话</summary>
              {projects.map((project) => (
                <ProjectGroup
                  key={project.id}
                  project={project}
                  sessions={sessions.filter((session) => belongs(session, project))}
                  activeSessionId={activeSessionId}
                  expanded={expanded[project.id] ?? true}
                  running={sessions.some(
                    (session) =>
                      belongs(session, project) &&
                      activity[session.id]?.executionState === "running"
                  )}
                  onToggle={() =>
                    setExpanded((previous) => ({
                      ...previous,
                      [project.id]: !(previous[project.id] ?? true),
                    }))
                  }
                  actions={actions}
                />
              ))}
              <SessionList>
                {other.map((session) => (
                  <SessionRow
                    key={session.id}
                    session={session}
                    active={session.id === activeSessionId}
                    nested={false}
                    actions={actions}
                  />
                ))}
              </SessionList>
            </details>
            <ArchivedSessionList
              sessions={archived}
              activeSessionId={activeSessionId}
              actions={actions}
            />
          </>
        ) : (
          <p className="px-2 py-1 text-sm text-sidebar-muted">授权后显示会话</p>
        )}
      </aside>
      <div className="flex min-h-0 min-w-0 flex-col overflow-auto p-6">
        <form className="grid max-w-md gap-3" onSubmit={connect}>
          <h1 className="text-lg font-semibold">连接 daemon</h1>
          <label className="grid gap-1 text-sm">
            daemon 地址
            <Input
              required
              type="url"
              value={baseUrl}
              onChange={(event) => {
                attempt.current++
                sidebarQuery.disconnect("地址已修改，请重新连接。")
                setBaseUrl(event.target.value)
              }}
            />
          </label>
          <label className="grid gap-1 text-sm">
            普通会话凭据
            <Input
              required
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => {
                attempt.current++
                sidebarQuery.disconnect("凭据已修改，请重新连接。")
                setToken(event.target.value)
              }}
            />
          </label>
          <Button className="justify-self-start" type="submit" disabled={busy}>
            {connected ? "刷新列表" : "连接"}
          </Button>
          <p role="status" className="text-sm text-muted-foreground">
            {status}
          </p>
        </form>
        {selectedTemporary
          ? primaryConversation && <aside aria-label="临时聊天">{primaryConversation}</aside>
          : primaryConversation}
        {openedTemporary?.session && connection && !openedTemporary.closing && (
          <aside aria-label={openedTemporary.request.parentSessionID ? "侧边聊天" : "临时聊天"}>
            <WebConversation
              key={JSON.stringify([
                sidebarQuery.revision(),
                openedTemporary.request.sessionID,
                auxiliary && "temporaryId" in auxiliary ? auxiliary.revision : 0,
              ])}
              connection={connection}
              session={openedTemporary.session}
              writeAccess={writeAccess}
              sideChatParentId={openedTemporary.request.parentSessionID}
              memory={openedTemporary.draft}
              rootSignal={auxiliary && "temporaryId" in auxiliary ? auxiliary.signal : undefined}
              recovery={openedTemporary.request.recovery}
              onCreated={sessionCreated}
              onDeleted={sessionsDeleted}
            />
          </aside>
        )}
        {auxiliary && "task" in auxiliary && auxiliary.task.childSessionId && connection && (
          <aside aria-label="Agent 详情">
            <Button size="sm" variant="ghost" onClick={() => setAuxiliary(undefined)}>
              关闭 Agent 详情
            </Button>
            <WebConversation
              key={JSON.stringify([
                sidebarQuery.revision(),
                auxiliary.task.childSessionId,
                auxiliary.task.id,
              ])}
              connection={connection}
              session={{
                ...auxiliary.parent,
                id: auxiliary.task.childSessionId,
                title: auxiliary.task.description,
                parentId: auxiliary.parent.id,
                metadata: { childId: auxiliary.task.id },
              }}
              rootSignal={auxiliary.signal}
              agent={{ parentSessionID: auxiliary.parent.id, taskID: auxiliary.task.id }}
            />
          </aside>
        )}
      </div>
      <DesktopSearchDialog
        readOnly
        open={search && connected}
        onOpenChange={setSearch}
        onOpenConversation={openSession}
      />
    </main>
  )
}
