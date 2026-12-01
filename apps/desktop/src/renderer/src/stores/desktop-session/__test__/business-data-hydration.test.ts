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
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore, refreshedBootstrap, sidebarFixture } from "../store-test-fixtures"
import { decodeComposerRecovery, exportComposerRecovery, readComposerRecovery } from "../composer-recovery"
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const draft = (text: string) => ({
  document: { version: 1, items: [{ type: "text", text }] },
  attachments: [],
})

it.each(["unknown", "accepted", "completed"])("reconciles saved inputs after opening a session during recovery (%s)", async outcome => {
  resetDesktopSessionStore()
  localStorage.clear()
  await businessDataFixture.write({ kind: "composer" }, {
    version: 1, drafts: { "session:saved": draft("previous result unknown") }, submissions: [{
      id: "saved-input", sessionId: "saved", items: [{ type: "text", text: "previous result unknown" }],
      attachments: [], createdAt: 1, placement: "transcript",
    }],
  }, null)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const read = businessDataFixture.read.bind(businessDataFixture)
  vi.spyOn(businessDataFixture, "read").mockImplementationOnce(async key => {
    await gate
    return read(key)
  })
  const view = emptySessionView("saved")
  if (outcome === "accepted") view.inputs = [{
    id: "saved-input", sessionId: "saved", seq: 1, delivery: "queue", content: "previous result unknown",
    items: [{ type: "text", text: "previous result unknown" }], attachments: [], metadata: {}, createdAt: 1,
  }]
  if (outcome === "completed") view.runs = [{
    id: "saved-run", sessionId: "saved", inputId: "saved-input", status: "completed",
    metadata: {}, createdAt: 1, updatedAt: 2,
  }]
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: { ...sidebarFixture(undefined, () => view),
      bootstrap: async () => refreshedBootstrap, openTemporary: async () => emptySessionView("saved") },
  } })
  const detach = attachDesktopSessionEvents()
  try {
    await useDesktopSessionStore.getState().initialize()
    await useDesktopSessionStore.getState().openSession("saved")
  } finally { detach() }
  finish()
  await vi.waitFor(() => expect(useDesktopSessionStore.getState().composerRecoveryReady).toBe(true))
  await flushRendererBusinessData()

  const pending = useDesktopSessionStore.getState().sessionRuntimes.saved?.pendingPromptSubmissions["saved-input"]
  const saved = businessDataSnapshot({ kind: "composer" })
  if (outcome === "completed") {
    expect(pending).toBeUndefined()
    expect(saved.submissions).toEqual([])
  } else {
    expect(pending).toMatchObject({
      id: "saved-input", phase: outcome === "accepted" ? "accepted" : "failed", content: "previous result unknown",
    })
    expect(saved.submissions).toMatchObject([{ id: "saved-input", sessionId: "saved" }])
    if (outcome === "accepted") expect(saved.drafts).toEqual({})
  }
})

it("preserves both the old input and a new send that starts while recovery is pending", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  await businessDataFixture.write({ kind: "composer" }, {
    version: 1, drafts: {}, submissions: [{
      id: "saved-input", sessionId: "saved", items: [{ type: "text", text: "previous result unknown" }],
      attachments: [], createdAt: 1, placement: "transcript",
    }],
  }, null)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const read = businessDataFixture.read.bind(businessDataFixture)
  vi.spyOn(businessDataFixture, "read").mockImplementationOnce(async key => { await gate; return read(key) })
  const submitted: string[] = []
  const scoped = sidebarFixture(undefined, id => emptySessionView(id))
  const readFetch = globalThis.fetch
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (path === "/capabilities") {
      const base = await (await readFetch(url, init)).json()
      return Response.json({ ...base, features: { ...base.features, ordinarySessionPrompt: 1 } })
    }
    if (path === "/session-sidebar/write-access") return Response.json({
      libraryID: "fixture-library", operations: ["prompt", "prompt.reconcile"],
    })
    if (path === "/sessions/saved/prompts") {
      const body = JSON.parse(String(init?.body))
      expect(body.libraryID).toBe("fixture-library")
      submitted.push(body.id)
      throw new Error("response lost")
    }
    return readFetch(url, init)
  })
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: {
      ...scoped, bootstrap: async () => refreshedBootstrap,
    },
  } })
  const detach = attachDesktopSessionEvents()
  try {
    await useDesktopSessionStore.getState().initialize()
    await useDesktopSessionStore.getState().openSession("saved")
    const sending = useDesktopSessionStore.getState().sendMessage("new input").catch(error => error)
    await vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionRuntimes.saved.pendingPromptSubmissions).not.toEqual({}))
    const newer = Object.keys(useDesktopSessionStore.getState().sessionRuntimes.saved.pendingPromptSubmissions)[0]
    expect(submitted).toEqual([])
    finish()
    expect(await sending).toMatchObject({ message: "发送结果待核对。" })
    await flushRendererBusinessData()
    const runtime = useDesktopSessionStore.getState().sessionRuntimes.saved
    expect(Object.keys(runtime.pendingPromptSubmissions).sort()).toEqual(["saved-input", newer].sort())
    expect(runtime.pendingPromptSubmissions[newer]).toMatchObject({ phase: "failed", libraryID: "fixture-library" })
    expect(businessDataSnapshot({ kind: "composer" }).submissions.map((input: { id: string }) => input.id).sort())
      .toEqual(["saved-input", newer].sort())
    expect(submitted).toEqual([newer])
  } finally {
    finish()
    detach()
  }
})

it("loads migrated activity before the first live baseline even if the store was created earlier", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  localStorage.setItem("vykor.desktop.activity.v1", JSON.stringify({
    version: 1, lastObservedCursor: 10, lastNotifiedCursor: 10, readSeqBySessionId: { saved: 10 },
  }))
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: { ...sidebarFixture(), bootstrap: async () => refreshedBootstrap },
  } })
  await useDesktopSessionStore.getState().initialize()
  useDesktopSessionStore.getState().applyActivityUpdate({
    cursor: 20, delivery: "baseline", scheduled: [], sessions: [{
      session: emptySessionView("saved").session, executionState: "completed",
      attentionState: "unread", activitySeq: 20, updatedAt: 20,
    }],
  })
  const activity = useDesktopSessionStore.getState().activity
  expect(activity.sessions.saved.attentionState).toBe("unread")
  expect(activity.readSeqBySessionId.saved).toBe(10)
  expect(activity.lastNotifiedCursor).toBe(10)
})

it("keeps an activity baseline that arrived before initialization", async () => {
  resetDesktopSessionStore()
  localStorage.clear()
  useDesktopSessionStore.getState().applyActivityUpdate({
    cursor: 20, delivery: "baseline", scheduled: [], sessions: [{
      session: emptySessionView("saved").session, executionState: "completed",
      attentionState: "read", activitySeq: 20, updatedAt: 20,
    }],
  })
  const current = useDesktopSessionStore.getState().activity
  localStorage.setItem("vykor.desktop.activity.v1", JSON.stringify({
    version: 1, lastObservedCursor: 10, lastNotifiedCursor: 10, readSeqBySessionId: { saved: 10 },
  }))
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: { ...sidebarFixture(), bootstrap: async () => refreshedBootstrap },
  } })
  await useDesktopSessionStore.getState().initialize()
  expect(useDesktopSessionStore.getState().activity).toBe(current)
})

it.each([false, true])("does not restore a confirmed input again when legacy classification retries (%s)", async retry => {
  resetDesktopSessionStore()
  localStorage.clear()
  const source = { version: 1, drafts: {}, submissions: [{
    id: "saved-input", sessionId: "saved", items: [{ type: "text", text: "earlier input" }],
    attachments: [], createdAt: 1, placement: "transcript",
  }] }
  await businessDataFixture.write({ kind: "composer" }, exportComposerRecovery(decodeComposerRecovery(source)), null)
  localStorage.setItem("vykor.desktop.composer-recovery.v1", JSON.stringify(source))
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(businessDataFixture, "classifySessions").mockImplementationOnce(async () => {
    await gate
    if (retry) throw new Error("daemon disconnected during classification")
    return { saved: "persistent" }
  })
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: { ...sidebarFixture(), bootstrap: async () => refreshedBootstrap, openTemporary: async (id: string) => emptySessionView(id) },
  } })
  await useDesktopSessionStore.getState().initialize()
  await vi.waitFor(() => expect(useDesktopSessionStore.getState().sessionRuntimes.saved?.pendingPromptSubmissions["saved-input"]).toBeDefined())
  await useDesktopSessionStore.getState().openSession("saved")
  useDesktopSessionStore.getState().applySessionUpdate({
    ...emptySessionView("saved", 1), runs: [{
      id: "saved-run", sessionId: "saved", inputId: "saved-input", status: "completed",
      metadata: {}, createdAt: 1, updatedAt: 2,
    }],
  })
  await useDesktopSessionStore.getState().openSession("other")
  const restoring = useDesktopSessionStore.getState().restoreComposerRecovery()
  finish()
  await restoring
  if (retry) await useDesktopSessionStore.getState().restoreComposerRecovery()
  await vi.waitFor(() => expect(useDesktopSessionStore.getState().composerRecoveryReady).toBe(true))
  await flushRendererBusinessData()
  expect(useDesktopSessionStore.getState().activeSessionId).toBe("other")
  expect(useDesktopSessionStore.getState().sessionRuntimes.saved.pendingPromptSubmissions).toEqual({})
  expect(businessDataSnapshot({ kind: "composer" }).submissions).toEqual([])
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
