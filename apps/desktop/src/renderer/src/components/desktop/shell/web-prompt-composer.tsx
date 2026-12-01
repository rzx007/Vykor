import { useEffect, useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Textarea } from "@renderer/components/ui/textarea"
import { submitOrdinaryPrompt } from "@renderer/stores/desktop-session/ordinary-prompt"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { PendingPromptSubmission } from "@renderer/stores/desktop-session/types"
import {
  clearWebSubmission, readWebComposer, saveWebDraft, saveWebSubmission, withWebRecoveryLock,
} from "@renderer/stores/desktop-session/web-composer-recovery"
import { PendingPromptQueue } from "../conversation-page/transcript/pending-prompt-queue"

export function WebPromptComposer({ connection, viewSignal, libraryID, sessionId, canSend, canRecover, activeRunId }: {
  connection: SidebarConnection
  viewSignal: AbortSignal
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
  const sending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    try {
      const saved = readWebComposer(libraryID, sessionId)
      textRef.current = saved.text
      // 切换库或会话时，从浏览器存储恢复对应草稿。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setText(saved.text)
      setPending(saved.pending)
    } catch {
      setStatus("无法读取本机发送记录。")
    }
    const refreshPending = () => {
      try { setPending(readWebComposer(libraryID, sessionId).pending) }
      catch { setStatus("无法读取本机发送记录。") }
    }
    window.addEventListener("storage", refreshPending)
    return () => { controller.abort(); window.removeEventListener("storage", refreshPending) }
  }, [libraryID, sessionId])

  async function send(original?: PendingPromptSubmission, expectedActiveRunId?: string): Promise<void> {
    if (sending.current || !lifetime.current || viewSignal.aborted || original && original.libraryID !== libraryID) return
    const signal = AbortSignal.any([lifetime.current.signal, viewSignal])
    sending.current = true
    setBusy(true)
    try {
      const reserved = original ? { record: original, retry: true } : await withWebRecoveryLock(
        JSON.stringify([libraryID, sessionId]), () => {
          if (signal.aborted) throw signal.reason
          const saved = readWebComposer(libraryID, sessionId)
          const content = textRef.current
          const previous = saved.pending.find(record => record.content === content)
          if (previous) return { record: previous, retry: true }
          if (saved.text !== content) throw new Error("草稿已在其他页面修改，请确认草稿后再发送。")
          const record: PendingPromptSubmission & { libraryID: string } = {
            libraryID, sessionId, id: "ordinary-" + globalThis.crypto.randomUUID(), content,
            items: [{ type: "text", text: content }], attachments: [], phase: "submitting",
            createdAt: Date.now(), placement: "queue",
            ...(expectedActiveRunId ? { delivery: "steer", expectedActiveRunId } : {}),
          }
          if (!saveWebSubmission(record)) throw new Error("无法保存发送记录，本次未提交。")
          return { record, retry: false }
        })
      const { record, retry } = reserved
      if (signal.aborted) return
      setPending(readWebComposer(libraryID, sessionId).pending)
      if (retry && !canRecover) throw new Error("原发送结果待核对，当前连接没有核对权限。")
      setStatus(retry ? "正在核对…" : "正在提交…")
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
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  function submit(expectedActiveRunId?: string): void {
    if (!canSend || !text.trim()) return
    void send(undefined, expectedActiveRunId)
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
        if (record) void send(record)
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
