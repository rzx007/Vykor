import { VykorApiError } from "@rzx/client"
import type { DesktopAttachmentDraft, DesktopAttachmentError } from "@shared/attachment-types"
import type { SidebarConnection } from "./sidebar-query"

type DraftRead = { connection: SidebarConnection; signal: AbortSignal }
const draftReads = new Map<string, DraftRead & { isCurrent(): boolean; release(): void }>()

/** A draft can only be read through the credential that uploaded it. Never use a replacement connection. */
export function getDraftAttachmentRead(draftId: string): DraftRead | undefined {
  const read = draftReads.get(draftId)
  return read && !read.signal.aborted && read.isCurrent() ? read : undefined
}

/** Acceptance releases local draft resources only; the daemon retains the message attachment. */
export function releaseSubmittedAttachmentDrafts(
  before: readonly DesktopAttachmentDraft[],
  remaining: readonly DesktopAttachmentDraft[]
): void {
  const retained = new Set(remaining.map(draft => draft.draftId))
  for (const draft of before) {
    if (!retained.has(draft.draftId)) draftReads.get(draft.draftId)?.release()
  }
}

export const expiredAttachmentSource: DesktopAttachmentError = {
  code: "attachment_source_expired",
  message: "附件来源已失效，请移除后重新添加。",
  retryable: false,
}
const uncertainUpload: DesktopAttachmentError = {
  code: "attachment_upload_unconfirmed",
  message: "上传结果待核对，请重试核对；正文草稿已保留。",
  retryable: true,
}

/** Only in-memory bytes and request cancellation live here. Durable drafts retain metadata only. */
export function createAttachmentUploads(
  find: (draftId: string) => DesktopAttachmentDraft | undefined,
  update: (
    draftId: string,
    taskId: string,
    change: (draft: DesktopAttachmentDraft) => DesktopAttachmentDraft
  ) => void
) {
  const tasks = new Map<
    string,
    {
      connection: SidebarConnection
      file?: Blob
      abort: AbortController
      taskId: string
      detach(): void
    }
  >()
  const change = (
    draftId: string,
    taskId: string,
    fn: (draft: DesktopAttachmentDraft) => DesktopAttachmentDraft
  ) => {
    if (find(draftId)?.taskId === taskId) update(draftId, taskId, fn)
  }
  function forget(draftId: string) {
    const task = tasks.get(draftId)
    if (!task) return
    task.abort.abort()
    task.detach()
    task.file = undefined
    tasks.delete(draftId)
    draftReads.delete(draftId)
  }
  function failed(draftId: string, taskId: string, error = uncertainUpload) {
    change(draftId, taskId, (draft) =>
      draft.status === "cancelled" ? draft : { ...draft, status: "failed", error }
    )
  }
  function success(
    draftId: string,
    taskId: string,
    asset: Awaited<ReturnType<SidebarConnection["attachments"]["uploadDraft"]>>
  ) {
    const task = tasks.get(draftId)
    if (!task || task.abort.signal.aborted || task.connection.signal.aborted) return
    if (asset.status !== "ready" || typeof asset.sizeBytes !== "number" || !asset.mediaType) {
      failed(draftId, taskId)
      return
    }
    const sizeBytes = asset.sizeBytes
    change(draftId, taskId, (draft) =>
      draft.status !== "uploading"
        ? draft
        : {
            ...draft,
            status: "ready",
            assetId: asset.id,
            displayName: asset.displayName,
            mediaType: asset.mediaType,
            sizeBytes,
            bytesUploaded: sizeBytes,
            progress: 1,
            error: undefined,
          }
    )
    task.file = undefined
  }
  async function reconcile(draftId: string, taskId: string): Promise<"retry" | "stop"> {
    const task = tasks.get(draftId)
    if (!task || task.abort.signal.aborted || task.connection.signal.aborted) return "stop"
    try {
      const result = await task.connection.attachments.draftStatus(
        { draftID: draftId },
        { signal: task.abort.signal }
      )
      if (
        task.abort.signal.aborted ||
        task.connection.signal.aborted ||
        find(draftId)?.taskId !== taskId
      )
        return "stop"
      if (result.status === "ready") {
        success(draftId, taskId, result.asset)
        return "stop"
      }
      if (result.status === "discarded") {
        change(draftId, taskId, (draft) => ({ ...draft, status: "cancelled", error: undefined }))
        forget(draftId)
        return "stop"
      }
      if (result.status === "unknown" || result.status === "failed") return "retry"
    } catch {
      // A failed status request is not evidence that the upload failed.
    }
    failed(draftId, taskId)
    return "stop"
  }
  async function upload(draftId: string): Promise<void> {
    const task = tasks.get(draftId)
    const draft = find(draftId)
    if (
      !task ||
      !draft ||
      !task.file ||
      task.abort.signal.aborted ||
      task.connection.signal.aborted
    )
      return
    const taskId = task.taskId
    try {
      const asset = await task.connection.attachments.uploadDraft(
        {
          draftID: draftId,
          displayName: draft.displayName,
          mediaType: draft.declaredMediaType,
          body: task.file,
        },
        { signal: task.abort.signal }
      )
      success(draftId, taskId, asset)
      if (asset.status !== "ready") failed(draftId, taskId)
    } catch (error) {
      if (
        task.abort.signal.aborted ||
        task.connection.signal.aborted ||
        find(draftId)?.taskId !== taskId
      )
        return
      if (error instanceof VykorApiError && error.status === 400 && error.message.startsWith("attachment_document_invalid:")) {
        failed(draftId, taskId, {
          code: "attachment_document_invalid",
          message: "文档校验未通过，请另存后重新添加。",
          retryable: false,
        })
        forget(draftId)
        return
      }
      if ((await reconcile(draftId, taskId)) === "retry") failed(draftId, taskId)
    }
  }
  return {
    async add(
      connection: SidebarConnection,
      file: Blob,
      displayName: string,
      add: (draft: DesktopAttachmentDraft) => void,
      pastedText?: string
    ) {
      if (connection.signal.aborted) return
      const draftId = crypto.randomUUID()
      const taskId = crypto.randomUUID()
      const abort = new AbortController()
      const expire = () => {
        failed(draftId, tasks.get(draftId)?.taskId ?? taskId, expiredAttachmentSource)
        forget(draftId)
      }
      connection.signal.addEventListener("abort", expire, { once: true })
      tasks.set(draftId, {
        connection,
        file,
        abort,
        taskId,
        detach: () => connection.signal.removeEventListener("abort", expire),
      })
      draftReads.set(draftId, {
        connection,
        signal: AbortSignal.any([connection.signal, abort.signal]),
        isCurrent: () =>
          find(draftId)?.taskId === tasks.get(draftId)?.taskId && find(draftId)?.status === "ready",
        release: () => forget(draftId),
      })
      add({
        draftId,
        taskId,
        displayName,
        declaredMediaType: file.type || "application/octet-stream",
        sizeBytes: file.size,
        status: "uploading",
        bytesUploaded: 0,
        progress: null,
        ...(pastedText !== undefined ? { pastedText } : {}),
      })
      await upload(draftId)
    },
    async retry(draftId: string) {
      const draft = find(draftId)
      if (!draft || draft.status !== "failed" || !draft.error?.retryable) return
      const task = tasks.get(draftId)
      if (!task || !task.file || task.connection.signal.aborted) {
        failed(draftId, draft.taskId, expiredAttachmentSource)
        return
      }
      const taskId = crypto.randomUUID()
      task.taskId = taskId
      update(draftId, draft.taskId, (current) => ({
        ...current,
        taskId,
        status: "uploading",
        progress: null,
        error: undefined,
      }))
      if ((await reconcile(draftId, taskId)) === "retry") await upload(draftId)
    },
    async discard(draft: DesktopAttachmentDraft) {
      const task = tasks.get(draft.draftId)
      forget(draft.draftId)
      if (!task || task.connection.signal.aborted) return
      try {
        await task.connection.attachments.discardDraft(
          { draftID: draft.draftId },
          { signal: task.connection.signal }
        )
      } catch {
        // Removing a card stays final even when daemon cleanup is unavailable.
      }
    },
  }
}

export function pickBrowserAttachmentFiles(imagesOnly = false): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input")
    input.type = "file"
    input.multiple = true
    input.hidden = true
    if (imagesOnly) input.accept = "image/*"
    const finish = (files: File[]) => {
      input.remove()
      resolve(files)
    }
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])), { once: true })
    input.addEventListener("cancel", () => finish([]), { once: true })
    document.body.append(input)
    try {
      input.click()
    } catch (error) {
      input.remove()
      reject(error)
    }
  })
}
