import { useEffect, useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Textarea } from "@renderer/components/ui/textarea"
import { submitOrdinaryPrompt } from "@renderer/stores/desktop-session/ordinary-prompt"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { PendingPromptSubmission } from "@renderer/stores/desktop-session/types"
import {
  clearWebSubmission, readWebComposer, saveWebDraft, saveWebSubmission,
} from "@renderer/stores/desktop-session/web-composer-recovery"
import { PendingPromptQueue } from "../conversation-page/transcript/pending-prompt-queue"

export function WebPromptComposer({ connection, libraryID, sessionId, canSend, canRecover, activeRunId }: {
  connection: SidebarConnection
  libraryID: string
  sessionId: string
  canSend: boolean
  canRecover: boolean
  activeRunId?: string
}): React.JSX.Element {
  const [text, setText] = useState("")
  const [pending, setPending] = useState<PendingPromptSubmission[]>([])
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController>(null)
  const textRef = useRef("")
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    try {
      const saved = readWebComposer(libraryID, sessionId)
      textRef.current = saved.text
      setText(saved.text)
      setPending(saved.pending)
    } catch {
      setStatus("无法读取本机发送记录。")
    }
    return () => controller.abort()
  }, [libraryID, sessionId])

  async function send(record: PendingPromptSubmission, retry: boolean): Promise<void> {
    if (busy || !lifetime.current || record.libraryID !== libraryID) return
    const signal = lifetime.current.signal
    setBusy(true)
    setStatus(retry ? "正在核对…" : "正在提交…")
    try {
      const receipt = await submitOrdinaryPrompt(connection, record, {
        signal, retry, save: () => {
          if (!saveWebSubmission({ ...record, libraryID })) return false
          if (!signal.aborted) setPending(current => [...current.filter(item => item.id !== record.id), record])
          return true
        },
      })
      if (signal.aborted || connection.signal.aborted) return
      if (textRef.current === record.content && readWebComposer(libraryID, sessionId).text === record.content) {
        saveWebDraft(libraryID, sessionId, "")
        textRef.current = ""
        setText("")
      }
      clearWebSubmission(libraryID, sessionId, receipt.inputID)
      setPending(current => current.filter(item => item.id !== receipt.inputID))
      setStatus("消息已受理")
    } catch (error) {
      if (!signal.aborted) setStatus(error instanceof Error ? error.message : "发送结果待核对。")
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  function submit(expectedActiveRunId?: string): void {
    if (!canSend || !text.trim() || pending.some(record => record.content === text)) return
    void send({
      libraryID, sessionId, id: "ordinary-" + globalThis.crypto.randomUUID(), content: text,
      items: [{ type: "text", text }], attachments: [], phase: "submitting",
      createdAt: Date.now(), placement: "queue",
      ...(expectedActiveRunId ? { delivery: "steer", expectedActiveRunId } : {}),
    }, false)
  }

  return <form aria-label="消息草稿" className="mt-3 grid gap-2" onSubmit={event => {
    event.preventDefault()
    submit()
  }}>
    <PendingPromptQueue prompts={[]} localSubmissions={pending.map(record => ({
      ...record, phase: busy ? record.phase : "failed",
    }))} onPromote={() => {}} onCancel={() => {}}
      onRetryLocal={busy || !canRecover ? undefined : id => {
        const record = pending.find(item => item.id === id)
        if (record) void send(record, true)
      }} />
    <Textarea aria-label="消息" value={text} onChange={event => {
      const value = event.target.value
      textRef.current = value
      setText(value)
      try { saveWebDraft(libraryID, sessionId, value) } catch { setStatus("无法保存本机草稿。") }
    }} />
    <div className="flex items-center gap-2">
      <Button type="submit" size="sm" disabled={busy || !canSend || !text.trim()}>发送</Button>
      {activeRunId && <Button type="button" size="sm" variant="outline" disabled={busy || !canSend || !text.trim()}
        onClick={() => submit(activeRunId)}>补充到当前回复</Button>}
      <span role="status" className="text-sm text-muted-foreground">{status || (!canSend ? "当前连接仅可阅读，草稿保存在本机。" : "")}</span>
    </div>
  </form>
}
