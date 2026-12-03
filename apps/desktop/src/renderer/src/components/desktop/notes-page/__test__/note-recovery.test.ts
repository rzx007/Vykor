import { businessDataFixture, resetBusinessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createNoteRecoveryPort, readRecoveryDrafts, readSelectedNoteId, removeRecoveryDraft,
  writeRecoveryDraft, writeSelectedNoteId, type NoteRecoveryDraft,
} from "../note-recovery"

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key)
    },
    setItem: (key, value) => {
      values.set(key, value)
    },
  }
}

describe("note recovery", () => {
  beforeEach(() => {
    resetBusinessDataFixture()
    vi.stubGlobal("window", { desktop: { businessData: businessDataFixture } })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("keeps the main and quick-window drafts for the same note independent", async () => {
    const main = createNoteRecoveryPort()
    const quick = createNoteRecoveryPort("quick")
    const original = {
      draftId: "same-note",
      noteId: "same-note",
      baseRevision: 1,
      content: "main text",
      updatedAt: 1,
    }
    await main.write(original)
    await quick.write({ ...original, content: "quick text" })
    expect((await readRecoveryDrafts())[0]?.content).toBe("main text")
    expect((await readRecoveryDrafts("quick"))[0]?.content).toBe("quick text")
    await main.remove(original.draftId)
    expect((await readRecoveryDrafts("quick"))[0]?.content).toBe("quick text")
  })

  it("keeps drafts separately and removes only the confirmed draft", async () => {
    const draftA: NoteRecoveryDraft = {
      draftId: "a",
      noteId: "n1",
      baseRevision: 1,
      content: "one",
      updatedAt: 1,
    }
    const draftB: NoteRecoveryDraft = {
      draftId: "b",
      noteId: null,
      baseRevision: null,
      content: "two",
      updatedAt: 2,
    }
    await writeRecoveryDraft(draftA)
    await writeRecoveryDraft(draftB)
    expect(await readRecoveryDrafts()).toEqual([draftA, draftB])
    await removeRecoveryDraft("a")
    expect(await readRecoveryDrafts()).toEqual([draftB])
  })

  it("reports invalid saved values without replacing the record", async () => {
    vi.spyOn(businessDataFixture, "read").mockResolvedValue({
      version: 1, revision: 1, value: { version: 1, drafts: [{ draftId: "", content: 42 }] },
    })
    const write = vi.spyOn(businessDataFixture, "write")
    await expect(readRecoveryDrafts()).rejects.toThrow(/INVALID_VALUE/)
    expect(write).not.toHaveBeenCalled()
  })

  it("persists only a nonempty selected note id", async () => {
    const storage = memoryStorage()
    writeSelectedNoteId(storage, "n1")
    expect(readSelectedNoteId(storage)).toBe("n1")
    writeSelectedNoteId(storage, null)
    expect(readSelectedNoteId(storage)).toBeNull()
  })
})
