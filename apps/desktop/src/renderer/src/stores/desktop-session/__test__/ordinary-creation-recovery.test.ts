// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { submitOrdinaryPrompt } from "../ordinary-prompt"
import { decodeComposerRecovery } from "../composer-recovery"
import { sidebarQuery } from "../sidebar-query"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"

const sessionID = "ordinary-11111111-1111-4111-8111-111111111111"
const inputID = "ordinary-22222222-2222-4222-8222-222222222222"
const computerInputID = "22222222-2222-4222-8222-222222222222"
const creation = { libraryID: "fixture-library", sessionID, model: "test-model", location: "current" }
const recovery = { version: 1, drafts: {}, submissions: [{
  id: inputID, sessionId: sessionID, libraryID: creation.libraryID, creation,
  items: [{ type: "text", text: "original prompt" }], attachments: [], createdAt: 1, placement: "transcript",
}] }

beforeEach(() => resetDesktopSessionStore())
let detach: (() => void) | undefined
afterEach(() => {
  detach?.()
  detach = undefined
  sidebarQuery.disconnect("test finished")
  vi.unstubAllGlobals()
})

it.each(["attachment", "computer-plan", "computer-archived"] as const)(
  "recovers the original first submission for %s", async kind => {
    const view = emptySessionView(sessionID)
    if (kind === "computer-plan") view.session.metadata = { runtime: { workMode: "plan" } }
    if (kind === "computer-archived") view.session.status = "archived"
    const scoped = sidebarFixture(undefined, () => view)
    const file = { assetId: "asset-1", intent: "auto", displayName: "file.png", sizeBytes: 1, mediaType: "image/png" }
    const entry = { ...recovery.submissions[0], ...(kind === "attachment"
      ? { items: [], attachments: [file], draftAttachmentIds: ["draft-1"] }
      : { requireComputer: true }) }
    const saved = { ...recovery, submissions: [entry] }
    const sendPrompt = vi.fn(async () => { throw new Error("当前会话的电脑操作暂不可用") })
    vi.stubGlobal("window", { desktop: {
      businessData: businessDataFixture, sessions: { ...scoped, sendPrompt },
    } })
    const connection = sidebarQuery.connect(await scoped.connect())
    const lookup = vi.spyOn(connection, "hasPromptInput")
    const creationReceipt = vi.spyOn(connection, "reconcileCreation").mockResolvedValue({ status: "created", session: view.session })
    const promptReceipt = vi.spyOn(connection, "reconcilePrompt").mockResolvedValue({ status: "admitted", sessionID, inputID, runID: "run" })
    detach = attachDesktopSessionEvents()
    useDesktopSessionStore.setState({ ...decodeComposerRecovery(saved), workspaceMode: "outside_project", composerRecoveryReady: true })

    const result = useDesktopSessionStore.getState().startSession(kind === "attachment" ? "" : "original prompt", {
      resumeCreationSessionId: sessionID,
    })
    if (kind === "attachment") {
      expect(await result).toBe(sessionID)
      expect(promptReceipt.mock.calls[0]?.[0]).toMatchObject({
        sessionID, inputID, attachmentDraftIDs: ["draft-1"], attachments: [{ assetId: "asset-1" }],
      })
    } else {
      await expect(result).rejects.toThrow("当前会话的电脑操作暂不可用")
      expect(promptReceipt).not.toHaveBeenCalled()
      expect(lookup).toHaveBeenCalledExactlyOnceWith({ sessionID, inputID: computerInputID }, expect.any(AbortSignal))
      expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: computerInputID, requireComputer: true }))
      expect(useDesktopSessionStore.getState().sessionRuntimes[sessionID]?.pendingPromptSubmissions[computerInputID])
        .toMatchObject({ requireComputer: true, phase: "failed" })
    }
    expect(creationReceipt).toHaveBeenCalledOnce()
  },
)

it.each([false, true])("retries a saved Computer submission after creation (already admitted: %s)", async admitted => {
  const scoped = sidebarFixture(undefined, () => emptySessionView(sessionID))
  const sendPrompt = vi.fn()
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture, sessions: { ...scoped, sendPrompt },
  } })
  const connection = sidebarQuery.connect(await scoped.connect())
  const lookup = vi.spyOn(connection, "hasPromptInput")
    .mockImplementation(async ({ inputID }) => admitted && inputID === computerInputID)
  detach = attachDesktopSessionEvents()
  useDesktopSessionStore.setState({ ...decodeComposerRecovery({
    ...recovery, submissions: [{ ...recovery.submissions[0], creation: undefined, requireComputer: true }],
  }), workspaceMode: "outside_project", composerRecoveryReady: true })

  await useDesktopSessionStore.getState().openSession(sessionID)
  await useDesktopSessionStore.getState().retryPromptSubmission(computerInputID, sessionID)
  expect(lookup).toHaveBeenCalledExactlyOnceWith({ sessionID, inputID: computerInputID }, expect.any(AbortSignal))
  if (admitted) expect(sendPrompt).not.toHaveBeenCalled()
  else expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: computerInputID, requireComputer: true }))
})

it.each([
  ["created", "admitted"], ["created", "not_admitted"], ["created", "forbidden"],
  ["preparing", "admitted"], ["not_created", "admitted"],
])(
  "reconciles a saved creation after writes are disabled (%s / %s)", async (status, promptStatus) => {
    const calls: string[] = []
    const scoped = sidebarFixture(undefined, () => emptySessionView(sessionID))
    const readFetch = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/capabilities") {
        const base = await (await readFetch(url, init)).json()
        return Response.json({ ...base, features: { ...base.features, ordinarySessionPrompt: 1, ordinarySessionCreate: 1 } })
      }
      if (path === "/session-sidebar/write-access") return Response.json({
        libraryID: creation.libraryID,
        operations: promptStatus === "forbidden" ? ["create.reconcile"] : ["create.reconcile", "prompt.reconcile"],
      })
      if (path === `/sessions/${sessionID}/creation/reconcile`) {
        calls.push("creation.reconcile")
        expect(JSON.parse(String(init?.body))).toEqual({
          libraryID: "fixture-library", model: "test-model", location: "current", id: sessionID,
        })
        return Response.json(status === "created"
          ? { status, session: emptySessionView(sessionID).session } : { status })
      }
      if (path === `/sessions/${sessionID}/prompts/${inputID}/reconcile`) {
        calls.push("prompt.reconcile")
        if (promptStatus === "forbidden") return Response.json({ error: "prompt reconciliation not authorized" }, { status: 403 })
        return Response.json({ status: promptStatus, inputID, sessionID, runID: "original-run" })
      }
      if (init?.method === "POST") {
        calls.push("unexpected-write")
        throw new Error("writes disabled")
      }
      return readFetch(url, init)
    })
    vi.stubGlobal("window", { desktop: {
      businessData: businessDataFixture,
      sessions: scoped,
    } })
    sidebarQuery.connect(await scoped.connect())
    detach = attachDesktopSessionEvents()
    await businessDataFixture.write({ kind: "composer" }, recovery, null)
    useDesktopSessionStore.setState({
      ...decodeComposerRecovery(recovery), workspaceMode: "outside_project", selectedModel: "test-model",
    })

    const result = useDesktopSessionStore.getState().startSession("original prompt", { resumeCreationSessionId: sessionID })
    if (status === "created") {
      if (promptStatus === "admitted") expect(await result).toBe(sessionID)
      else await expect(result).rejects.toThrow(promptStatus === "forbidden"
        ? "发送结果仍待核对" : "当前连接未开放普通会话发送")
      expect(useDesktopSessionStore.getState().activeSessionId).toBe(sessionID)
      expect(calls).toEqual(["creation.reconcile", "prompt.reconcile"])
    } else {
      await expect(result).rejects.toThrow("当前连接未开放普通会话创建")
      expect(calls).toEqual(["creation.reconcile"])
      expect(useDesktopSessionStore.getState().sessionRuntimes[sessionID]?.pendingPromptSubmissions[inputID])
        .toMatchObject({ creation, phase: "failed" })
    }
  },
)

it("uses the project's plan default when choosing the first prompt's route", async () => {
  const scoped = sidebarFixture(undefined, id => emptySessionView(id))
  const hostSend = vi.fn()
  vi.stubGlobal("window", { desktop: {
    businessData: businessDataFixture,
    sessions: { ...scoped, sendPrompt: hostSend },
    computer: { getSettings: async () => ({ enabled: true }) },
  } })
  const connection = sidebarQuery.connect(await scoped.connect())
  const prepared = vi.spyOn(connection, "prepare")
  const catalog = vi.spyOn(connection, "models").mockResolvedValue({ models: [], workMode: "plan" })
  vi.spyOn(connection, "writeAccess").mockResolvedValue({
    libraryID: "fixture-library", operations: ["create", "create.reconcile", "prompt", "prompt.reconcile"],
    outsideProject: false,
  })
  vi.spyOn(connection, "create").mockImplementation(async input => ({
    status: "created", session: { ...emptySessionView(input.sessionID).session, metadata: { runtime: { workMode: "plan" } } },
  }))
  const prompt = vi.spyOn(connection, "prompt").mockImplementation(async input => ({
    status: "admitted", inputID: input.inputID!, sessionID: input.sessionID, runID: "run",
  }))
  detach = attachDesktopSessionEvents()
  const project = { id: "plan-project", path: "D:/plan", name: "plan", available: true, lastOpenedAt: 0 }
  useDesktopSessionStore.setState({
    workspaceMode: "project", selectedProject: project, projects: [project], selectedModel: "test-model", composerRecoveryReady: true,
  })
  const id = await useDesktopSessionStore.getState().startSession("计划任务")
  expect(id).toBeTruthy()
  expect(catalog).toHaveBeenCalledWith({ projectId: project.id })
  expect(prompt).toHaveBeenCalledOnce()
  for (const [input] of prepared.mock.calls) {
    expect(input).not.toHaveProperty("libraryID")
    expect(input).not.toHaveProperty("clientID")
  }
  expect(prompt.mock.calls[0]?.[0]).toHaveProperty("recovery", expect.any(String))
  expect(prompt.mock.calls[0]?.[0]).not.toHaveProperty("libraryID")
  expect(hostSend).not.toHaveBeenCalled()
})


it("keeps a restored prompt without original scope pending after switching connections", async () => {
  const restored = decodeComposerRecovery({ version: 1, drafts: {}, submissions: [{
    id: inputID, sessionId: sessionID, items: [{ type: "text", text: "original prompt" }],
    attachments: [], createdAt: 1, placement: "transcript",
  }] })
  sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
  const next = sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4311", token: "vks1_" + "b".repeat(64) })
  const prepare = vi.spyOn(next, "prepare").mockImplementation(async input => ({ ...input, recovery: "new-library-scope" }))
  const prompt = vi.spyOn(next, "prompt")
  const reconcile = vi.spyOn(next, "reconcilePrompt").mockResolvedValue({ status: "not_admitted" })
  const save = vi.fn(() => true)
  const pending = restored.sessionRuntimes[sessionID]!.pendingPromptSubmissions[inputID]!
  await expect(submitOrdinaryPrompt(next, pending, { retry: true, save })).rejects.toThrow("原会话库")
  expect(prepare).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
  expect(reconcile).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(pending.recovery).toBeUndefined()
})
