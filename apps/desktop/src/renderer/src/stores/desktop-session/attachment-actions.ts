import { officeFormat } from "@vykor/protocol"
import type {
  DesktopAttachmentDraft,
  DesktopAttachmentUploadEvent,
  UploadDesktopAttachmentMemoryInput,
} from "@shared/attachment-types"
import {
  applyUploadEvent,
  expandPastedTextAttachment,
  findUploadEventScope,
  migrateComposerScope,
  removeDraftAttachment,
  resetComposerScope,
  selectDraftAttachments,
  selectDraftDocument,
  setDraftDocument,
  setDraftText,
} from "./composer-draft-state"
import type { AttachmentActions, DesktopStoreContext } from "./types"
import { emptyComposerDocument, composerDocument, type ComposerDocument } from "./composer-document"
import { createAttachmentUploads, pickBrowserAttachmentFiles } from "./attachment-upload"
import { sidebarQuery } from "./sidebar-query"

const MEBIBYTE = 1024 * 1024
const MAX_DOCUMENT_BYTES = 64 * MEBIBYTE

function fileLimitMessage(bytes: number): string {
  const size = bytes % MEBIBYTE === 0 ? `${bytes / MEBIBYTE} MB` : `${bytes} B`
  return `单个文件超过 ${size} 上限，请压缩或拆分。`
}

export function createAttachmentActions(context: DesktopStoreContext): AttachmentActions {
  const { get, set } = context
  const uploads = createAttachmentUploads(
    (draftId) =>
      Object.values(get().composerDraftsByScope)
        .flatMap((draft) => draft.attachments)
        .find((item) => item.draftId === draftId),
    (draftId, taskId, change) =>
      set((state) => {
        const scope = findUploadEventScope(state, draftId, taskId)
        if (!scope) return state
        const draft = state.composerDraftsByScope[scope]!
        return {
          composerDraftsByScope: {
            ...state.composerDraftsByScope,
            [scope]: {
              ...draft,
              attachments: draft.attachments.map((item) =>
                item.draftId === draftId ? change(item) : item
              ),
            },
          },
        }
      })
  )
  const addFiles = async (scope: string, files: readonly File[]) => {
    const connection = sidebarQuery.connection
    if (!get().attachmentSupport?.interactionEnabled || !connection || connection.signal.aborted)
      return
    if (!withinLimits(scope, files)) return
    await Promise.all(
      files.map((file) =>
        uploads.add(connection, file, file.name || "粘贴图片", (draft) => addDraft(scope, draft))
      )
    )
  }
  function addDraft(scope: string, attachment: DesktopAttachmentDraft) {
    set((state) => {
      const draft = state.composerDraftsByScope[scope] ?? {
        document: emptyComposerDocument,
        attachments: [],
      }
      return {
        composerDraftsByScope: {
          ...state.composerDraftsByScope,
          [scope]: { ...draft, attachments: [...draft.attachments, attachment] },
        },
      }
    })
  }
  function withinLimits(scope: string, files: readonly (Blob & { name?: string })[]): boolean {
    const limits = get().attachmentSupport?.limits
    const current = selectDraftAttachments(get(), scope)
    const maxBytes = limits?.maxBytesPerFile ?? Infinity
    const documentLimit = Math.min(maxBytes, MAX_DOCUMENT_BYTES)
    const oversizedDocument = files.some(({ name, size }) =>
      name && (officeFormat(name) || /\.pdf$/i.test(name)) && size > documentLimit
    )
    const exceeded = oversizedDocument ? documentLimit : files.some((file) => file.size > maxBytes) ? maxBytes : null
    const withinPromptLimit = !limits || (
      current.length + files.length <= limits.maxFilesPerPrompt &&
      current.reduce((sum, file) => sum + file.sizeBytes, 0) +
        files.reduce((sum, file) => sum + file.size, 0) <= limits.maxBytesPerPrompt
    )
    if (exceeded === null && withinPromptLimit) {
      set((state) => {
        const draft = state.composerDraftsByScope[scope]
        if (!draft?.attachmentPreparation?.error) return state
        return {
          composerDraftsByScope: {
            ...state.composerDraftsByScope,
            [scope]: {
              ...draft,
              attachmentPreparation: { ...draft.attachmentPreparation, error: null },
            },
          },
        }
      })
      return true
    }
    set((state) => {
      const draft = state.composerDraftsByScope[scope] ?? {
        document: emptyComposerDocument,
        attachments: [],
      }
      return {
        composerDraftsByScope: {
          ...state.composerDraftsByScope,
          [scope]: {
            ...draft,
            attachmentPreparation: {
              pending: draft.attachmentPreparation?.pending ?? [],
              error: exceeded === null
                ? "附件超过当前聊天的数量或大小限制。"
                : fileLimitMessage(exceeded),
            },
          },
        },
      }
    })
    return false
  }
  const uploadClipboardAttachment = async (
    scope: string,
    input: Omit<UploadDesktopAttachmentMemoryInput, "draftId" | "taskId">,
    pastedText?: string
  ) => {
    const connection = sidebarQuery.connection
    if (!get().attachmentSupport?.interactionEnabled || !connection || connection.signal.aborted)
      return
    const file = new Blob([input.bytes], { type: input.mediaType })
    if (!withinLimits(scope, [file])) return
    await uploads.add(
      connection,
      file,
      input.displayName,
      (draft) => addDraft(scope, draft),
      pastedText
    )
  }
  // Preparation follows its original draft through new-session creation. A removed draft stays removed.
  const prepare = async (scope: string, imagesOnly: boolean) => {
    const connection = sidebarQuery.connection
    if (!get().attachmentSupport?.interactionEnabled || !connection || connection.signal.aborted)
      return
    const id = crypto.randomUUID()
    const currentScope = () =>
      Object.entries(get().composerDraftsByScope).find(([, draft]) =>
        draft.attachmentPreparation?.pending.includes(id)
      )?.[0]
    set((state) => {
      const draft = state.composerDraftsByScope[scope] ?? {
        document: emptyComposerDocument,
        attachments: [],
      }
      return {
        composerDraftsByScope: {
          ...state.composerDraftsByScope,
          [scope]: {
            ...draft,
            attachmentPreparation: {
              pending: [...(draft.attachmentPreparation?.pending ?? []), id],
              error: null,
            },
          },
        },
      }
    })
    let error: string | null = null
    try {
      const files = await pickBrowserAttachmentFiles(imagesOnly)
      const targetScope = currentScope()
      if (targetScope && sidebarQuery.connection === connection && !connection.signal.aborted)
        await addFiles(targetScope, files)
    } catch {
      error = "添加或读取附件失败，请重新添加。正文草稿已保留。"
    } finally {
      const targetScope = currentScope()
      if (targetScope)
        set((state) => {
          const draft = state.composerDraftsByScope[targetScope]!
          return {
            composerDraftsByScope: {
              ...state.composerDraftsByScope,
              [targetScope]: {
                ...draft,
                attachmentPreparation: {
                  pending: (draft.attachmentPreparation?.pending ?? []).filter(
                    (value) => value !== id
                  ),
                  error: error ?? draft.attachmentPreparation?.error ?? null,
                },
              },
            },
          }
        })
    }
  }
  return {
    async addImageFeedback(scope, input) {
      const support = get().attachmentSupport
      if (!support?.interactionEnabled) throw new Error("当前聊天暂不支持图片附件")
      if (!input.text.trim()) throw new Error("请先填写批注意见")
      const hasOriginal =
        input.originalAssetId &&
        selectDraftAttachments(get(), scope).some((a) => a.assetId === input.originalAssetId)
      const uploads = hasOriginal ? [input.marked] : [input.original, input.marked]
      const existing = selectDraftAttachments(get(), scope)
      if (
        support.limits &&
        (existing.length + uploads.length > support.limits.maxFilesPerPrompt ||
          uploads.some((file) => file.bytes.byteLength > support.limits!.maxBytesPerFile) ||
          existing.reduce((sum, a) => sum + a.sizeBytes, 0) +
            uploads.reduce((sum, file) => sum + file.bytes.byteLength, 0) >
            support.limits.maxBytesPerPrompt)
      ) {
        throw new Error("图片批注超过当前聊天的附件数量或大小限制")
      }
      set((state) =>
        setDraftDocument(
          state,
          scope,
          composerDocument([
            ...selectDraftDocument(state, scope).items,
            {
              type: "text",
              text: (selectDraftDocument(state, scope).items.length ? "\n\n" : "") + input.text,
            },
          ])
        )
      )
      // 在首次 await 前添加全部候选，已有的草稿迁移和上传事件路由负责后续结果。
      await Promise.all(uploads.map((file) => get().addClipboardAttachment(scope, file)))
    },
    setComposerDraftText(scope, text) {
      set((state) => setDraftText(state, scope, text))
    },

    setComposerDraftDocument(scope: string, document: ComposerDocument) {
      set((state) => setDraftDocument(state, scope, document))
    },

    pickAttachmentFiles: (scope) => prepare(scope, false),
    pickAttachmentImages: (scope) => prepare(scope, true),
    addDroppedAttachments: addFiles,
    addClipboardFiles: addFiles,
    addClipboardAttachment: uploadClipboardAttachment,
    addPastedTextAttachment(scope, text) {
      return uploadClipboardAttachment(
        scope,
        {
          bytes: new TextEncoder().encode(text).buffer as ArrayBuffer,
          displayName: "pasted-text.txt",
          mediaType: "text/plain",
        },
        text
      )
    },
    async showPastedTextAttachment(scope, draftId) {
      const attachment = selectDraftAttachments(get(), scope).find(
        (item) => item.draftId === draftId
      )
      if (attachment?.pastedText === undefined) return
      set((state) => expandPastedTextAttachment(state, scope, draftId))
      await uploads.discard(attachment)
    },
    async cancelAttachment(scope, draftId) {
      const attachment = selectDraftAttachments(get(), scope).find(
        (item) => item.draftId === draftId
      )
      if (!attachment || attachment.status !== "uploading") return
      set((state) =>
        applyUploadEvent(state, scope, { type: "cancelled", draftId, taskId: attachment.taskId })
      )
      await uploads.discard(attachment)
    },
    async retryAttachment(scope, draftId) {
      if (!selectDraftAttachments(get(), scope).some((item) => item.draftId === draftId)) return
      await uploads.retry(draftId)
    },
    async removeAttachment(scope, draftId) {
      const attachment = selectDraftAttachments(get(), scope).find(
        (item) => item.draftId === draftId
      )
      if (!attachment) return
      set((state) => removeDraftAttachment(state, scope, draftId))
      await uploads.discard(attachment)
    },
    migrateComposerDraft(fromScope, toScope) {
      set((state) => migrateComposerScope(state, fromScope, toScope))
    },
    resetComposerDraft(scope) {
      const attachments = selectDraftAttachments(get(), scope)
      set((state) => resetComposerScope(state, scope))
      for (const attachment of attachments) void uploads.discard(attachment)
    },
    applyAttachmentUploadEvent(event: DesktopAttachmentUploadEvent) {
      set((state) => {
        const scope = findUploadEventScope(state, event.draftId, event.taskId)
        return scope ? applyUploadEvent(state, scope, event) : state
      })
    },
  }
}
