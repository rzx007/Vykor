import { describe, expect, it } from "vitest"

import type {
  DesktopAttachmentDraft,
  DesktopAttachmentUploadEvent,
} from "@shared/attachment-types"
import {
  NEW_CONVERSATION_SCOPE,
  applyUploadEvent,
  emptyComposerDraftState,
  findUploadEventScope,
  migrateComposerScope,
  removeDraftAttachment,
  resetComposerScope,
  selectDraftAttachments,
  selectDraftDocument,
  selectDraftText,
  sessionComposerScope,
  setDraftDocument,
  setDraftText,
} from "./composer-draft-state"
import { composerDocument } from "./composer-document"

const candidateA: DesktopAttachmentDraft = {
  draftId: "draft-a",
  displayName: "a.png",
  declaredMediaType: "image/png",
  sizeBytes: 10,
  taskId: "task-a", status: "uploading", bytesUploaded: 0, progress: null,
}

const candidateB: DesktopAttachmentDraft = {
  draftId: "draft-b",
  displayName: "b.pdf",
  declaredMediaType: "application/pdf",
  sizeBytes: 20,
  taskId: "task-b", status: "uploading", bytesUploaded: 0, progress: null,
}

function draftState(scope: string, attachments: DesktopAttachmentDraft[]) {
  return { composerDraftsByScope: { [scope]: { document: composerDocument([]), attachments } } }
}

describe("composer draft state", () => {
  it("stores the structured document and derives its text without flattening it", () => {
    const document = composerDocument([
      { type: "text", text: "使用 " },
      {
        type: "skill",
        name: "writing-plans",
        path: "D:/skills/plan/SKILL.md",
        displayName: "Writing Plans",
      },
    ])
    const state = setDraftDocument(emptyComposerDraftState(), "session:a", document)

    expect(selectDraftDocument(state, "session:a")).toEqual(document)
    expect(selectDraftText(state, "session:a")).toBe("使用 $writing-plans")
  })
  it("applies ready metadata only when scope, draft id, and current task id match", () => {
    const uploading = draftState("session:a", [{ ...candidateA, taskId: "task-new" }])
    const lateFailure: DesktopAttachmentUploadEvent = {
      draftId: candidateA.draftId,
      taskId: "task-old",
      type: "failed",
      error: { code: "network", message: "late", retryable: true },
    }

    expect(applyUploadEvent(uploading, "session:a", lateFailure)).toBe(uploading)

    const ready = applyUploadEvent(uploading, "session:a", {
      draftId: candidateA.draftId,
      taskId: "task-new",
      type: "success",
      assetId: "asset-a",
      displayName: "safe-a.png",
      mediaType: "image/png",
      sizeBytes: 12,
    })
    expect(selectDraftAttachments(ready, "session:a")[0]).toMatchObject({
      status: "ready",
      assetId: "asset-a",
      displayName: "safe-a.png",
      mediaType: "image/png",
      sizeBytes: 12,
      bytesUploaded: 12,
      progress: 1,
    })
  })

  it("keeps order while removing one item and resetting only the requested scope", () => {
    const initial = { composerDraftsByScope: {
      ...draftState("session:a", [candidateA, candidateB]).composerDraftsByScope,
      ...draftState("session:b", [candidateB]).composerDraftsByScope,
    } }
    const removed = removeDraftAttachment(initial, "session:a", candidateA.draftId)
    const reset = resetComposerScope(removed, "session:a")

    expect(selectDraftAttachments(removed, "session:a").map((item) => item.draftId)).toEqual([
      candidateB.draftId,
    ])
    expect(selectDraftAttachments(reset, "session:a")).toEqual([])
    expect(selectDraftAttachments(reset, "session:b")).toHaveLength(1)
  })

  it("migrates a new-conversation draft atomically to a session scope", () => {
    const initial = setDraftText(
      draftState(NEW_CONVERSATION_SCOPE, [candidateA]),
      NEW_CONVERSATION_SCOPE,
      "第一条"
    )
    const target = sessionComposerScope("session-1")
    const migrated = migrateComposerScope(initial, NEW_CONVERSATION_SCOPE, target)

    expect(selectDraftText(migrated, NEW_CONVERSATION_SCOPE)).toBe("")
    expect(selectDraftAttachments(migrated, NEW_CONVERSATION_SCOPE)).toEqual([])
    expect(selectDraftText(migrated, target)).toBe("第一条")
    expect(selectDraftAttachments(migrated, target)).toHaveLength(1)
  })

  it("finds the owning scope only for the current task", () => {
    const state = draftState("session:a", [candidateA])

    expect(findUploadEventScope(state, candidateA.draftId, "task-a")).toBe("session:a")
    expect(findUploadEventScope(state, candidateA.draftId, "task-old")).toBeNull()
  })
})
