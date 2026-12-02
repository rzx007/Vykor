import { AnimatePresence, motion } from "motion/react"
import { CalendarClock, CircleAlert, X } from "lucide-react"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react"

import { useAppearance } from "@renderer/components/appearance/appearance-provider"
import type { VykorClient } from "@rzx/client"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@renderer/components/ui/alert-dialog"
import { Button } from "@renderer/components/ui/button"
import { createPanelWidthStore } from "@renderer/components/desktop/layout/shared/panel-width-store"
import { ScrollArea } from "@renderer/components/ui/scroll-area"
import { Spinner } from "@renderer/components/ui/spinner"
import { cn } from "@renderer/lib/utils"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type {
  CreateDesktopScheduledTaskInput,
  DesktopScheduledRun,
  DesktopScheduledStatus,
  DesktopScheduledTask,
  UpdateDesktopScheduledTaskInput,
} from "@shared/schedule-types"
import { DetailPanel } from "./scheduled-detail"
import { ScheduledHeader } from "./scheduled-header"
import { ScheduledTaskEditor } from "./scheduled-task-editor"
import { TaskRow } from "./task-row"
import type { ScheduledFilter, ScheduledPageProps } from "./types"
import { nextScheduleStatus } from "./utils"
import {
  dispatchScheduleRun, readManualScheduleRun, reconcileScheduleRun, scheduleWrite, useManualScheduleRuns,
  type PendingManualRun,
} from "./manual-runs"
import { dispatchScheduleCreation, reconcileScheduleCreation, useScheduleCreation } from "./task-creation"

const easeOutQuint = [0.22, 1, 0.36, 1] as const
const splitEase = "cubic-bezier(0.22, 1, 0.36, 1)"
const splitDuration = "0.42s"
const overviewColumns = "minmax(0, 1fr) minmax(0, 46rem) minmax(0, 1fr)"
const detailMinimumWidthPx = 360
const listWidthStore = createPanelWidthStore({
  storageKey: "vykor.desktop.scheduled-list-width-px",
  defaultPx: 704,
  minPx: 360,
  maxPx: 900,
})

export function ScheduledPage(props: ScheduledPageProps): React.JSX.Element {
  const connection = useSidebarConnection()
  const [lookupAttempt, setLookupAttempt] = useState(0)
  const [access, setAccess] = useState<{
    connection: NonNullable<typeof connection>
    libraryId?: string
    error?: string
  }>()
  useEffect(() => {
    if (!connection?.platform) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, connection.signal])
    void connection.library({ signal }).then(libraryId => {
      if (!signal.aborted) setAccess({ connection, libraryId })
    }).catch(cause => {
      if (!signal.aborted) setAccess({ connection, error: cause instanceof Error ? cause.message : String(cause) })
    })
    return () => controller.abort()
  }, [connection, lookupAttempt])
  if (!connection?.platform || connection.signal.aborted)
    return <p role="status" className="p-6 text-muted-foreground">等待后台连接后可管理定时任务。</p>
  if (!access || access.connection !== connection || !access.libraryId) {
    const error = access?.connection === connection ? access.error : undefined
    return <div className="space-y-3 p-6 text-muted-foreground">
      <p role="status">{error ?? "正在连接定时任务…"}</p>
      {error && <Button size="sm" variant="outline" onClick={() => {
        setAccess(undefined)
        setLookupAttempt(attempt => attempt + 1)
      }}>重试连接</Button>}
    </div>
  }
  return <ConnectedScheduledPage {...props} libraryId={access.libraryId}
    schedule={connection.platform.schedule} signal={connection.signal} />
}

function ConnectedScheduledPage({
  onStartConversation,
  onOpenConversation,
  libraryId,
  schedule,
  signal,
}: ScheduledPageProps & {
  libraryId: string
  schedule: VykorClient["schedule"]
  signal: AbortSignal
}): React.JSX.Element {
  const { resolvedReducedMotion } = useAppearance()
  const [tasks, setTasks] = useState<DesktopScheduledTask[]>([])
  const [runs, setRuns] = useState<DesktopScheduledRun[]>([])
  const [status, setStatus] = useState<DesktopScheduledStatus | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<ScheduledFilter>("all")
  const [search, setSearch] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creationNotice, setCreationNotice] = useState<string | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorTask, setEditorTask] = useState<DesktopScheduledTask | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DesktopScheduledTask | null>(null)
  const [listWidthPx, setListWidthPx] = useState(() => listWidthStore.resolveDefault())
  const [isResizingList, setIsResizingList] = useState(false)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const listWidthRef = useRef(listWidthPx)
  const listResizeRef = useRef<{
    pointerId: number
    startX: number
    startWidthPx: number
  } | null>(null)
  const scheduledActivity = useDesktopSessionStore((state) => state.activity.scheduledRuns)
  const daemonReadyAt = useDesktopSessionStore((state) =>
    state.daemonStatus.phase === "ready" ? state.daemonStatus.updatedAt : null
  )
  const pendingManualRuns = useManualScheduleRuns(libraryId)
  const pendingCreation = useScheduleCreation(libraryId)
  const activityInitialized = useDesktopSessionStore((state) => state.activity.scheduledInitialized ?? state.activity.initialized)
  const lastDeletedTaskId = useDesktopSessionStore((state) => state.activity.lastDeletedTaskId)
  const runningTaskIds = useMemo(
    () =>
      new Set(
        Object.values(scheduledActivity)
          .filter((item) => item.executionState === "running")
          .map((item) => item.taskId)
      ),
    [scheduledActivity]
  )
  const displayStatus =
    status && activityInitialized
      ? {
          ...status,
          unread: Object.values(scheduledActivity).filter(
            (item) => item.attentionState === "unread"
          ).length,
          executing: runningTaskIds.size,
        }
      : status
  const deferredSearch = useDeferredValue(search.trim().toLocaleLowerCase())
  const detailRequestRef = useRef(0)
  const requestedListSeqRef = useRef(0)
  const appliedListSeqRef = useRef(0)
  const taskListSignal = useMemo(
    () =>
      JSON.stringify({
        lastDeletedTaskId,
        runs: Object.values(scheduledActivity)
          .map(({ run }) => [run.id, run.status])
          .sort((a, b) => a[0]!.localeCompare(b[0]!)),
      }),
    [scheduledActivity, lastDeletedTaskId]
  )
  const seenTaskListSignalRef = useRef(taskListSignal)
  const selectedIdRef = useRef(selectedId)
  const selectTask = useCallback((nextSelectedId: string | null): void => {
    if (selectedIdRef.current !== nextSelectedId) detailRequestRef.current++
    selectedIdRef.current = nextSelectedId
    setSelectedId(nextSelectedId)
  }, [])

  useEffect(() => () => { detailRequestRef.current++ }, [])

  useEffect(() => {
    listWidthRef.current = listWidthPx
  }, [listWidthPx])

  const clampListWidth = useCallback((width: number): number => {
    const gridWidth = gridRef.current?.getBoundingClientRect().width ?? 0
    const maxByGrid =
      gridWidth > 0
        ? Math.max(listWidthStore.minPx, gridWidth - detailMinimumWidthPx)
        : listWidthStore.maxPx
    const maxWidth = Math.min(listWidthStore.maxPx, maxByGrid)
    return Math.round(Math.min(maxWidth, Math.max(listWidthStore.minPx, width)))
  }, [])

  const handleListResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "mouse" && event.button !== 0) return
    listResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidthPx: listWidthRef.current,
    }
    setIsResizingList(true)
    event.currentTarget.setPointerCapture(event.pointerId)
    event.preventDefault()
  }, [])

  const handleListResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const session = listResizeRef.current
      if (!session || session.pointerId !== event.pointerId) return
      event.preventDefault()
      const nextWidth = clampListWidth(session.startWidthPx + event.clientX - session.startX)
      listWidthRef.current = nextWidth
      setListWidthPx(nextWidth)
    },
    [clampListWidth]
  )

  const finishListResize = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = listResizeRef.current
    if (!session || session.pointerId !== event.pointerId) return
    listResizeRef.current = null
    setIsResizingList(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    listWidthStore.persist(listWidthRef.current)
  }, [])

  const applyTaskList = useCallback(
    (
      requestSeq: number,
      nextTasks: DesktopScheduledTask[],
      nextStatus?: DesktopScheduledStatus
    ): boolean => {
      if (requestSeq !== requestedListSeqRef.current || requestSeq < appliedListSeqRef.current)
        return false
      appliedListSeqRef.current = requestSeq
      setTasks(nextTasks)
      if (nextStatus) setStatus(nextStatus)
      if (selectedIdRef.current && !nextTasks.some((task) => task.id === selectedIdRef.current)) {
        selectTask(null)
      }
      setError(null)
      return true
    },
    [selectTask]
  )

  const refresh = useCallback(async (): Promise<void> => {
    const requestSeq = ++requestedListSeqRef.current
    try {
      const [nextStatus, nextTasks] = await Promise.all([
        schedule.getStatus({ signal }),
        schedule.list({}, { signal }),
      ])
      if (signal.aborted) return
      applyTaskList(requestSeq, nextTasks, nextStatus)
    } catch (cause) {
      if (!signal.aborted && requestSeq === requestedListSeqRef.current && requestSeq >= appliedListSeqRef.current) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      setLoading(false)
    }
  }, [applyTaskList, schedule, signal])

  const refreshSelectedRuns = useCallback(async (taskId: string, markRead = true): Promise<void> => {
    const requestId = taskId === selectedIdRef.current ? ++detailRequestRef.current : undefined
    const isCurrent = () => !signal.aborted && requestId !== undefined && requestId === detailRequestRef.current && taskId === selectedIdRef.current
    try {
      const nextRuns = await schedule.listRuns({ taskId, limit: 30 }, { signal })
      if (!isCurrent()) return
      setRuns(nextRuns)
      while (markRead && isCurrent()) {
        const unreadRuns = await schedule.listRuns({
          taskId,
          unread: true,
          limit: 500,
        }, { signal })
        if (!isCurrent() || unreadRuns.length === 0) break
        await Promise.all(
          unreadRuns.map((run) => scheduleWrite(() => schedule.setRunUnread({ runId: run.id, unread: false }, { signal })))
        )
        if (!isCurrent()) return
        const marked = new Set(unreadRuns.map((run) => run.id))
        setRuns((current) => current.map((run) => marked.has(run.id) ? { ...run, unread: false } : run))
      }
      if (isCurrent()) setError(null)
    } catch (cause) {
      if (isCurrent()) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
  }, [schedule, signal])

  const refreshAll = useCallback(async (): Promise<void> => {
    await refresh()
    if (selectedIdRef.current) await refreshSelectedRuns(selectedIdRef.current)
  }, [refresh, refreshSelectedRuns])

  const showCreatedTask = useCallback(async (task?: DesktopScheduledTask) => {
    if (signal.aborted) return
    if (!task) setCreationNotice("后台已受理新建，任务已不存在。")
    await refresh()
    if (!signal.aborted && task) selectTask(task.id)
  }, [refresh, selectTask, signal])

  useEffect(() => {
    if (daemonReadyAt === null) return
    void reconcileScheduleCreation(schedule, libraryId, signal).then(async result => {
      if (result?.status === "accepted") await showCreatedTask(result.task)
    }).catch(() => {})
  }, [daemonReadyAt, libraryId, schedule, showCreatedTask, signal])

  async function recoverCreation(retry = false) {
    setBusy("create-recovery")
    setError(null)
    try {
      const result = retry
        ? await dispatchScheduleCreation(schedule, libraryId, signal)
        : await reconcileScheduleCreation(schedule, libraryId, signal)
      if (result?.status === "accepted") await showCreatedTask(result.task)
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (!signal.aborted) setBusy(null)
    }
  }

  const reconcileManualRun = useCallback(async (entry: PendingManualRun): Promise<void> => {
    const { target } = entry
    if (await reconcileScheduleRun(schedule, libraryId, entry, signal) &&
      !signal.aborted && selectedIdRef.current === target.taskId)
      await refreshSelectedRuns(target.taskId, false)
  }, [libraryId, refreshSelectedRuns, schedule, signal])

  useEffect(() => {
    if (daemonReadyAt === null) return
    for (const entry of Object.values(pendingManualRuns)) {
      if (entry.status !== "not_received") void reconcileManualRun(entry)
    }
  }, [daemonReadyAt, pendingManualRuns, reconcileManualRun])

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [refresh])

  const selectedTaskActivityKey = useMemo(
    () =>
      JSON.stringify(
        Object.values(scheduledActivity)
          .filter((item) => item.taskId === selectedId)
          .map(({ run }) => [run.id, run.status, run.sessionId, run.runId, run.summary, run.error])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      ),
    [scheduledActivity, selectedId]
  )

  useEffect(() => {
    if (!selectedId) return
    const timer = window.setTimeout(() => void refreshSelectedRuns(selectedId), 0)
    return () => window.clearTimeout(timer)
  }, [selectedId, selectedTaskActivityKey, refreshSelectedRuns])

  useEffect(() => {
    if (loading) return
    if (taskListSignal === seenTaskListSignalRef.current) return
    seenTaskListSignalRef.current = taskListSignal
    let disposed = false
    let timer: number
    const load = async (attempt: number): Promise<void> => {
      if (disposed) return
      const requestSeq = ++requestedListSeqRef.current
      try {
        const nextTasks = await schedule.list({}, { signal })
        if (disposed || signal.aborted) return
        if (!applyTaskList(requestSeq, nextTasks) && requestSeq >= appliedListSeqRef.current) {
          timer = window.setTimeout(
            () => void load(attempt + 1),
            Math.min(30_000, 250 * 2 ** attempt)
          )
        }
      } catch (cause) {
        if (disposed || signal.aborted || requestSeq < appliedListSeqRef.current) return
        if (requestSeq === requestedListSeqRef.current) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
        timer = window.setTimeout(
          () => void load(attempt + 1),
          Math.min(30_000, 250 * 2 ** attempt)
        )
      }
    }
    timer = window.setTimeout(() => void load(0), 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [loading, taskListSignal, applyTaskList, schedule, signal])

  useEffect(() => {
    useDesktopSessionStore.setState({ selectedScheduledTaskId: selectedId })
    return () => useDesktopSessionStore.setState({ selectedScheduledTaskId: null })
  }, [selectedId])

  const selected = useMemo(
    () => tasks.find((task) => task.id === selectedId) ?? null,
    [selectedId, tasks]
  )
  const hasSelection = selected !== null

  const filterCounts = useMemo(
    () => ({
      all: tasks.length,
      active: tasks.filter((task) => task.status === "active").length,
      paused: tasks.filter((task) => task.status === "paused").length,
      completed: tasks.filter((task) => task.status === "completed").length,
    }),
    [tasks]
  )

  const visibleTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (filter !== "all" && task.status !== filter) return false
      if (!deferredSearch) return true
      return `${task.name}\n${task.prompt}\n${task.projectPaths.join("\n")}`
        .toLocaleLowerCase()
        .includes(deferredSearch)
    })
  }, [deferredSearch, filter, tasks])

  const mutate = useCallback(
    async (key: string, operation: () => Promise<unknown>): Promise<void> => {
      setBusy(key)
      setError(null)
      try {
        await scheduleWrite(operation)
        if (signal.aborted) return
        await refresh()
      } catch (cause) {
        if (signal.aborted) return
        await refresh()
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusy(null)
      }
    },
    [refresh, signal]
  )

  const runManualTask = async (taskId: string, name: string, retry = false): Promise<void> => {
    setBusy(`run:${taskId}`)
    setError(null)
    try {
      const accepted = await dispatchScheduleRun(schedule, libraryId, taskId, signal, retry)
      if (signal.aborted) return
      if (accepted) {
        await refresh()
        if (selectedIdRef.current === taskId) await refreshSelectedRuns(taskId, false)
      } else {
        const record = readManualScheduleRun(libraryId, taskId)
        if (record?.status === "pending") await reconcileManualRun(record)
      }
    } catch (cause) {
      if (!signal.aborted) {
        setError(`${name}：${cause instanceof Error ? cause.message : String(cause)}`)
      }
    } finally {
      setBusy(null)
    }
  }

  const requestDeleteTask = useCallback((task: DesktopScheduledTask): void => {
    setDeleteTarget(task)
  }, [])

  const confirmDeleteTask = useCallback((): void => {
    const task = deleteTarget
    if (!task) return
    setDeleteTarget(null)
    void mutate("delete", () => schedule.remove({ taskId: task.id }, { signal }))
  }, [deleteTarget, mutate, schedule, signal])

  const openCreateEditor = (): void => {
    if (pendingCreation) return
    setCreationNotice(null)
    setEditorTask(null)
    setEditorOpen(true)
  }

  const openEditEditor = (task: DesktopScheduledTask): void => {
    setEditorTask(task)
    setEditorOpen(true)
  }

  const saveTask = async (
    input: CreateDesktopScheduledTaskInput | UpdateDesktopScheduledTaskInput
  ): Promise<void> => {
    setBusy("save")
    try {
      if (!editorTask) {
        const result = await dispatchScheduleCreation(schedule, libraryId, signal, input as CreateDesktopScheduledTaskInput)
        if (result?.status === "accepted") await showCreatedTask(result.task)
        setError(null)
        return
      }
      const saved = await scheduleWrite(() => schedule.update({ ...input, taskId: editorTask.id, expectedUpdatedAt: editorTask.updatedAt }, { signal }))
      signal.throwIfAborted()
      await refresh()
      selectTask(saved.id)
      setError(null)
    } catch (cause) {
      await refresh()
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      throw new Error(message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="flex h-full min-h-0 w-full flex-col bg-background" aria-busy={loading}>
      {error ? (
        <div
          className="mx-8 mt-5 flex items-start justify-between gap-2 rounded-xl border border-destructive/20 bg-destructive/8 px-3 py-2.5 text-xs text-destructive"
          role="alert"
        >
          <div className="flex items-start gap-2">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="rounded p-0.5 text-destructive/70 hover:text-destructive"
            aria-label="关闭错误提示"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {creationNotice ? <p role="status" className="mx-8 mt-3 text-xs">{creationNotice}</p> : null}
      {pendingCreation ? (
        <div className="mx-8 mt-3 flex items-center justify-between gap-2 text-xs">
          <span role="status">
            {pendingCreation.input.name}：{pendingCreation.status === "not_received"
              ? "后台尚未受理这次新建。" : "暂未确认新建结果。"}
          </span>
          <Button size="sm" variant="outline" disabled={busy !== null}
            onClick={() => void recoverCreation(pendingCreation.status === "not_received")}>
            {pendingCreation.status === "not_received" ? "重试原新建请求" : "核对新建请求"}
          </Button>
        </div>
      ) : null}

      {Object.values(pendingManualRuns).map((entry) => {
        const taskId = entry.target.taskId
        const name = tasks.find((task) => task.id === taskId)?.name ?? taskId
        return (
          <div key={taskId} className="mx-8 mt-3 flex items-center justify-between gap-2 text-xs">
            <span role="status">
              {name}：{entry.status === "not_received" ? "后台尚未受理这次运行。"
                : "暂未确认定时任务操作结果。"}
            </span>
            {entry.status === "not_received" ? (
              <Button size="sm" variant="outline" disabled={busy !== null}
                onClick={() => void runManualTask(taskId, name, true)}>
                重试原请求
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy !== null}
                onClick={() => void reconcileManualRun(entry)}>
                核对运行
              </Button>
            )}
          </div>
        )
      })}

      <div
        ref={gridRef}
        className="grid min-h-0 w-full flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden"
        style={{
          gridTemplateColumns: hasSelection
            ? `minmax(0, 0fr) minmax(0, ${listWidthPx}px) minmax(0, 1fr)`
            : overviewColumns,
          transition:
            resolvedReducedMotion || isResizingList
              ? undefined
              : `grid-template-columns ${splitDuration} ${splitEase}`,
        }}
      >
        <div aria-hidden className="min-h-0 min-w-0 overflow-hidden" />

        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
            hasSelection && "border-r border-border/70"
          )}
        >
          <div className={cn("flex min-h-0 flex-1 flex-col space-y-3", !hasSelection && "pt-14")}>
            <header className={cn("shrink-0", hasSelection ? "px-5 pt-5 pb-4" : "px-0")}>
              <ScheduledHeader
                compact={hasSelection}
                filter={filter}
                filterCounts={filterCounts}
                search={search}
                status={displayStatus}
                onFilterChange={setFilter}
                onSearchChange={setSearch}
                onRefresh={refreshAll}
                onCreateManual={openCreateEditor}
                createManualDisabled={Boolean(pendingCreation)}
                onStartConversation={onStartConversation}
                loading={loading}
              />
            </header>

            <ScrollArea
              className="min-h-0 flex-1"
              viewportClassName={cn("min-h-0", hasSelection ? "px-5 pb-5" : "px-0 pb-10")}
              contentClassName={hasSelection ? "space-y-2" : "space-y-1"}
            >
              {loading ? (
                <div className="flex items-center gap-2 px-4 py-8 text-sm text-muted-foreground">
                  <Spinner className="size-4" />
                  正在加载任务…
                </div>
              ) : null}

              {!loading && visibleTasks.length === 0 ? (
                <div
                  className={cn(
                    "text-center",
                    hasSelection
                      ? "rounded-xl border border-dashed border-border/70 px-6 py-14"
                      : "px-6 py-16"
                  )}
                >
                  <CalendarClock className="mx-auto size-8 text-muted-foreground/45" />
                  <p className="mt-3 text-sm font-medium text-foreground">没有匹配的任务</p>
                  <p className="mx-auto mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
                    调整筛选条件，或在 Agent 对话里新建一个任务。
                  </p>
                </div>
              ) : null}

              {visibleTasks.map((task) => {
                const active = task.id === selectedId
                return (
                  <TaskRow
                    key={task.id}
                    task={task}
                    active={active}
                    compact={hasSelection}
                    running={runningTaskIds.has(task.id)}
                    busy={busy !== null}
                    onSelect={() => selectTask(task.id)}
                    onRunNow={() => void runManualTask(task.id, task.name)}
                    onEdit={() => openEditEditor(task)}
                    onToggle={() => {
                      if (task.status === "completed") return
                      void mutate("toggle", () =>
                        schedule.update({
                          taskId: task.id,
                          status: nextScheduleStatus(task),
                          expectedUpdatedAt: task.updatedAt,
                        }, { signal })
                      )
                    }}
                    onDelete={() => requestDeleteTask(task)}
                  />
                )
              })}
            </ScrollArea>
          </div>
        </div>

        <div className="relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-background">
          {hasSelection ? (
            <div
              role="separator"
              aria-label="调整任务列表宽度"
              aria-orientation="vertical"
              onPointerCancel={finishListResize}
              onPointerDown={handleListResizeStart}
              onPointerMove={handleListResizeMove}
              onPointerUp={finishListResize}
              className="group/list-resize absolute inset-y-0 left-0 z-30 w-1.5 cursor-col-resize touch-none outline-none after:pointer-events-none after:absolute after:inset-y-0 after:left-0 after:w-px after:bg-border/0 after:transition-colors after:content-[''] hover:after:bg-primary/50 focus-visible:after:bg-primary/50"
            />
          ) : null}
          <AnimatePresence initial={false}>
            {selected ? (
              <motion.section
                key="scheduled-detail"
                initial={resolvedReducedMotion ? { opacity: 1 } : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={resolvedReducedMotion ? { opacity: 1 } : { opacity: 0 }}
                transition={{
                  duration: resolvedReducedMotion ? 0 : 0.32,
                  ease: easeOutQuint,
                }}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <ScrollArea
                  className="min-h-0 flex-1"
                  viewportClassName="px-5 pt-4 pb-8"
                  contentClassName="pb-4"
                >
                  <DetailPanel
                    task={selected}
                    runs={runs}
                    busy={busy}
                    onBack={() => selectTask(null)}
                    onRunNow={() => void runManualTask(selected.id, selected.name)}
                    onEdit={() => openEditEditor(selected)}
                    onToggle={() => {
                      if (selected.status === "completed") return
                      void mutate("toggle", () =>
                          schedule.update({
                            taskId: selected.id,
                          status: nextScheduleStatus(selected),
                          expectedUpdatedAt: selected.updatedAt,
                          }, { signal })
                      )
                    }}
                    onDelete={() => requestDeleteTask(selected)}
                    onOpenSession={(sessionId) => {
                      setError(null)
                      void onOpenConversation(sessionId).catch((cause) => {
                        setError(cause instanceof Error ? cause.message : String(cause))
                        void refreshAll()
                      })
                    }}
                  />
                </ScrollArea>
              </motion.section>
            ) : null}
          </AnimatePresence>
        </div>
      </div>
      {editorOpen ? (
        <ScheduledTaskEditor
          open
          task={editorTask}
          busy={busy === "save"}
          onOpenChange={(open) => {
            setEditorOpen(open)
            if (!open) setEditorTask(null)
          }}
          onSave={saveTask}
        />
      ) : null}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && busy === null && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除 {deleteTarget?.name}？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后这个定时任务会停止执行，它的运行记录也会一起移除，操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy !== null}
              onClick={confirmDeleteTask}
            >
              {busy === "delete" ? "删除中..." : "删除任务"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
