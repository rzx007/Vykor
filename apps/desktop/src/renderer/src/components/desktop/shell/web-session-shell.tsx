import { useEffect, useRef, useState, type FormEvent } from "react"
import { isHostPermissionRun, isOrdinaryPermissionRequest, type SessionWriteOperation } from "@vykor/protocol"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { markStartupOverlayReady } from "@renderer/startup-overlay"
import { attachScopedSessionActivity, useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { acceptSidebarRow } from "@renderer/stores/desktop-session/activity-state"
import { samePath } from "@renderer/stores/desktop-session/helpers"
import { sidebarQuery, useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { observeSession, type SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { desktopSessionRecord, desktopSessionView } from "@shared/session-view"
import type { DesktopSessionRecord, DesktopSessionView } from "@shared/session-types"
import { DesktopSearchDialog } from "../search/desktop-search-dialog"
import { SessionFiles } from "../tools/files/session-files"
import { ConversationTranscript } from "../conversation-page/transcript/transcript"
import { ConversationScroller, ConversationScrollerProvider, ConversationScrollerViewport } from "../conversation-page/transcript/conversation-scroller"
import { copyConversationText } from "../conversation-page/shared/conversation-text-actions"
import { WebPromptComposer } from "./web-prompt-composer"
import { WebSessionCreation } from "./web-session-creation"
import { upsertSession } from "@renderer/stores/desktop-session/helpers"
import { followUpFeedback, PendingPromptQueue, queuedPrompts } from "../conversation-page/transcript/pending-prompt-queue"
import { PermissionStack } from "../conversation-page/message/blocks/permission-stack"
import { sessionFileOpenPath } from "../layout/main-layout/utility-panel/file-open-request"
import {
  ArchivedSessionList, ProjectGroup, SessionList, SessionRow,
} from "../layout/main-layout/sidebar/sidebar-session-groups"

function applyWebSidebar(lists: Awaited<ReturnType<SidebarConnection["list"]>>, cursor: number): void {
  useDesktopSessionStore.setState(({ activity }) => {
    const current = (row: DesktopSessionRecord) => acceptSidebarRow(activity, row.id, cursor)
    const sessions = lists.sessions.filter(current)
    const archivedSessions = lists.archivedSessions.filter(current)
    return {
      projects: lists.projects,
      sessions,
      archivedSessions,
      sidebarScope: {
        sessions: new Set([...sessions, ...archivedSessions].map(session => session.id)),
        projects: new Set(lists.projects.map(project => project.id)),
      },
    }
  })
}

export default function WebSessionShell(): React.JSX.Element {
  const projects = useDesktopSessionStore(state => state.projects)
  const sessions = useDesktopSessionStore(state => state.sessions)
  const archived = useDesktopSessionStore(state => state.archivedSessions)
  const activity = useDesktopSessionStore(state => state.activity.sessions)
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:4310")
  const [token, setToken] = useState("")
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<DesktopSessionRecord>()
  const [readRevision, setReadRevision] = useState(0)
  const [writeAccess, setWriteAccess] = useState<Awaited<ReturnType<SidebarConnection["writeAccess"]>>>()
  const attempt = useRef(0)
  const navigationRevision = useRef(0)
  const connection = useSidebarConnection()
  useEffect(() => {
    markStartupOverlayReady()
    const detach = sidebarQuery.subscribe(() => {
      if (sidebarQuery.connection) return
      useDesktopSessionStore.setState({ projects: [], sessions: [], archivedSessions: [], sidebarScope: undefined })
      setSelected(undefined)
      setWriteAccess(undefined)
      setStatus(sidebarQuery.reason)
      setBusy(false)
    })
    const detachActivity = attachScopedSessionActivity({
      refreshDirectory(connection) {
        const cursor = useDesktopSessionStore.getState().activity.cursor
        void connection.list().then(lists => {
          if (!connection.signal.aborted) applyWebSidebar(lists, cursor)
        }).catch(() => undefined)
      },
      sessionUnavailable(ids) {
        setSelected(value => value && ids.has(value.id) ? undefined : value)
      },
    })
    return () => { detachActivity(); detach() }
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
        const [lists, writable] = await Promise.all([connection.list(), connection.writeAccess().catch(() => undefined)])
        if (connection.signal.aborted) return
        applyWebSidebar(lists, cursor)
        setWriteAccess(writable)
        setReadRevision(revision => revision + 1)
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
    if (selected?.id === session.id) setReadRevision(revision => revision + 1)
    setSelected(session)
    useDesktopSessionStore.getState().markActivitySessionRead(session.id)
  }
  const actions = { onOpen: openSession }
  const belongs = (session: DesktopSessionRecord, project: (typeof projects)[number]) =>
    session.projectId ? session.projectId === project.id : samePath(session.cwd, project.path)
  const other = sessions.filter(session => !projects.some(project => belongs(session, project)))
  const activeSessionId = selected?.id ?? null
  const connected = connection !== undefined

  return (
    <main className="grid h-full min-h-0 bg-background text-foreground sm:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="overflow-auto border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground" aria-label="会话侧栏">
        {connected ? <>
          <Button variant="ghost" size="sm" onClick={() => setSearch(true)}>搜索聊天</Button>
          {writeAccess?.libraryID && connection && writeAccess.operations.some(operation => operation === "create" || operation === "create.reconcile") &&
            <WebSessionCreation key={writeAccess.libraryID} connection={connection} projects={projects}
              access={{ ...writeAccess, libraryID: writeAccess.libraryID }} getNavigationRevision={() => navigationRevision.current}
              onCreated={(session, ownerRevision) => {
                useDesktopSessionStore.setState(state => ({ sessions: upsertSession(state.sessions, session) }))
                if (navigationRevision.current === ownerRevision) openSession(session)
              }} />}
          <details open className="mt-3">
            <summary className="cursor-pointer px-2 py-1 text-sm">活动会话</summary>
            {projects.map(project => <ProjectGroup key={project.id} project={project}
              sessions={sessions.filter(session => belongs(session, project))}
              activeSessionId={activeSessionId} expanded={expanded[project.id] ?? true}
              running={sessions.some(session => belongs(session, project) && activity[session.id]?.executionState === "running")}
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
      <div className="flex min-h-0 min-w-0 flex-col overflow-auto p-6">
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
        {selected && connection && <WebConversation key={JSON.stringify([sidebarQuery.revision(), selected.id, readRevision])}
          connection={connection} session={selected} writeAccess={writeAccess} />}
      </div>
      <DesktopSearchDialog readOnly open={search && connected} onOpenChange={setSearch}
        onOpenConversation={openSession} />
    </main>
  )
}

function WebConversation({ connection, session, writeAccess }: {
  connection: SidebarConnection; session: DesktopSessionRecord
  writeAccess?: Awaited<ReturnType<SidebarConnection["writeAccess"]>>
}): React.JSX.Element {
  const [view, setView] = useState<DesktopSessionView>()
  const [readAccess, setReadAccess] = useState<SessionReadAccess>()
  const [error, setError] = useState<string>()
  const [filesOpen, setFilesOpen] = useState(false)
  const [requestedPath, setRequestedPath] = useState<string>()
  const [controlError, setControlError] = useState<string>()
  const [replying, setReplying] = useState<string>()
  const [controlBusy, setControlBusy] = useState(false)
  const activitySeq = useDesktopSessionStore(state => state.activity.sessions[session.id]?.activitySeq)
  useEffect(() => {
    const controller = new AbortController()
    void observeSession(connection, session.id, (update, access) => {
      setView(desktopSessionView(update, desktopSessionRecord(update.session)))
      setReadAccess(access)
      if (!access) {
        setControlBusy(false)
        setReplying(undefined)
        setControlError(undefined)
      }
    },
      reason => {
        setView(undefined)
        setReadAccess(undefined)
        setError(reason instanceof Error ? reason.message : String(reason))
      }, controller.signal)
    return () => controller.abort()
  }, [connection, session.id])
  useEffect(() => {
    if (readAccess && !readAccess.signal.aborted)
      useDesktopSessionStore.getState().markActivitySessionRead(session.id)
  }, [activitySeq, readAccess, session.id])
  const selected = view?.session ?? session
  const pending = view?.permissions.filter(request => request.status === "pending").length ?? 0
  const running = view?.runs.some(run => run.status === "running" || run.status === "pending") ?? false
  const libraryID = readAccess && !readAccess.signal.aborted ? readAccess.libraryID : undefined
  const matchingAccess = libraryID && writeAccess?.libraryID === libraryID ? writeAccess : undefined
  const canSend = selected.status !== "archived" && matchingAccess?.operations.includes("prompt") === true
  const can = (operation: SessionWriteOperation) => !!libraryID && matchingAccess?.operations.includes(operation) === true
  const activeRun = view?.runs.find(run => run.status === "running")
  const ordinaryPermissions = view?.permissions.filter(permission =>
    permission.status === "pending" && !isHostPermissionRun(activeRun) && isOrdinaryPermissionRequest(permission) && permission.runId === activeRun?.id) ?? []
  const queue = queuedPrompts(view ?? null, {})
  async function control(action: (signal: AbortSignal) => Promise<unknown>, permissionId?: string): Promise<void> {
    const signal = readAccess?.signal
    if (!signal || signal.aborted || controlBusy) return
    setControlBusy(true)
    setReplying(permissionId)
    setControlError(undefined)
    try {
      await action(signal)
    } catch (error) {
      if (!signal.aborted) setControlError(error instanceof Error ? error.message : String(error))
    } finally {
      if (!signal.aborted) {
        setControlBusy(false)
        setReplying(undefined)
      }
    }
  }
  return <section className="mt-5 flex min-h-0 flex-1 flex-col">
    <header className="shrink-0 border-b pb-2">
      <h2 className="text-lg font-medium">{selected.title || "未命名会话"}</h2>
      <p className="mt-1 text-sm text-muted-foreground break-all">{selected.cwd}</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" aria-expanded={filesOpen}
          onClick={() => setFilesOpen(open => !open)}>会话文件</Button>
        {activeRun && libraryID && can("interrupt") && <Button variant="outline" size="sm" disabled={controlBusy}
          onClick={() => void control(async signal => {
            const result = await connection.interrupt({ sessionID: session.id, libraryID, expectedRunId: activeRun.id }, { signal })
            if (!result.interrupted) throw new Error("当前运行已变化。")
          })}>停止当前运行</Button>}
        <p role="status" className="text-sm text-muted-foreground">
          {error ?? (view?.syncStatus === "reconnecting" ? "正在重连…" : view ? (canSend ? "已连接会话" : "只读会话") : "正在读取会话…")}
          {pending > 0 && ` · ${pending} 项审批待处理`}
        </p>
      </div>
    </header>
    {filesOpen && <div className="mt-2 h-64 shrink-0 overflow-hidden rounded-md border">
      <SessionFiles sessionID={session.id} requestedPath={requestedPath} />
    </div>}
    {view && <div className="min-h-32 flex-1">
      <ConversationScrollerProvider>
        <ConversationScroller>
          <ConversationScrollerViewport className="px-4">
            <ConversationTranscript messages={view.messages} inputs={view.inputs} parts={view.parts}
              ordinaryImageAccess={readAccess ?? null}
              runs={view.runs} tasks={view.tasks} running={running} pendingPermissionCount={pending}
              canEditLastUserMessage={false} onEditLastUserMessage={() => {}}
              onCopyAssistantMessage={async content => { await copyConversationText(content) }}
              onOpenFile={path => {
                const relative = sessionFileOpenPath(path, selected.cwd)
                if (relative) { setRequestedPath(relative); setFilesOpen(true) }
              }}
              canOpenReview={false} onOpenReview={() => {}} onOpenTerminal={() => {}} />
          </ConversationScrollerViewport>
        </ConversationScroller>
      </ConversationScrollerProvider>
    </div>}
    {libraryID && <>
      {controlError && <p role="alert" className="text-sm text-destructive">{controlError}</p>}
      <PendingPromptQueue prompts={queue} activeRunId={activeRun?.id} localSubmissions={followUpFeedback(view ?? null, [])}
        canPromote={can("prompt.promote") && !controlBusy} canCancel={can("prompt.cancel") && !controlBusy}
        onPromote={(inputID, queuedRunId) => {
          if (!activeRun || !can("prompt.promote")) return
          void control(signal => connection.promoteQueuedPrompt({
            sessionID: session.id, libraryID, inputID, queuedRunId, expectedActiveRunId: activeRun.id,
          }, { signal }))
        }}
        onCancel={(inputID, queuedRunId) => {
          if (can("prompt.cancel")) void control(signal => connection.cancelQueuedPrompt({
            sessionID: session.id, libraryID, inputID, queuedRunId,
          }, { signal }))
        }} />
      {can("permission.reply") && <PermissionStack sessionId={session.id} computerPermissionId={undefined}
        permissions={ordinaryPermissions} replies={replying ? { [replying]: { pending: true, error: null } } : {}}
        onReply={(requestID, status, _decision, answer) => {
          const permission = ordinaryPermissions.find(item => item.id === requestID)
          if (!permission?.runId) return
          const runID = permission.runId
          void control(signal => connection.replyPermission({
            sessionID: session.id, libraryID, requestID, runID, status, decision: "once", answer,
          }, { signal }), requestID)
        }} />}
    </>}
    {view && libraryID && readAccess && <WebPromptComposer key={libraryID} libraryID={libraryID} connection={connection} viewSignal={readAccess.signal}
      sessionId={session.id} canSend={canSend} activeRunId={can("prompt.steer") ? activeRun?.id : undefined}
      canRecover={can("prompt.reconcile")} />}
  </section>
}
