import { decodeComposerRecovery, exportComposerRecovery } from "./composer-recovery"
import { composerDocument, selectComposerDocumentText } from "./composer-document"
import { createEmptySessionRuntime } from "./operation-state"
import type { PendingPromptSubmission } from "./types"

// 只锁住本机记录的读取与保存；网络请求在锁外，其他页面仍可编辑和核对。
export function withWebRecoveryLock<T>(scope: string, action: () => T): Promise<T> {
  if (!navigator.locks) return Promise.reject(new Error("当前浏览器无法安全协调多页发送，请在安全连接下使用新版浏览器。"))
  return navigator.locks.request("vykor.web.recovery:" + scope, action)
}

function key(libraryID: string, sessionId: string): string {
  return "vykor.web.composer.v1:" + encodeURIComponent(libraryID) + ":" + encodeURIComponent(sessionId)
}

function read(storageKey: string) {
  const value = localStorage.getItem(storageKey)
  return decodeComposerRecovery(value ? JSON.parse(value) : undefined)
}

export function readWebComposer(libraryID: string, sessionId: string) {
  const draftKey = key(libraryID, sessionId)
  const draft = read(draftKey).composerDraftsByScope[`session:${sessionId}`]
  const pending: PendingPromptSubmission[] = []
  for (const storageKey of Object.keys(localStorage)) {
    if (!storageKey.startsWith(draftKey + ":")) continue
    const recovered = read(storageKey).sessionRuntimes[sessionId]?.pendingPromptSubmissions ?? {}
    for (const record of Object.values(recovered)) {
      if (record.libraryID === libraryID && storageKey === draftKey + ":" + record.id) pending.push(record)
    }
  }
  return { text: draft ? selectComposerDocumentText(draft.document) : "", pending }
}

export function saveWebDraft(libraryID: string, sessionId: string, text: string): void {
  const document = composerDocument([{ type: "text", text }])
  localStorage.setItem(key(libraryID, sessionId), JSON.stringify(exportComposerRecovery({
    composerDraftsByScope: { [`session:${sessionId}`]: { document, attachments: [] } },
    sessionRuntimes: {},
  })))
}

export function saveWebSubmission(pending: PendingPromptSubmission & { libraryID: string }): boolean {
  try {
    localStorage.setItem(key(pending.libraryID, pending.sessionId) + ":" + pending.id,
      JSON.stringify(exportComposerRecovery({
        composerDraftsByScope: {},
        sessionRuntimes: {
          [pending.sessionId]: {
            ...createEmptySessionRuntime(),
            pendingPromptSubmissions: { [pending.id]: pending },
          },
        },
      })))
    return true
  } catch {
    return false
  }
}

export function clearWebSubmission(libraryID: string, sessionId: string, inputId: string): void {
  localStorage.removeItem(key(libraryID, sessionId) + ":" + inputId)
}
