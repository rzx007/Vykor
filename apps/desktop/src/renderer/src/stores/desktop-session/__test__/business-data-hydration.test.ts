// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import {
  businessDataFixture,
  businessDataSnapshot,
} from "@renderer/lib/__test__/business-data-fixture"
import {
  importOtherLegacyBusinessData,
  flushRendererBusinessData,
  recoveryRecord,
} from "@renderer/lib/business-data"
import type { DesktopDaemonStatus } from "@shared/session-types"
import { attachDesktopDaemonStatusEvents } from "../bootstrap-actions"
import { useDesktopSessionStore } from "../store"
import { resetDesktopSessionStore, refreshedBootstrap, sidebarFixture } from "../store-test-fixtures"
import { readComposerRecovery } from "../composer-recovery"
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const draft = (text: string) => ({
  document: { version: 1, items: [{ type: "text", text }] },
  attachments: [],
})
it("serializes legacy import and subsequent draft writes with the imported revision", async () => {
  resetDesktopSessionStore()
  const record = recoveryRecord({ kind: "composer" })
  const importLegacy = businessDataFixture.importLegacy.bind(businessDataFixture)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const importSpy = vi.spyOn(businessDataFixture, "importLegacy").mockImplementationOnce(async (...args) => {
    await gate
    return await importLegacy(...args)
  })
  const write = vi.spyOn(businessDataFixture, "write")
  const legacy = { version: 1, drafts: { "session:old": draft("old draft") }, submissions: [] }
  const importing = record.importLegacy(JSON.stringify(legacy), legacy)
  await vi.waitFor(() => expect(importSpy).toHaveBeenCalledOnce())
  const saving = record.update(current => ({
    ...current as typeof legacy,
    drafts: { ...(current as typeof legacy).drafts, "new-conversation": draft("new edit") },
  }))
  expect(write).not.toHaveBeenCalled()
  release()
  await Promise.all([importing, saving])
  expect(write).toHaveBeenCalledWith({ kind: "composer" }, expect.objectContaining({ drafts: {
    "session:old": draft("old draft"), "new-conversation": draft("new edit"),
  } }), 1)
})

it("does not write empty state during hydration or replace a newer edit with the old read", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  let release!: (value: unknown) => void
  const write = vi.spyOn(businessDataFixture, "write")
  vi.spyOn(businessDataFixture, "read").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve as never
      })
  )
  vi.stubGlobal("window", {
    desktop: {
      businessData: businessDataFixture,
      sessions: {
        ...sidebarFixture(),
        bootstrap: async () => refreshedBootstrap,
        daemonStatus: async () => ({ phase: "ready" }),
      },
    },
  })
  const starting = useDesktopSessionStore.getState().initialize()
  await vi.waitFor(() => expect(release).toBeTypeOf("function"))
  useDesktopSessionStore.getState().setComposerDraftText("new-conversation", "new edit")
  await expect(flushRendererBusinessData()).rejects.toThrow(/加载/)
  expect(write).not.toHaveBeenCalled()
  release({
    version: 1,
    revision: 1,
    value: {
      version: 1,
      drafts: { "new-conversation": draft("old edit"), "session:s": draft("keep") },
      submissions: [],
    },
  })
  await starting
  await vi.waitFor(() => expect(useDesktopSessionStore.getState().composerRecoveryReady).toBe(true))
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["new-conversation"]?.document.items
  ).toEqual([{ type: "text", text: "new edit" }])
  expect(
    useDesktopSessionStore.getState().composerDraftsByScope["session:s"]?.document.items
  ).toEqual([{ type: "text", text: "keep" }])
})
it("keeps old drafts and pending submissions importable when the upgrade starts offline", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  const source = {
    version: 1,
    drafts: { "session:old": draft("old draft") },
    submissions: [{
      id: "old-input",
      sessionId: "old",
      items: [{ type: "text", text: "check earlier send" }],
      attachments: [],
      createdAt: 1,
      placement: "transcript",
    }],
  }
  localStorage.setItem("vykor.desktop.composer-recovery.v1", JSON.stringify(source))
  const classify = vi.spyOn(businessDataFixture, "classifySessions")
    .mockRejectedValueOnce(new Error("daemon offline"))
  let daemonStatusChanged!: (status: DesktopDaemonStatus) => void
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: {
      ...sidebarFixture(),
      bootstrap: async () => { throw new Error("daemon offline") },
      readAccess: async () => { throw new Error("daemon offline") },
      daemonStatus: async () => ({ phase: "error", updatedAt: 1 }),
      onDaemonStatusChanged: (listener: typeof daemonStatusChanged) => {
        daemonStatusChanged = listener
        return () => undefined
      },
      onDataDirectoryChanged: () => () => undefined,
      onDaemonRestarted: () => () => undefined,
    },
  } })
  const detach = attachDesktopDaemonStatusEvents({
    get: useDesktopSessionStore.getState,
    set: useDesktopSessionStore.setState,
  } as Parameters<typeof attachDesktopDaemonStatusEvents>[0])
  try {
    await useDesktopSessionStore.getState().initialize()
    await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce())
    await flushRendererBusinessData()
    expect(businessDataSnapshot({ kind: "composer" })).toBeUndefined()

    daemonStatusChanged({ phase: "ready", message: "connected", url: "http://127.0.0.1:4310", updatedAt: 2 })
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().composerRecoveryReady).toBe(true))
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:old"]).toEqual(draft("old draft"))
    expect(useDesktopSessionStore.getState().sessionRuntimes.old?.pendingPromptSubmissions["old-input"]?.phase).toBe("failed")
    expect(businessDataSnapshot({ kind: "composer" })).toMatchObject(source)
    await flushRendererBusinessData()
  } finally {
    detach()
    localStorage.clear()
  }
})

it("reads an already imported composer while offline without classifying legacy sessions again", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  localStorage.setItem("vykor.desktop.composer-recovery.v1", JSON.stringify({
    version: 1, drafts: { "session:old": draft("old value") }, submissions: [],
  }))
  const classify = vi.spyOn(businessDataFixture, "classifySessions").mockRejectedValue(new Error("daemon offline"))
  vi.spyOn(businessDataFixture, "read").mockResolvedValue({
    version: 1, revision: 2, legacyImported: true,
    value: { version: 1, drafts: { "session:old": draft("current value") }, submissions: [] },
  })
  try {
    expect((await readComposerRecovery()).composerDraftsByScope["session:old"]).toEqual(draft("current value"))
    expect(classify).not.toHaveBeenCalled()
  } finally {
    localStorage.clear()
  }
})

it("filters old memory and linked-chat bodies before import and preserves the source", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  const source = JSON.stringify({
    version: 1,
    drafts: {
      "session:persistent-child": draft("persist"),
      "session:memory": draft("PRIVATE"),
      "session:missing": draft("UNKNOWN PRIVATE"),
      "linked-chat:source": draft("LINKED PRIVATE"),
      "new-conversation": draft("new"),
    },
    submissions: [],
  })
  localStorage.setItem("vykor.desktop.composer-recovery.v1", source)
  vi.spyOn(businessDataFixture, "classifySessions").mockResolvedValue({
    "persistent-child": "persistent",
    memory: "memory",
    missing: "unknown",
  })
  const imported = vi.spyOn(businessDataFixture, "importLegacy")
  const restored = await readComposerRecovery()
  expect(Object.keys(restored.composerDraftsByScope).sort()).toEqual([
    "new-conversation",
    "session:persistent-child",
  ])
  expect(JSON.stringify(imported.mock.calls)).not.toContain("PRIVATE")
  expect(imported.mock.calls[0]?.[3]).toEqual(["missing"])
  expect(localStorage.getItem("vykor.desktop.composer-recovery.v1")).toBe(source)
})
it("exports only known note and SHA-256 image keys and retains all legacy copies", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  const imageKey = "a".repeat(64)
  localStorage.setItem(
    `vykor-image-annotations-v1:${imageKey}`,
    JSON.stringify([{ id: "r", x: 0, y: 0, width: 2, height: 2, comment: "mark" }])
  )
  localStorage.setItem("vykor-image-annotations-v1:../../outside", "PRIVATE")
  localStorage.setItem("window-preference", "stay")
  await importOtherLegacyBusinessData()
  expect(businessDataSnapshot({ kind: "image-annotations", imageKey })).toMatchObject([
    { id: "r", comment: "mark" },
  ])
  expect(localStorage.length).toBe(3)
})
