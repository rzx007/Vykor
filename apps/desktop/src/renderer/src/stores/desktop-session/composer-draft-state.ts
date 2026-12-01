import type { DesktopSessionView } from "@shared/session-types"
import type { BrowserAnnotationRecord } from "@shared/browser-annotation"
import type { DesktopSessionState, PendingPromptSubmission } from "./types"
import { readBrowserAnnotationContext } from "@renderer/components/desktop/tools/browser/browser-annotation-context"
import type {
  DesktopAttachmentCandidate,
  DesktopAttachmentDraft,
  DesktopAttachmentUploadEvent,
} from "@shared/attachment-types"
import {
  composerDocument,
  emptyComposerDocument,
  selectComposerDocumentText,
  sameComposerDocument,
  type ComposerDocument,
} from "./composer-document"

export const NEW_CONVERSATION_SCOPE = "new-conversation"

export interface DesktopComposerDraft {
  document: ComposerDocument
  attachments: DesktopAttachmentDraft[]
  attachmentPreparation?: { pending: string[]; error: string | null }
  textSelections?: Array<{ id: string; text: string }>
  browserAnnotations?: BrowserAnnotationRecord[]
}

export interface ComposerDraftState {
  composerDraftsByScope: Record<string, DesktopComposerDraft>
}

const emptyDraftAttachments: DesktopAttachmentDraft[] = []

export function emptyComposerDraftState(): ComposerDraftState {
  return { composerDraftsByScope: {} }
}

export function sessionComposerScope(sessionId: string): string {
  return `session:${sessionId}`
}

export function selectDraftText(state: ComposerDraftState, scope: string): string {
  return selectComposerDocumentText(selectDraftDocument(state, scope))
}

export function selectDraftDocument(state: ComposerDraftState, scope: string): ComposerDocument {
  return state.composerDraftsByScope[scope]?.document ?? emptyComposerDocument
}

export function selectDraftAttachments(
  state: ComposerDraftState,
  scope: string
): DesktopAttachmentDraft[] {
  return state.composerDraftsByScope[scope]?.attachments ?? emptyDraftAttachments
}

export function setDraftText(
  state: ComposerDraftState,
  scope: string,
  text: string
): ComposerDraftState {
  return setDraftDocument(state, scope, composerDocument([{ type: "text", text }]))
}

export function setDraftDocument(
  state: ComposerDraftState,
  scope: string,
  document: ComposerDocument
): ComposerDraftState {
  const current = draftForScope(state, scope)
  if (JSON.stringify(current.document) === JSON.stringify(document)) return state
  return replaceScope(state, scope, { ...current, document })
}

export function putBrowserAnnotation(
  state: ComposerDraftState,
  scope: string,
  record: BrowserAnnotationRecord
): ComposerDraftState {
  const current = draftForScope(state, scope)
  const annotations = current.browserAnnotations ?? []
  if (annotations.some((value) => value.id === record.id)) return state
  return replaceScope(state, scope, { ...current, browserAnnotations: [...annotations, { ...record }] })
}

export function updateBrowserAnnotationComment(
  state: ComposerDraftState,
  scope: string,
  id: string,
  comment: string
): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  if (!current?.browserAnnotations?.some((value) => value.id === id && value.comment !== comment)) return state
  return replaceScope(state, scope, {
    ...current,
    browserAnnotations: current.browserAnnotations.map((value) => value.id === id ? { ...value, comment } : value),
  })
}

export function removeBrowserAnnotation(
  state: ComposerDraftState,
  scope: string,
  id: string
): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  if (!current?.browserAnnotations?.some((value) => value.id === id)) return state
  return replaceScope(state, scope, {
    ...current,
    browserAnnotations: current.browserAnnotations.filter((value) => value.id !== id),
  })
}

export function clearBrowserAnnotations(state: ComposerDraftState, scope: string): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  if (!current?.browserAnnotations?.length) return state
  return replaceScope(state, scope, { ...current, browserAnnotations: [] })
}

export function addCandidates(
  state: ComposerDraftState,
  scope: string,
  candidates: readonly (DesktopAttachmentCandidate & Pick<DesktopAttachmentDraft, "pastedText">)[]
): ComposerDraftState {
  if (candidates.length === 0) return state
  const current = draftForScope(state, scope)
  const additions = candidates.map<DesktopAttachmentDraft>((candidate) => ({
    draftId: candidate.draftId,
    taskId: "",
    displayName: candidate.displayName,
    declaredMediaType: candidate.declaredMediaType,
    sizeBytes: candidate.sizeBytes,
    status: "uploading",
    bytesUploaded: 0,
    progress: candidate.sizeBytes > 0 ? 0 : null,
    ...(candidate.pastedText !== undefined ? { pastedText: candidate.pastedText } : {}),
  }))
  return replaceScope(state, scope, {
    ...current,
    attachments: [...current.attachments, ...additions],
  })
}

export function expandPastedTextAttachment(
  state: ComposerDraftState,
  scope: string,
  draftId: string
): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  const attachment = current?.attachments.find((item) => item.draftId === draftId)
  if (!current || attachment?.pastedText === undefined) return state
  return replaceScope(state, scope, {
    ...current,
    document: composerDocument([
      ...current.document.items,
      { type: "text", text: (current.document.items.length ? "\n\n" : "") + attachment.pastedText },
    ]),
    attachments: current.attachments.filter((item) => item.draftId !== draftId),
  })
}

export function beginUpload(
  state: ComposerDraftState,
  scope: string,
  draftId: string,
  taskId: string
): ComposerDraftState {
  return updateAttachment(state, scope, draftId, (attachment) => {
    const next: DesktopAttachmentDraft = {
      ...attachment,
      taskId,
      status: "uploading",
      bytesUploaded: 0,
      progress: attachment.sizeBytes > 0 ? 0 : null,
    }
    delete next.assetId
    delete next.mediaType
    delete next.error
    return next
  })
}

export function applyUploadEvent(
  state: ComposerDraftState,
  scope: string,
  event: DesktopAttachmentUploadEvent
): ComposerDraftState {
  const attachment = selectDraftAttachments(state, scope).find(
    (item) => item.draftId === event.draftId
  )
  if (!attachment || attachment.taskId !== event.taskId || attachment.status !== "uploading") return state
  return updateAttachment(state, scope, event.draftId, (current) => {
    if (event.type === "progress") {
      const totalBytes = event.totalBytes > 0 ? event.totalBytes : current.sizeBytes
      return {
        ...current,
        bytesUploaded: Math.max(current.bytesUploaded, event.bytesRead),
        progress: totalBytes > 0 ? Math.min(1, Math.max(0, event.bytesRead / totalBytes)) : null,
      }
    }
    if (event.type === "success") {
      return {
        ...current,
        status: "ready",
        assetId: event.assetId,
        displayName: event.displayName,
        mediaType: event.mediaType,
        sizeBytes: event.sizeBytes,
        bytesUploaded: event.sizeBytes,
        progress: 1,
        error: undefined,
      }
    }
    if (event.type === "failed") {
      return { ...current, status: "failed", error: event.error }
    }
    return { ...current, status: "cancelled" }
  })
}

export function removeDraftAttachment(
  state: ComposerDraftState,
  scope: string,
  draftId: string
): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  if (!current) return state
  const attachments = current.attachments.filter((item) => item.draftId !== draftId)
  if (attachments.length === current.attachments.length) return state
  return replaceScope(state, scope, { ...current, attachments })
}

export function resetComposerScope(state: ComposerDraftState, scope: string): ComposerDraftState {
  if (!state.composerDraftsByScope[scope]) return state
  const remaining = { ...state.composerDraftsByScope }
  delete remaining[scope]
  return { composerDraftsByScope: remaining }
}

export function migrateComposerScope(
  state: ComposerDraftState,
  fromScope: string,
  toScope: string
): ComposerDraftState {
  if (fromScope === toScope) return state
  const source = state.composerDraftsByScope[fromScope]
  if (!source) return state
  const remaining = { ...state.composerDraftsByScope }
  delete remaining[fromScope]
  return {
    composerDraftsByScope: {
      ...remaining,
      [toScope]: source,
    },
  }
}

export function findUploadEventScope(
  state: ComposerDraftState,
  draftId: string,
  taskId: string
): string | null {
  for (const [scope, draft] of Object.entries(state.composerDraftsByScope)) {
    if (draft.attachments.some((item) => item.draftId === draftId && item.taskId === taskId)) {
      return scope
    }
  }
  return null
}

function draftForScope(state: ComposerDraftState, scope: string): DesktopComposerDraft {
  return state.composerDraftsByScope[scope] ?? { document: emptyComposerDocument, attachments: [] }
}

function replaceScope(
  state: ComposerDraftState,
  scope: string,
  draft: DesktopComposerDraft
): ComposerDraftState {
  return {
    composerDraftsByScope: {
      ...state.composerDraftsByScope,
      [scope]: draft,
    },
  }
}

function updateAttachment(
  state: ComposerDraftState,
  scope: string,
  draftId: string,
  update: (attachment: DesktopAttachmentDraft) => DesktopAttachmentDraft
): ComposerDraftState {
  const current = state.composerDraftsByScope[scope]
  if (!current) return state
  const index = current.attachments.findIndex((item) => item.draftId === draftId)
  if (index < 0) return state
  const attachments = [...current.attachments]
  attachments[index] = update(attachments[index]!)
  return replaceScope(state, scope, { ...current, attachments })
}

// Only clear the exact submitted text/assets. A reply or snapshot can arrive after the user starts a new draft.
export function clearSubmittedDraft(
  state: ComposerDraftState,
  pending: PendingPromptSubmission
): ComposerDraftState {
  const scope = sessionComposerScope(pending.sessionId)
  const current = state.composerDraftsByScope[scope]
  if (!current) return state
  const sentDocument = pending.draftDocument ?? composerDocument(pending.items)
  const assets = new Set(pending.attachments.map((value) => value.assetId))
  const draftIds = pending.draftAttachmentIds ? new Set(pending.draftAttachmentIds) : null
  const sentSelections = new Set(pending.draftTextSelectionIds)
  const sentAnnotations = readBrowserAnnotationContext(pending.browserAnnotationContext ?? "")?.annotations ?? []
  const updated: DesktopComposerDraft = {
    ...current,
    ...(current.textSelections ? { textSelections: current.textSelections.filter(selection => !sentSelections.has(selection.id)) } : {}),
    ...(current.browserAnnotations ? {
      browserAnnotations: current.browserAnnotations.filter(record => !sentAnnotations.some(sent =>
        sent.id === record.id && sent.pageUrl === record.pageUrl && sent.comment === record.comment &&
        sent.selector === record.selector && sent.target === record.target
      )),
    } : {}),
    document: sameComposerDocument(current.document, sentDocument)
      ? composerDocument([])
      : current.document,
    attachments: current.attachments.filter(
      (value) =>
        value.status !== "ready" ||
        !value.assetId ||
        !assets.has(value.assetId) ||
        (draftIds !== null &&
          !draftIds.has(value.draftId) &&
          value.draftId !== `recovered:${value.assetId}`)
    ),
  }
  return { composerDraftsByScope: { ...state.composerDraftsByScope, [scope]: updated } }
}

export function reconcileSubmittedDrafts(
  state: Pick<DesktopSessionState, "composerDraftsByScope" | "sessionRuntimes">,
  view: DesktopSessionView
): ComposerDraftState {
  let result: ComposerDraftState = state
  const ids = new Set(view.inputs.map((value) => value.id))
  for (const pending of Object.values(
    state.sessionRuntimes[view.session.id]?.pendingPromptSubmissions ?? {}
  )) {
    if (pending.phase !== "accepted" && ids.has(pending.id) && (!pending.libraryID || pending.libraryID === view.libraryID))
      result = clearSubmittedDraft(result, pending)
  }
  return { composerDraftsByScope: result.composerDraftsByScope }
}
