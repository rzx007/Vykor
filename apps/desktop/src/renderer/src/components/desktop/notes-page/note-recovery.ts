import { recoveryRecord, trackBusinessDataTask } from "@renderer/lib/business-data"
import { noteRecoverySchema } from "@shared/business-data-schema"
export const NOTE_SELECTED_STORAGE_KEY = "vykor.desktop.notes-selected-id-v1"
export interface NoteRecoveryDraft {
  draftId: string
  noteId: string | null
  baseRevision: number | null
  content: string
  updatedAt: number
}
export interface NoteRecoveryPort {
  write(draft: NoteRecoveryDraft): Promise<void> | void
  remove(draftId: string): Promise<void> | void
}
function record(scope: "main" | "quick") {
  return recoveryRecord({ kind: scope === "main" ? "notes" : "quick-notes" })
}
export async function readRecoveryDrafts(
  scope: "main" | "quick" = "main"
): Promise<NoteRecoveryDraft[]> {
  const saved = await record(scope).read()
  if (!saved) return []
  const parsed = noteRecoverySchema.safeParse(saved.value)
  if (!parsed.success) throw new Error("business-data notes read INVALID_VALUE")
  return parsed.data.drafts
}
export function writeRecoveryDraft(
  draft: NoteRecoveryDraft,
  scope: "main" | "quick" = "main"
): Promise<void> {
  return trackBusinessDataTask(
    `notes:${scope}`,
    (async () => {
      await record(scope).update((value) => {
        const drafts = new Map(
          noteRecoverySchema
            .parse(value ?? { version: 1, drafts: [] })
            .drafts.map((item) => [item.draftId, item])
        )
        drafts.set(draft.draftId, draft)
        return { version: 1, drafts: [...drafts.values()] }
      })
    })()
  )
}
export function removeRecoveryDraft(
  draftId: string,
  scope: "main" | "quick" = "main"
): Promise<void> {
  return trackBusinessDataTask(
    `notes:${scope}`,
    (async () => {
      await record(scope).update((value) => ({
        version: 1,
        drafts: noteRecoverySchema
          .parse(value ?? { version: 1, drafts: [] })
          .drafts.filter((draft) => draft.draftId !== draftId),
      }))
    })()
  )
}
export function createNoteRecoveryPort(
  scope: "main" | "quick" = "main"
): NoteRecoveryPort {
  return {
    write: (draft) => writeRecoveryDraft(draft, scope),
    remove: (id) => removeRecoveryDraft(id, scope),
  }
}
export function readSelectedNoteId(storage: Storage = window.localStorage): string | null {
  try {
    return nonemptyString(storage.getItem(NOTE_SELECTED_STORAGE_KEY))
  } catch {
    return null
  }
}

export function writeSelectedNoteId(storage: Storage, noteId: string | null): void {
  try {
    if (noteId) storage.setItem(NOTE_SELECTED_STORAGE_KEY, noteId)
    else storage.removeItem(NOTE_SELECTED_STORAGE_KEY)
  } catch {
    // Selection persistence is optional UI state.
  }
}

function nonemptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}
