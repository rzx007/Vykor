// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  applyUploadEvent,
  removeDraftAttachment,
  selectDraftText,
  setDraftText,
} from "../composer-draft-state"
import { resetDesktopSessionStore } from "../store-test-fixtures"
import { useDesktopSessionStore } from "../store"
import { composerDocument } from "../composer-document"
import { attachmentConnectionFixture } from "./attachment-connection-fixture"
const scope = "session:a"
const candidate = {
  draftId: "draft",
  displayName: "notes.txt",
  declaredMediaType: "text/plain",
  sizeBytes: 10,
}
function uploadingState() {
  return { composerDraftsByScope: { [scope]: { document: composerDocument([]), attachments: [{ ...candidate,
    taskId: "task", status: "uploading" as const, bytesUploaded: 0, progress: null }] } } }
}
beforeEach(() => {
  resetDesktopSessionStore()
  vi.unstubAllGlobals()
})
it("does not revive a cancelled or removed attachment when an old upload finishes, and keeps text", () => {
  const pending = setDraftText(uploadingState(), scope, "正文草稿")
  const cancelled = applyUploadEvent(pending, scope, {
    type: "cancelled",
    draftId: "draft",
    taskId: "task",
  })
  const success = {
    type: "success" as const,
    draftId: "draft",
    taskId: "task",
    assetId: "asset",
    displayName: "notes.txt",
    mediaType: "text/plain",
    sizeBytes: 10,
  }
  expect(applyUploadEvent(cancelled, scope, success)).toBe(cancelled)
  const removed = removeDraftAttachment(cancelled, scope, "draft")
  expect(applyUploadEvent(removed, scope, success)).toBe(removed)
  expect(selectDraftText(removed, scope)).toBe("正文草稿")
})
it("does not downgrade a ready attachment when cancellation replies late", () => {
  const pending = uploadingState()
  const ready = applyUploadEvent(pending, scope, {
    type: "success",
    draftId: "draft",
    taskId: "task",
    assetId: "asset",
    displayName: "notes.txt",
    mediaType: "text/plain",
    sizeBytes: 10,
  })
  expect(
    applyUploadEvent(ready, scope, { type: "cancelled", draftId: "draft", taskId: "task" })
  ).toBe(ready)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.querySelectorAll('input[type="file"]').forEach(input => input.remove()) })
function choose(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", { configurable: true, value: files })
  input.dispatchEvent(new Event("change"))
}
it("stops retrying a restored source without using a replacement credential or clearing text", async () => {
  const { uploadDraft } = attachmentConnectionFixture()
  useDesktopSessionStore.setState({ composerDraftsByScope: { [scope]: {
    document: { version: 1, items: [{ type: "text", text: "正文草稿" }] }, attachments: [{ ...candidate,
      taskId: "old", status: "failed", bytesUploaded: 0, progress: null,
      error: { code: "network", message: "失败", retryable: true } }],
  } } })
  await useDesktopSessionStore.getState().retryAttachment(scope, "draft")
  expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]!.attachments[0]?.error).toMatchObject({ retryable: false })
  expect(uploadDraft).not.toHaveBeenCalled()
  expect(selectDraftText(useDesktopSessionStore.getState(), scope)).toBe("正文草稿")
})
it("keeps browser file preparation with its migrated draft", async () => {
  const { uploadDraft } = attachmentConnectionFixture()
  useDesktopSessionStore.setState({ attachmentSupport: { interactionEnabled: true } as never })
  useDesktopSessionStore.getState().setComposerDraftText(scope, "正文草稿")
  const pending = useDesktopSessionStore.getState().pickAttachmentFiles(scope)
  expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]?.attachmentPreparation?.pending).toHaveLength(1)
  useDesktopSessionStore.getState().migrateComposerDraft(scope, "session:b")
  choose(document.querySelector('input[type="file"]')!, [new File(["x"], "a.txt", { type: "text/plain" })])
  await pending
  expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]).toBeUndefined()
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:b"]).toMatchObject({
    attachmentPreparation: { pending: [] }, attachments: [{ status: "ready" }],
  })
  expect(uploadDraft).toHaveBeenCalledOnce()
  expect(selectDraftText(useDesktopSessionStore.getState(), "session:b")).toBe("正文草稿")
})
it("does not recreate a discarded draft after the browser picker returns", async () => {
  const { uploadDraft } = attachmentConnectionFixture()
  useDesktopSessionStore.setState({ attachmentSupport: { interactionEnabled: true } as never })
  const pending = useDesktopSessionStore.getState().pickAttachmentFiles(scope)
  useDesktopSessionStore.getState().resetComposerDraft(scope)
  choose(document.querySelector('input[type="file"]')!, [new File(["x"], "a.txt", { type: "text/plain" })])
  await pending
  expect(useDesktopSessionStore.getState().composerDraftsByScope[scope]).toBeUndefined()
  expect(uploadDraft).not.toHaveBeenCalled()
})
it("redacts upload and status failures in their original migrated draft", async () => {
  const { uploadDraft, draftStatus } = attachmentConnectionFixture()
  const uploading = Promise.withResolvers<never>()
  uploadDraft.mockImplementation(() => uploading.promise)
  draftStatus.mockRejectedValue(new Error("Authorization: Bearer secret C:\private\a.txt"))
  useDesktopSessionStore.setState({ attachmentSupport: { interactionEnabled: true } as never })
  const pending = useDesktopSessionStore.getState().addClipboardAttachment(scope, {
    bytes: new ArrayBuffer(1), displayName: "a.txt", mediaType: "text/plain",
  })
  useDesktopSessionStore.getState().migrateComposerDraft(scope, "session:b")
  uploading.reject(new Error("private path"))
  await pending
  const draft = useDesktopSessionStore.getState().composerDraftsByScope["session:b"]?.attachments[0]
  expect(draft).toMatchObject({ status: "failed", error: { retryable: true } })
  expect(JSON.stringify(draft)).not.toMatch(/secret|private|Authorization/)
})
it("finishes concurrent browser pick preparations independently after migration", async () => {
  attachmentConnectionFixture()
  useDesktopSessionStore.setState({ attachmentSupport: { interactionEnabled: true } as never })
  const a = useDesktopSessionStore.getState().pickAttachmentFiles(scope)
  const b = useDesktopSessionStore.getState().pickAttachmentFiles(scope)
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]')
  useDesktopSessionStore.getState().migrateComposerDraft(scope, "session:b")
  inputs[0]!.dispatchEvent(new Event("cancel"))
  await a
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:b"]?.attachmentPreparation?.pending).toHaveLength(1)
  choose(inputs[1]!, [])
  await b
  expect(useDesktopSessionStore.getState().composerDraftsByScope["session:b"]?.attachmentPreparation?.pending).toHaveLength(0)
})
