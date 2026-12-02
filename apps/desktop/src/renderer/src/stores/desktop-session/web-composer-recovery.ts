import { decodeComposerRecovery, exportComposerRecovery } from "./composer-recovery"
import { composerDocument, selectComposerDocumentText } from "./composer-document"
import { createEmptySessionRuntime } from "./operation-state"
import type { PendingPromptSubmission } from "./types"
import type { DesktopAttachmentDraft } from "@shared/attachment-types"
import type { SidebarConnection } from "./sidebar-query"

export type WebSessionOperation = { libraryID?: string } & (
  | { kind: "goal.create"; input: Parameters<SidebarConnection["createGoal"]>[0] }
  | { kind: "goal.update"; input: Parameters<SidebarConnection["updateGoal"]>[0] }
  | { kind: "goal.action"; input: Parameters<SidebarConnection["applyGoalAction"]>[0] }
  | { kind: "fork"; input: Parameters<SidebarConnection["fork"]>[0] & { forkID: string } }
  | { kind: "edit"; input: Parameters<SidebarConnection["editLatestPrompt"]>[0] }
)

export function webOperationID(record: WebSessionOperation): string {
  return record.kind === "fork"
    ? record.input.forkID
    : record.kind === "edit"
      ? record.input.id
      : record.input.requestId
}

function operationPrefix(libraryID: string, sessionID: string): string {
  return `vykor.web.operations.v1:${encodeURIComponent(libraryID)}:${encodeURIComponent(sessionID)}:`
}

function operationKey(record: WebSessionOperation): string {
  return (
    operationPrefix(record.libraryID!, record.input.sessionID) +
    record.kind +
    ":" +
    webOperationID(record)
  )
}

function decodeOperation(
  raw: string,
  storageKey: string,
  libraryID: string,
  sessionID: string
): WebSessionOperation | undefined {
  const record = JSON.parse(raw)
  if (
    !["goal.create", "goal.update", "goal.action", "fork", "edit"].includes(record?.kind) ||
    record.input?.sessionID !== sessionID
  )
    return
  const typed = { ...record, libraryID } as WebSessionOperation
  const id = webOperationID(typed)
  if (typeof id !== "string" || !id || storageKey !== operationKey(typed)) return
  return typed
}

export function readWebOperations(libraryID: string, sessionID: string): WebSessionOperation[] {
  const prefix = operationPrefix(libraryID, sessionID)
  const records = new Map<string, WebSessionOperation>()
  for (const storageKey of Object.keys(localStorage)) {
    if (!storageKey.startsWith(prefix)) continue
    const raw = localStorage.getItem(storageKey)
    const record = raw && decodeOperation(raw, storageKey, libraryID, sessionID)
    if (record) records.set(record.kind + ":" + webOperationID(record), record)
  }
  return [...records.values()]
}

export function sameWebOperationIntent(
  left: WebSessionOperation,
  right: WebSessionOperation
): boolean {
  const withoutID = (record: WebSessionOperation) =>
    Object.fromEntries(
      Object.entries({
        ...record.input,
        recovery: undefined,
        libraryID: undefined,
        clientID: undefined,
        ...(record.kind === "fork"
          ? { forkID: undefined }
          : record.kind === "edit"
            ? { id: undefined }
            : { requestId: undefined }),
      }).sort(([a], [b]) => a.localeCompare(b))
    )
  return (
    left.kind === right.kind && JSON.stringify(withoutID(left)) === JSON.stringify(withoutID(right))
  )
}

export function reserveWebOperation(
  candidate: WebSessionOperation
): Promise<{ record: WebSessionOperation; retry: boolean }> {
  const libraryID = candidate.libraryID!
  const { sessionID } = candidate.input
  return withWebRecoveryLock("operations:" + operationPrefix(libraryID, sessionID), () => {
    const previous = readWebOperations(libraryID, sessionID).find((record) =>
      sameWebOperationIntent(record, candidate)
    )
    if (previous) return { record: previous, retry: true }
    localStorage.setItem(operationKey(candidate), JSON.stringify(candidate))
    return { record: candidate, retry: false }
  })
}

export function clearWebOperation(record: WebSessionOperation): Promise<void> {
  const libraryID = record.libraryID!
  const { sessionID } = record.input
  return withWebRecoveryLock("operations:" + operationPrefix(libraryID, sessionID), () => {
    for (const storageKey of Object.keys(localStorage)) {
      if (!storageKey.startsWith(operationPrefix(libraryID, sessionID))) continue
      const raw = localStorage.getItem(storageKey)
      const stored = raw && decodeOperation(raw, storageKey, libraryID, sessionID)
      if (
        stored &&
        stored.kind === record.kind &&
        webOperationID(stored) === webOperationID(record) &&
        JSON.stringify(stored) === JSON.stringify(record)
      )
        localStorage.removeItem(storageKey)
    }
  })
}

// 只锁住本机记录的读取与保存；网络请求在锁外，其他页面仍可编辑和核对。
export function withWebRecoveryLock<T>(scope: string, action: () => T): Promise<T> {
  if (!navigator.locks)
    return Promise.reject(
      new Error("当前浏览器无法安全协调多页发送，请在安全连接下使用新版浏览器。")
    )
  return navigator.locks.request("vykor.web.recovery:" + scope, action)
}

function key(libraryID: string, sessionId: string): string {
  return (
    "vykor.web.composer.v1:" + encodeURIComponent(libraryID) + ":" + encodeURIComponent(sessionId)
  )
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
      if (record.libraryID === libraryID && storageKey === draftKey + ":" + record.id)
        pending.push(record)
    }
  }
  return {
    text: draft ? selectComposerDocumentText(draft.document) : "",
    attachments: draft?.attachments ?? [],
    pending,
  }
}

export function saveWebDraft(
  libraryID: string,
  sessionId: string,
  text: string,
  attachments: readonly DesktopAttachmentDraft[] = []
): void {
  const document = composerDocument([{ type: "text", text }])
  localStorage.setItem(
    key(libraryID, sessionId),
    JSON.stringify(
      exportComposerRecovery({
        composerDraftsByScope: {
          [`session:${sessionId}`]: { document, attachments: [...attachments] },
        },
        sessionRuntimes: {},
      })
    )
  )
}

export function saveWebSubmission(
  pending: PendingPromptSubmission & { libraryID: string }
): boolean {
  try {
    localStorage.setItem(
      key(pending.libraryID, pending.sessionId) + ":" + pending.id,
      JSON.stringify(
        exportComposerRecovery({
          composerDraftsByScope: {},
          sessionRuntimes: {
            [pending.sessionId]: {
              ...createEmptySessionRuntime(),
              pendingPromptSubmissions: { [pending.id]: pending },
            },
          },
        })
      )
    )
    return true
  } catch {
    return false
  }
}

export function clearWebSubmission(libraryID: string, sessionId: string, inputId: string): void {
  localStorage.removeItem(key(libraryID, sessionId) + ":" + inputId)
}
