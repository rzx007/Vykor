import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createStore } from "zustand/vanilla"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { areDesktopAttachmentsSendable } from "@shared/attachment-types"
import { createAttachmentActions } from "../attachment-actions"
import { createInitialState } from "../initial-state"
import { sidebarQuery } from "../sidebar-query"
import type { DesktopSessionState } from "../types"
import { createEmptySessionRuntime } from "../operation-state"
import { getDraftAttachmentRead } from "../attachment-upload"
import { settlePromptSubmission } from "../prompt-submission"
import { createApplySessionUpdate } from "../session-view-actions"
import { emptySessionView } from "../store-test-fixtures"
import { skillZipFixture } from "../../../../../../../../tests/helpers/skill-zip-fixture"

const asset = { id: "asset-a", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3,
  sha256: "a".repeat(64), status: "ready", createdAt: 1, updatedAt: 1 }
let upload: (init: RequestInit) => Promise<Response>
let status: () => Promise<Response>
let requests: Array<{ path: string; init: RequestInit }>
function store() {
  return createStore<DesktopSessionState>((set, get) => ({ ...createInitialState(),
    attachmentSupport: { daemonSupported: true, interactionEnabled: true, uploadModes: ["single"], limits: null },
    ...createAttachmentActions({ set, get } as never),
  } as unknown as DesktopSessionState))
}
beforeEach(() => {
  requests = []
  upload = async () => Response.json(asset)
  status = async () => Response.json({ status: "ready", asset })
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname
    requests.push({ path, init })
    if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { ordinarySessionPrompt: 3 } })
    if (path.endsWith("/discard")) return Response.json({ status: "discarded" })
    if (init.method === "POST") return upload(init)
    return status()
  })
  vi.stubGlobal("window", {})
  sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
})
afterEach(() => { sidebarQuery.disconnect("test done"); vi.unstubAllGlobals() })

it("uploads browser file bytes with no desktop bridge and marks ready only after the daemon receipt", async () => {
  const ready = Promise.withResolvers<Response>()
  upload = () => ready.promise
  const state = store()
  state.getState().setComposerDraftText("new-conversation", "keep text")
  const file = new File(["abc"], "notes.txt", { type: "text/plain" })
  const uploading = state.getState().addDroppedAttachments("new-conversation", [file])
  await vi.waitFor(() => expect(requests.some(r => r.init.method === "POST")).toBe(true))
  expect(state.getState().composerDraftsByScope["new-conversation"]?.attachments[0]).toMatchObject({ status: "uploading", progress: null })
  const request = requests.find(r => r.init.method === "POST")!
  expect(request.init.body).toBe(file)
  ready.resolve(Response.json(asset))
  await uploading
  expect(state.getState().composerDraftsByScope["new-conversation"]?.attachments[0]).toMatchObject({ status: "ready", assetId: "asset-a" })
})

it("stages a dropped skill ZIP as a sendable attachment without submitting a prompt", async () => {
  const file = new File([new Uint8Array(skillZipFixture)], "example.ZIP")
  upload = async () => Response.json({ ...asset, displayName: file.name, mediaType: "application/zip", sizeBytes: file.size })
  const state = store()
  await state.getState().addDroppedAttachments("session:a", [file])

  const draft = state.getState().composerDraftsByScope["session:a"]!
  expect(draft.document.items).toEqual([])
  expect(draft.attachments).toMatchObject([{ displayName: file.name, status: "ready", assetId: "asset-a" }])
  expect(areDesktopAttachmentsSendable(draft.attachments)).toBe(true)
  const writes = requests.filter(({ init }) => init.method === "POST")
  expect(writes).toEqual([expect.objectContaining({
    path: expect.stringMatching(/^\/attachments\/drafts\//),
    init: expect.objectContaining({ body: file }),
  })])
})

it("reconciles a lost upload receipt without uploading or changing draft identity", async () => {
  upload = async () => { throw new TypeError("response lost") }
  const state = store()
  await state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  expect(state.getState().composerDraftsByScope["session:a"]?.attachments[0]).toMatchObject({ status: "ready", assetId: "asset-a" })
  expect(requests.filter(r => r.init.method === "POST")).toHaveLength(1)
  expect(requests.filter(r => r.init.method !== "POST" && r.path.startsWith("/attachments/drafts/"))).toHaveLength(1)
})

it("does not re-upload an uncertain draft until status proves it absent or failed", async () => {
  upload = async () => { throw new TypeError("response lost") }
  status = async () => Response.json({ status: "uploading" })
  const state = store()
  await state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  const original = state.getState().composerDraftsByScope["session:a"]!.attachments[0]!
  expect(original).toMatchObject({ status: "failed", error: { retryable: true } })
  await state.getState().retryAttachment("session:a", original.draftId)
  expect(requests.filter(r => r.init.method === "POST")).toHaveLength(1)
  status = async () => Response.json({ status: "unknown" })
  upload = async () => Response.json(asset)
  await state.getState().retryAttachment("session:a", original.draftId)
  expect(requests.filter(r => r.init.method === "POST")).toHaveLength(2)
  expect(state.getState().composerDraftsByScope["session:a"]!.attachments[0]).toMatchObject({ status: "ready", draftId: original.draftId })
})

it.each(["cancel", "remove"])("does not revive a draft after %s and a late upload completion", async action => {
  const ready = Promise.withResolvers<Response>()
  upload = () => ready.promise
  const state = store()
  const uploading = state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  await vi.waitFor(() => expect(requests.some(r => r.init.method === "POST")).toBe(true))
  const draft = state.getState().composerDraftsByScope["session:a"]!.attachments[0]!

  if (action === "cancel") await state.getState().cancelAttachment("session:a", draft.draftId)
  else await state.getState().removeAttachment("session:a", draft.draftId)
  ready.resolve(Response.json(asset))
  await uploading
  expect(state.getState().composerDraftsByScope["session:a"]!.attachments).toEqual(action === "remove" ? [] : [expect.objectContaining({ status: "cancelled" })])
  expect(requests.filter(r => r.path.endsWith("/discard"))).toHaveLength(1)
})

it("routes A-B-A and new-session migration completions to their original card", async () => {
  const ready = Promise.withResolvers<Response>()
  upload = () => ready.promise
  const state = store()
  const uploading = state.getState().addDroppedAttachments("new-conversation", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  state.getState().migrateComposerDraft("new-conversation", "session:a")
  state.setState({ activeSessionId: "b" })
  state.getState().setComposerDraftText("session:b", "B")
  state.setState({ activeSessionId: "a" })
  ready.resolve(Response.json(asset))
  await uploading
  expect(state.getState().composerDraftsByScope["session:a"]?.attachments[0]).toMatchObject({ status: "ready" })
  expect(state.getState().composerDraftsByScope["session:b"]?.attachments).toEqual([])
  expect(state.getState().composerDraftsByScope["new-conversation"]).toBeUndefined()
})

it("expires old files after a credential change and preserves text and original pending payload", async () => {
  const state = store()
  state.getState().setComposerDraftText("session:a", "keep")
  await state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  const draft = state.getState().composerDraftsByScope["session:a"]!.attachments[0]!
  const pending = { libraryID: "original-library", id: "original-input", sessionId: "a", content: "keep",
    items: [{ type: "text" as const, text: "keep" }], attachments: [{ assetId: "asset-a", intent: "auto" as const,
      displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3 }], draftAttachmentIds: [draft.draftId],
    createdAt: 1, phase: "failed" as const, placement: "transcript" as const }
  state.setState({ sessionRuntimes: { a: { ...createEmptySessionRuntime(), pendingPromptSubmissions: { "original-input": pending } } } })
  expect(getDraftAttachmentRead(draft.draftId)?.connection).toBe(sidebarQuery.connection)
  sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "b".repeat(64) })
  await state.getState().retryAttachment("session:a", draft.draftId)
  expect(state.getState().composerDraftsByScope["session:a"]!.attachments[0]).toMatchObject({ status: "failed", error: { code: "attachment_source_expired", retryable: false } })
  expect(state.getState().composerDraftsByScope["session:a"]!.document.items).toEqual([{ type: "text", text: "keep" }])
  expect(requests.filter(r => r.init.method === "POST")).toHaveLength(1)
  expect(getDraftAttachmentRead(draft.draftId)).toBeUndefined()
  expect(state.getState().sessionRuntimes.a?.pendingPromptSubmissions["original-input"]).toBe(pending)
})

it.each(["receipt", "snapshot"] as const)("releases only confirmed submitted draft resources after a %s", async confirmation => {
  const state = store()
  await state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  const original = state.getState().composerDraftsByScope["session:a"]!.attachments[0]!
  const originalRead = getDraftAttachmentRead(original.draftId)!
  const pending = { libraryID: "fixture-library", id: "original-input", sessionId: "a", content: "",
    items: [], attachments: [{ assetId: "asset-a", intent: "auto" as const, displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3 }],
    draftAttachmentIds: [original.draftId], createdAt: 1, phase: "submitting" as const, placement: "transcript" as const }
  state.setState({ activeSessionId: "a", sessionView: emptySessionView("a"), sessionRuntimes: {
    a: { ...createEmptySessionRuntime(), pendingPromptSubmissions: { "original-input": pending } },
  } })
  const context = { get: state.getState, set: state.setState, scheduleSelectedProjectGitRefresh: vi.fn() } as never
  settlePromptSubmission(context, pending, "response lost")
  expect(originalRead.signal.aborted).toBe(false)
  expect(getDraftAttachmentRead(original.draftId)).toBe(originalRead)
  await state.getState().addDroppedAttachments("session:a", [new File(["abc"], "notes.txt", { type: "text/plain" })])
  const newer = state.getState().composerDraftsByScope["session:a"]!.attachments[1]!
  const newerRead = getDraftAttachmentRead(newer.draftId)!
  if (confirmation === "receipt") settlePromptSubmission(context, pending)
  else {
    const view = emptySessionView("a", 1)
    view.libraryID = pending.libraryID
    view.inputs = [{ id: pending.id, sessionId: "a", seq: 1, items: [], content: "", attachments: pending.attachments.map(item => ({ ...item,
      id: "reference-1", sessionId: "a", inputId: pending.id, seq: 1, metadata: {}, createdAt: 1 })),
      delivery: "queue", metadata: {}, createdAt: 1 }]
    createApplySessionUpdate(context)(view)
  }
  expect(originalRead.signal.aborted).toBe(true)
  expect(sidebarQuery.connection!.signal.aborted).toBe(false)
  expect(newerRead.signal.aborted).toBe(false)
  expect(getDraftAttachmentRead(newer.draftId)).toBe(newerRead)
  expect(requests.filter(r => r.path.endsWith("/discard"))).toHaveLength(0)
  expect(pending.attachments).toEqual([{ assetId: "asset-a", intent: "auto", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3 }])
})
