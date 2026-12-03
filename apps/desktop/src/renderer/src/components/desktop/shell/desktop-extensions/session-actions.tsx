import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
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
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  selectDraftDocument,
  sessionComposerScope,
} from "@renderer/stores/desktop-session/composer-draft-state"
import { composerDocument } from "@renderer/stores/desktop-session/composer-document"
import { selectActiveSessionSending } from "@renderer/stores/desktop-session/selectors"
import type { ConversationScrollState } from "../../conversation-page/transcript/conversation-scroll-state"

type VerifiedAction = { bindingId: string; actionId: string; sessionId: string }
type Preview = VerifiedAction & {
  text: string
  editor: HTMLElement
  inserted?: boolean
  finish: (success: boolean) => void
}
export type SessionActionHost = {
  registerTranscript(sessionId: string, scroller: ConversationScrollState): () => void
  handleAction(
    method: string,
    action: VerifiedAction,
    text: string,
    signal: AbortSignal
  ): Promise<boolean>
}

function writableEditor(sessionId: string) {
  const state = useDesktopSessionStore.getState()
  if (
    state.activeSessionId !== sessionId ||
    state.sessionReadAccess?.sessionID !== sessionId || state.sessionReadAccess.signal.aborted ||
    state.sessionView?.session.id !== sessionId ||
    state.sessionView.session.status === "archived" ||
    selectActiveSessionSending(state) ||
    state.goalComposersByScope[sessionComposerScope(sessionId)]?.mode
  )
    return null
  const editor = document.getElementById("message-composer")
  return editor &&
    editor.matches(
      'textarea:not(:disabled):not([readonly]),[contenteditable="true"]:not([aria-readonly="true"]):not([aria-disabled="true"])'
    )
    ? editor
    : null
}

export function useSessionActions(sessionId: string | null, showConversation: () => void) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [confirming, setConfirming] = useState(false)
  const pending = useRef<Preview | null>(null)
  const current = useRef({ sessionId, showConversation })
  const transcript = useRef<{ id: string; scroller: ConversationScrollState } | null>(null)
  const api = window.desktop?.desktopExtensions
  const isCurrent = (id: string) => {
    const state = useDesktopSessionStore.getState()
    return (
      id === current.current.sessionId &&
      state.activeSessionId === id &&
      state.sessionReadAccess?.sessionID === id && !state.sessionReadAccess.signal.aborted &&
      state.sessionView?.session.id === id
    )
  }
  const registerTranscript = useCallback((id: string, scroller: ConversationScrollState) => {
    const active = { id, scroller }
    transcript.current = active
    return () => {
      if (transcript.current === active) transcript.current = null
    }
  }, [])
  useLayoutEffect(() => {
    current.current = { sessionId, showConversation }
    if (pending.current && pending.current.sessionId !== sessionId) pending.current.finish(false)
  })
  useEffect(() => () => pending.current?.finish(false), [])
  const handleAction: SessionActionHost["handleAction"] = async (method, action, text, signal) => {
    if (!isCurrent(action.sessionId) || signal.aborted) {
      void api.discardSessionAction(action).catch(() => {})
      return false
    }
    const readAccess = useDesktopSessionStore.getState().sessionReadAccess!
    const actionSignal = AbortSignal.any([signal, readAccess.signal])
    if (method === "navigation.revealMessage") {
      const confirmed = await api.confirmSessionAction({
        bindingId: action.bindingId,
        actionId: action.actionId,
      })
      const canReveal = () =>
        isCurrent(confirmed.sessionId) &&
        useDesktopSessionStore.getState().sessionReadAccess === readAccess
      if (!confirmed.messageId || actionSignal.aborted || !canReveal()) return false
      const scroller = transcript.current
      if (scroller?.id !== confirmed.sessionId) return false
      // 确认后由宿主完成滚动。切回对话会隐藏请求页，期间只沿用刚核对的会话授权。
      flushSync(() => current.current.showConversation())
      if (!canReveal() || !scroller.scroller.scrollToMessage(confirmed.messageId))
        return false
      const selector = '[data-message-id="' + CSS.escape(confirmed.messageId) + '"]'
      const viewport = scroller.scroller.viewportRef.current
      for (let attempt = 0; attempt < 60 && viewport && canReveal(); attempt++) {
        const row = viewport.querySelector<HTMLElement>(selector)
        if (row) {
          const bounds = viewport.getBoundingClientRect(),
            box = row.getBoundingClientRect()
          if (box.height > 0 && box.top < bounds.bottom && box.bottom > bounds.top) return true
          // A virtual row can group multiple messages. Finish at the requested message inside it.
          viewport.scrollTop += box.top - bounds.top
        }
        await new Promise<void>((done) => requestAnimationFrame(() => done()))
      }
      return false
    }
    const editor = writableEditor(action.sessionId)
    if (pending.current || !editor) {
      void api
        .discardSessionAction({ bindingId: action.bindingId, actionId: action.actionId })
        .catch(() => {})
      return false
    }
    return new Promise<boolean>((resolve) => {
      const cancel = () => item.finish(false)
      const off = useDesktopSessionStore.subscribe(() => {
        if (writableEditor(action.sessionId) !== editor) cancel()
      })
      const item: Preview = {
        ...action,
        text,
        editor,
        finish(success) {
          if (pending.current !== item) return
          actionSignal.removeEventListener("abort", cancel)
          off()
          pending.current = null
          setPreview(null)
          setConfirming(false)
          if (!success) void api.discardSessionAction(action).catch(() => {})
          resolve(success)
        },
      }
      pending.current = item
      actionSignal.addEventListener("abort", cancel, { once: true })
      setPreview(item)
    })
  }
  const append = async () => {
    const item = pending.current
    if (!item || confirming) return
    setConfirming(true)
    try {
      const confirmed = await api.confirmSessionAction({
        bindingId: item.bindingId,
        actionId: item.actionId,
      })
      const state = useDesktopSessionStore.getState()
      if (
        pending.current !== item ||
        !isCurrent(confirmed.sessionId) ||
        item.sessionId !== confirmed.sessionId ||
        confirmed.text !== item.text ||
        writableEditor(item.sessionId) !== item.editor
      ) {
        item.finish(false)
        return
      }
      const scope = sessionComposerScope(item.sessionId)
      const draft = selectDraftDocument(state, scope)
      state.setComposerDraftDocument(
        scope,
        composerDocument([...draft.items, { type: "text", text: confirmed.text }])
      )
      item.inserted = true
      item.finish(true)
    } catch {
      item.finish(false)
    }
  }
  return {
    host: { registerTranscript, handleAction },
    dialog: preview && (
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open) preview.finish(false)
        }}
      >
        <AlertDialogContent finalFocus={() => preview.inserted ? writableEditor(preview.sessionId) : true}>
          <AlertDialogHeader>
            <AlertDialogTitle>追加到当前会话草稿？</AlertDialogTitle>
            <AlertDialogDescription>确认后会将以下文字放到现有草稿末尾。</AlertDialogDescription>
          </AlertDialogHeader>
          <pre className="max-h-56 overflow-auto rounded-lg bg-muted p-3 text-sm break-words whitespace-pre-wrap">
            {preview.text}
          </pre>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => preview.finish(false)}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={confirming}
              onClick={(event) => {
                event.preventDefault()
                void append()
              }}
            >
              追加到草稿
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  }
}
