import { VykorApiError, type GlobalInstructionsSnapshot, type PersonalTextSnapshot, type SystemResource } from "@rzx/client"
import { useEffect, useRef, useState } from "react"

import { Button } from "@renderer/components/ui/button"
import { Textarea } from "@renderer/components/ui/textarea"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { errorMessage } from "../shared/settings-error-message"

type Snapshot = PersonalTextSnapshot | GlobalInstructionsSnapshot
type Editor = {
  signal: AbortSignal
  system: SystemResource
  snapshot: Snapshot
  draft: string
  conflicted?: boolean
  showCurrent?: boolean
  status?: string
}

export function PersonalTextEditor({ kind }: { kind: "global" | "memory" }): React.JSX.Element {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [editor, setEditor] = useState<Editor | null>(null)
  const [operation, setOperation] = useState<{ signal: AbortSignal; busy: boolean; error?: string }>()
  const activeLoad = useRef<AbortController | null>(null)
  const activeSave = useRef<AbortController | null>(null)
  const current = editor?.signal === signal && editor?.system === system && !signal?.aborted ? editor : null
  const pending = operation?.signal === signal ? operation : undefined
  const busy = pending?.busy ?? true
  const global = kind === "global"
  const name = global ? "全局指令" : "个人记忆"
  const snapshot = current?.snapshot
  const legacy = snapshot && "source" in snapshot ? snapshot : undefined

  async function load(system: SystemResource, connectionSignal: AbortSignal, keepDraft?: Editor) {
    activeLoad.current?.abort()
    const task = new AbortController()
    activeLoad.current = task
    const signal = AbortSignal.any([connectionSignal, task.signal])
    setOperation({ signal: connectionSignal, busy: true })
    try {
      const snapshot = global ? await system.globalInstructions({ signal }) : await system.personalMemory({ signal })
      if (signal.aborted) return
      const sameTarget = keepDraft?.snapshot.path === snapshot.path
      const retained = sameTarget && keepDraft.draft !== keepDraft.snapshot.content
      setEditor({
        signal: connectionSignal,
        system,
        snapshot,
        draft: retained ? keepDraft.draft : snapshot.content,
        showCurrent: retained && keepDraft.snapshot.revision !== snapshot.revision,
        status: keepDraft && !sameTarget ? "配置目录已变化，已读取新目录。" : undefined,
      })
      setOperation({ signal: connectionSignal, busy: false })
    } catch (error) {
      if (!signal.aborted) setOperation({ signal: connectionSignal, busy: false, error: errorMessage(error) })
    }
  }

  useEffect(() => {
    setEditor(null)
    if (system && signal && !signal.aborted) void load(system, signal)
    return () => {
      activeLoad.current?.abort()
      activeSave.current?.abort()
    }
    // Each backend connection owns its own read version and draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [system, signal, kind])

  async function save() {
    if (!system || !signal || signal.aborted || !current || current.conflicted || busy ||
      (activeSave.current && !activeSave.current.signal.aborted)) return
    const task = new AbortController()
    activeSave.current = task
    const request = { signal: AbortSignal.any([signal, task.signal]) }
    const input = { content: current.draft, expectedRevision: current.snapshot.revision }
    setOperation({ signal, busy: true })
    try {
      const updated = global ? await system.saveGlobalInstructions(input, request) : await system.savePersonalMemory(input, request)
      if (request.signal.aborted) return
      setEditor({ system, signal, snapshot: updated, draft: updated.content, status: "已保存" })
      setOperation({ signal, busy: false })
    } catch (error) {
      if (request.signal.aborted) return
      const conflicted = error instanceof VykorApiError && error.status === 409
      if (conflicted) setEditor({ ...current, conflicted, status: undefined })
      setOperation({
        signal, busy: false,
        error: conflicted ? "内容已变化，草稿已保留。请重新读取后核对当前内容。" : errorMessage(error),
      })
    } finally {
      if (activeSave.current === task) activeSave.current = null
    }
  }

  return (
    <div className="flex flex-col gap-3" id={global ? "global-instructions" : "personal-memory"}>
      {legacy?.source === "legacy" && (
        <p className="text-sm text-muted-foreground">当前内容来自旧 SOUL.md。保存后将使用全局 AGENTS.md。</p>
      )}
      {current && (
        <Textarea aria-label={name + "内容"} className="min-h-40 resize-y leading-6"
          value={current.draft} readOnly={busy}
          onChange={event => setEditor({ ...current, draft: event.target.value, status: undefined })}
        />
      )}
      {pending?.error && <p role="alert" className="text-sm text-destructive">{pending.error}</p>}
      {current?.status && <p role="status" className="text-sm text-muted-foreground">{current.status}</p>}
      {current?.showCurrent && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">当前已保存的内容。核对后可修改上方草稿并保存。</p>
          <Textarea aria-label="当前已保存内容" value={current.snapshot.content} readOnly />
        </div>
      )}
      {legacy?.source === "global" && legacy.legacy && (
        <details className="space-y-3 text-sm">
          <summary className="cursor-pointer font-medium">查看旧 SOUL.md</summary>
          <Textarea aria-label="旧 SOUL.md 内容" value={legacy.legacy.content} readOnly />
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {current && (
          <>
            <Button size="sm" onClick={() => void save()}
              disabled={busy || current.conflicted || (current.draft === snapshot?.content && legacy?.source !== "legacy")}
            >
              {legacy?.source === "legacy" ? "保存到 AGENTS.md" : "保存"}
            </Button>
            {!global && current.draft && (
              <Button size="sm" variant="ghost" disabled={busy}
                onClick={() => setEditor({ ...current, draft: "", status: "保存后将删除个人记忆。" })}
              >
                清空个人记忆
              </Button>
            )}
          </>
        )}
        <Button size="sm" variant="ghost" disabled={!system || !signal || signal.aborted || busy}
          onClick={() => { if (system && signal) void load(system, signal, current ?? undefined) }}
        >
          重新读取
        </Button>
      </div>
      {(!system || !signal || signal.aborted) && (
        <p className="text-sm text-muted-foreground">连接后台后可编辑{name}。</p>
      )}
    </div>
  )
}
