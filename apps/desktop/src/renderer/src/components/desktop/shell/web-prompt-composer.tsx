import { useEffect, useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Textarea } from "@renderer/components/ui/textarea"
import { submitOrdinaryPrompt } from "@renderer/stores/desktop-session/ordinary-prompt"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { PendingPromptSubmission } from "@renderer/stores/desktop-session/types"
import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import {
  clearWebSubmission as clearStoredSubmission,
  readWebComposer as readStoredComposer,
  saveWebDraft as saveStoredDraft,
  saveWebSubmission as saveStoredSubmission,
  withWebRecoveryLock,
} from "@renderer/stores/desktop-session/web-composer-recovery"
import { PendingPromptQueue } from "../conversation-page/transcript/pending-prompt-queue"
import { useWebAttachmentDraft } from "./web-attachment-draft"
import type { WebSessionRecovery } from "./web-session-controls"

export type WebComposerMemory = ReturnType<typeof readStoredComposer> & {
  controls?: WebSessionRecovery
}

export function WebPromptComposer({
  connection,
  viewSignal,
  libraryID,
  sessionId,
  canSend,
  canRecover,
  activeRunId,
  memory,
  recovery,
  parentSessionID,
}: {
  connection: SidebarConnection
  viewSignal: AbortSignal
  libraryID: string
  sessionId: string
  canSend: boolean
  canRecover: boolean
  activeRunId?: string
  memory?: WebComposerMemory
  recovery?: string
  parentSessionID?: string
}): React.JSX.Element {
  const [text, setText] = useState("")
  const [pending, setPending] = useState<PendingPromptSubmission[]>([])
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController>(null)
  const textRef = useRef("")
  const sending = useRef(false)
  const reserve = <T,>(scope: string, action: () => T): Promise<T> =>
    memory ? Promise.resolve().then(action) : withWebRecoveryLock(scope, action)
  const readWebComposer = (_library: string, _session: string): WebComposerMemory =>
    memory ?? readStoredComposer(_library, _session)
  const saveWebDraft = (
    library: string,
    session: string,
    value: string,
    attachments: readonly DesktopAttachmentDraft[]
  ) => {
    if (memory) Object.assign(memory, { text: value, attachments: [...attachments] })
    else saveStoredDraft(library, session, value, attachments)
  }
  const saveWebSubmission = (record: PendingPromptSubmission & { libraryID: string }) => {
    if (!memory) return saveStoredSubmission(record)
    memory.pending = [...memory.pending.filter((item) => item.id !== record.id), record]
    return true
  }
  const clearWebSubmission = (library: string, session: string, id: string) => {
    if (memory) memory.pending = memory.pending.filter((item) => item.id !== id)
    else clearStoredSubmission(library, session, id)
  }
  const attachmentDraft = useWebAttachmentDraft(
    connection,
    `session:${sessionId}`,
    canSend,
    (attachments) => {
      try {
        saveWebDraft(libraryID, sessionId, readWebComposer(libraryID, sessionId).text, attachments)
      } catch {
        setStatus("无法保存本机草稿。")
      }
    }
  )
  const restoreAttachments = attachmentDraft.restore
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
      restoreAttachments(saved.attachments)
    } catch {
      setStatus("无法读取本机发送记录。")
    }
    const refreshPending = () => {
      try {
        setPending(readWebComposer(libraryID, sessionId).pending)
      } catch {
        setStatus("无法读取本机发送记录。")
      }
    }
    window.addEventListener("storage", refreshPending)
    return () => {
      controller.abort()
      window.removeEventListener("storage", refreshPending)
    }
  }, [libraryID, sessionId, restoreAttachments])

  async function send(
    original?: PendingPromptSubmission,
    expectedActiveRunId?: string
  ): Promise<void> {
    if (
      sending.current ||
      !lifetime.current ||
      viewSignal.aborted ||
      (original && original.libraryID !== libraryID)
    )
      return
    const signal = AbortSignal.any([lifetime.current.signal, viewSignal])
    sending.current = true
    setBusy(true)
    try {
      const reserved = original
        ? { record: original, retry: true }
        : await reserve(JSON.stringify([libraryID, sessionId]), async () => {
            if (signal.aborted) throw signal.reason
            const saved = readWebComposer(libraryID, sessionId)
            const content = textRef.current
            const attachments = attachmentDraft.current()
            const draftIds = attachments.map((item) => item.draftId)
            const previous = saved.pending.find(
              (record) =>
                record.content === content &&
                JSON.stringify(record.draftAttachmentIds ?? []) === JSON.stringify(draftIds)
            )
            if (previous) return { record: previous, retry: true }
            if (saved.text !== content)
              throw new Error("草稿已在其他页面修改，请确认草稿后再发送。")
            const record: PendingPromptSubmission & { libraryID: string } = {
              libraryID,
              ...(recovery ? { recovery } : {}),
              sessionId,
              id: "ordinary-" + globalThis.crypto.randomUUID(),
              content,
              items: [
                ...(parentSessionID
                  ? [
                      {
                        type: "context" as const,
                        kind: "conversation" as const,
                        id: parentSessionID,
                        displayName: "主聊天",
                      },
                    ]
                  : []),
                ...(content ? [{ type: "text" as const, text: content }] : []),
              ],
              attachments: attachments.map((item) => ({
                assetId: item.assetId!,
                intent: "auto",
                displayName: item.displayName,
                mediaType: item.mediaType ?? item.declaredMediaType,
                sizeBytes: item.sizeBytes,
              })),
              draftAttachmentIds: draftIds,
              phase: "submitting",
              createdAt: Date.now(),
              placement: "queue",
              ...(expectedActiveRunId ? { delivery: "steer", expectedActiveRunId } : {}),
            }
            const prepared = await connection.prepare(
              { sessionID: sessionId, ...(recovery ? { recovery } : {}) },
              { signal, temporary: !!memory }
            )
            record.recovery = prepared.recovery
            if (!saveWebSubmission(record)) throw new Error("无法保存发送记录，本次未提交。")
            return { record, retry: false }
          })
      const { record, retry } = reserved
      if (signal.aborted) return
      setPending(readWebComposer(libraryID, sessionId).pending)
      if (retry && !canRecover) throw new Error("原发送结果待核对，当前连接没有核对权限。")
      setStatus(retry ? "正在核对…" : "正在提交…")
      const receipt = await submitOrdinaryPrompt(connection, record, {
        signal,
        retry,
        save: () => {
          if (!saveWebSubmission({ ...record, libraryID })) return false
          if (!signal.aborted)
            setPending((current) => [...current.filter((item) => item.id !== record.id), record])
          return true
        },
      })
      if (signal.aborted || connection.signal.aborted) return
      if (
        textRef.current === record.content &&
        readWebComposer(libraryID, sessionId).text === record.content
      ) {
        textRef.current = ""
        setText("")
      }
      attachmentDraft.clearSubmitted(record.draftAttachmentIds ?? [])
      saveWebDraft(libraryID, sessionId, textRef.current, attachmentDraft.current())
      clearWebSubmission(libraryID, sessionId, receipt.inputID)
      setPending((current) => current.filter((item) => item.id !== receipt.inputID))
      setStatus("消息已受理")
    } catch (error) {
      if (!signal.aborted) setStatus(error instanceof Error ? error.message : "发送结果待核对。")
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  function submit(expectedActiveRunId?: string): void {
    if (
      !canSend ||
      !attachmentDraft.sendable ||
      (!text.trim() && !attachmentDraft.attachments.length)
    )
      return
    void send(undefined, expectedActiveRunId)
  }

  const canSubmit =
    canSend &&
    attachmentDraft.sendable &&
    Boolean(text.trim() || attachmentDraft.attachments.length)
  return (
    <form
      aria-label="消息草稿"
      className="mt-3 grid gap-2"
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault()
          void attachmentDraft.add(Array.from(event.dataTransfer.files))
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault()
      }}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <PendingPromptQueue
        prompts={[]}
        localSubmissions={pending.map((record) => ({
          ...record,
          phase: busy ? record.phase : "failed",
        }))}
        onPromote={() => {}}
        onCancel={() => {}}
        onRetryLocal={
          busy || !canRecover
            ? undefined
            : (id) => {
                const record = pending.find((item) => item.id === id)
                if (record) void send(record)
              }
        }
      />
      {attachmentDraft.cards}
      {attachmentDraft.input}
      <Textarea
        aria-label="消息"
        value={text}
        onPaste={(event) => {
          if (event.clipboardData.files.length) {
            event.preventDefault()
            void attachmentDraft.add(Array.from(event.clipboardData.files))
          }
        }}
        onChange={(event) => {
          const value = event.target.value
          textRef.current = value
          setText(value)
          try {
            saveWebDraft(libraryID, sessionId, value, attachmentDraft.current())
          } catch {
            setStatus("无法保存本机草稿。")
          }
        }}
      />
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !canSubmit}>
          发送
        </Button>
        {activeRunId && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !canSubmit}
            onClick={() => submit(activeRunId)}
          >
            补充到当前回复
          </Button>
        )}
        <span role="status" className="text-sm text-muted-foreground">
          {attachmentDraft.error ||
            status ||
            (!canSend ? "当前连接仅可阅读，草稿保存在本机。" : "")}
        </span>
      </div>
    </form>
  )
}
