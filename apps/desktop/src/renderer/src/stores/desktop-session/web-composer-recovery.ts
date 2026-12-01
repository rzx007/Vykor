import { decodeComposerRecovery, exportComposerRecovery } from "./composer-recovery"
import { composerDocument, selectComposerDocumentText } from "./composer-document"
import { createEmptySessionRuntime } from "./operation-state"
import type { PendingPromptSubmission } from "./types"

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
  for (let index = 0; index < localStorage.length; index++) {
    const storageKey = localStorage.key(index)
    if (!storageKey?.startsWith(draftKey + ":")) continue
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
