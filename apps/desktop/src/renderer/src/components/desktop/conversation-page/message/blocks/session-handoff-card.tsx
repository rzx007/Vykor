import { useEffect, useState } from "react"
import { VykorApiError } from "@rzx/client"
import { ChevronRight, MessageCircle, RotateCcw } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import { cn } from "@renderer/lib/utils"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { ordinarySessionWrite } from "@renderer/stores/desktop-session/ordinary-operation"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import type { DesktopSessionPart, DesktopSessionRun } from "@shared/session-types"
import { requiresPermissionReply } from "./permission-presentation"

interface HandoffReference {
  sessionId: string
  inputId: string
  runId?: string
}

export function readSessionHandoff(value: unknown): HandoffReference | undefined {
  if (!value || typeof value !== "object") return
  const { sessionId, inputId, runId } = value as Partial<HandoffReference>
  if (typeof sessionId !== "string" || !sessionId || typeof inputId !== "string" || !inputId ||
      (runId !== undefined && (typeof runId !== "string" || !runId))) return
  return { sessionId, inputId, runId }
}

const runLabels: Record<DesktopSessionRun["status"] | "approval" | "question" | "unavailable", string> = {
  pending: "已排队",
  running: "处理中",
  completed: "已完成",
  failed: "执行失败",
  interrupted: "已中断",
  approval: "等待批准",
  question: "等待用户回答",
  unavailable: "会话不可用",
}

function readProgress(value: unknown, runId?: string) {
  if (!runId || !value || typeof value !== "object") return
  const { runId: id, title, summary, status } = value as Record<string, unknown>
  if (id !== runId || typeof title !== "string" || typeof summary !== "string" ||
      typeof status !== "string" || !Object.hasOwn(runLabels, status)) return
  return { title, summary, status: runLabels[status as keyof typeof runLabels] }
}

export function SessionHandoffCard({ part, access, onOpenSession }: {
  part: DesktopSessionPart
  access: SessionReadAccess
  onOpenSession: (id: string) => void | Promise<void>
}) {
  const [retryState, setRetryState] = useState<{ access: SessionReadAccess; status: "busy" | "failed" | "unavailable" }>()
  const handoff = readSessionHandoff(part.metadata.sessionHandoff)
  const targetId = handoff?.sessionId
  const runId = handoff?.runId
  const dispatchUnknown = part.metadata.executionState === "unknown"
  const progress = readProgress(part.metadata.sessionHandoffProgress, runId)
  const tracked = Boolean(progress)
  const [observation, setObservation] = useState<{
    access: SessionReadAccess; targetId: string; runId: string; title?: string; status: string
  }>()
  const current = observation?.access === access && observation.targetId === targetId &&
    observation.runId === runId ? observation : undefined
  const retry = retryState?.access === access ? retryState.status : undefined

  useEffect(() => {
    // Older receipts predate daemon tracking. New cards use only the source session stream.
    if (tracked || !targetId || !runId) return
    const target = { targetId, runId }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, access.signal])
    async function observe() {
      try {
        for await (const view of access.connection.observe(target.targetId, signal)) {
          if (signal.aborted || view.session.id !== targetId || view.libraryID !== access.libraryID) return
          const run = view.runs.find((item) => item.id === runId)
          const waiting = run?.status === "running" && view.permissions.some((permission) =>
            permission.runId === runId && permission.toolName !== "AskUser" && requiresPermissionReply(permission))
          const status = view.status === "connected" && run && !(run.status === "pending" && dispatchUnknown)
            ? waiting ? "等待批准" : runLabels[run.status]
            : "待核对"
          setObservation({ access, ...target, title: view.session.title, status })
          if (view.status === "connected" && run && run.status !== "pending" && run.status !== "running") return
        }
      } catch (error) {
        if (signal.aborted) return
        const status = error instanceof VykorApiError && error.status === 404 ? "会话已不存在"
          : error instanceof VykorApiError && error.status === 403 ? "会话不可用" : "待核对"
        setObservation({ access, ...target, status })
      }
    }
    void observe()
    return () => controller.abort()
  }, [access, dispatchUnknown, runId, targetId, tracked])

  if (!handoff || access.sessionID !== part.sessionId || access.signal.aborted) return null

  async function retryHandoff() {
    setRetryState({ access, status: "busy" })
    try {
      await ordinarySessionWrite(access.sessionID, "create", { access },
        (connection, input, options) => connection.retrySessionHandoff({ ...input, partId: part.id }, options))
      const state = useDesktopSessionStore.getState()
      if (!access.signal.aborted && state.sessionReadAccess === access) {
        await state.resyncActiveSessionSnapshot()
      }
      setRetryState((current) => current?.access === access ? undefined : current)
    } catch (error) {
      if (access.signal.aborted) return
      setRetryState({
        access,
        status: error instanceof VykorApiError && error.status === 410 ? "unavailable" : "failed",
      })
    }
  }

  const status = retry === "busy" ? "正在核对" : retry === "unavailable" ? "会话已不存在"
    : progress?.status === "已排队" && dispatchUnknown ? "待核对"
    : progress?.status ?? current?.status ?? (!runId && part.metadata.executionState === "not_started" ? "提交失败" : "待核对")
  const canOpen = Boolean((tracked || current?.title != null) && status !== "会话不可用" && status !== "会话已不存在")
  const canRetry = (!canOpen || status === "待核对" || retry === "busy") &&
    status !== "会话已不存在" && status !== "会话不可用" &&
    (part.status === "failed" || part.status === "interrupted" || part.status === "completed")
  const instructionTitle = part.type === "tool" && typeof part.input?.title === "string" ? part.input.title : undefined
  const title = progress?.title || current?.title || instructionTitle || "新会话交接"
  const statusColor = status === "等待批准" || status === "等待用户回答" ? "text-status-warning"
    : status === "提交失败" || status === "执行失败" ? "text-destructive" : "text-ui-muted"

  return (
    <section aria-label="会话交接" className="relative min-w-0 rounded-lg border border-border/80 bg-muted/18 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-ui-muted">
            <MessageCircle aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <p className="truncate text-ui-small font-medium text-foreground" title={title}>{title}</p>
            <p role="status" className={cn("text-xs", statusColor)}>{status}</p>
            {progress?.summary ? (
              <p className="mt-1 line-clamp-2 text-xs break-words text-ui-muted" title={progress.summary}>{progress.summary}</p>
            ) : null}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap justify-end gap-1">
          {canRetry ? (
            <Button type="button" variant="ghost" size="sm" shape="pill"
              className="relative z-10 motion-reduce:transition-none" disabled={retry === "busy"} onClick={() => void retryHandoff()}>
              <RotateCcw aria-hidden="true" data-icon="inline-start" />
              核对并重试
            </Button>
          ) : null}
          {canOpen ? (
            <Button type="button" variant="ghost" size="sm" shape="pill"
              className="static after:absolute after:inset-0 after:rounded-lg motion-reduce:transition-none" onClick={() => void onOpenSession(handoff.sessionId)}>
              打开会话
              <ChevronRight aria-hidden="true" data-icon="inline-end" />
            </Button>
          ) : null}
        </div>
      </div>
      {retry === "failed" && canRetry ? (
        <p role="alert" className="mt-2 text-xs text-destructive">核对或重试失败，请稍后再试。</p>
      ) : null}
    </section>
  )
}
