// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { clearWebOperation, readWebComposer, readWebOperations, reserveWebOperation, saveWebDraft, saveWebSubmission, type WebSessionOperation } from "@renderer/stores/desktop-session/web-composer-recovery"
import { WebPromptComposer } from "../web-prompt-composer"
import { WebSessionCreation } from "../web-session-creation"
import { getDraftAttachmentRead } from "@renderer/stores/desktop-session/attachment-upload"
import { WebSessionControls } from "../web-session-controls"
import type { DesktopSessionView } from "@shared/session-types"

let roots: Root[]
let containers: HTMLDivElement[]

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  localStorage.clear()
  roots = []
  containers = []
  const lanes = new Map<string, Promise<unknown>>()
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: (name: string, action: () => unknown) => {
      const next = (lanes.get(name) ?? Promise.resolve()).then(action)
      lanes.set(name, next.catch(() => {}))
      return next
    },
  } })
})

afterEach(async () => {
  await act(() => roots.forEach(root => root.unmount()))
  containers.forEach(container => container.remove())
  Reflect.deleteProperty(navigator, "locks")
  vi.unstubAllGlobals()
})

async function mount(element: React.ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  containers.push(container)
  await act(async () => { root.render(element) })
  return container
}

async function submit(...containers: HTMLDivElement[]): Promise<void> {
  await act(async () => {
    for (const container of containers)
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  })
}

function promptConnection() {
  const accepted = new Set<string>()
  const prompt = vi.fn(async (input: { inputID: string }) => {
    if (accepted.has(input.inputID)) return { status: "admitted", inputID: input.inputID }
    accepted.add(input.inputID)
    throw new Error("response lost after admission")
  })
  const reconcilePrompt = vi.fn(async (input: { inputID: string }) => ({
    status: accepted.has(input.inputID) ? "admitted" : "not_admitted", inputID: input.inputID,
  }))
  return {
    connection: { prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-recovery" }), signal: new AbortController().signal, prompt, reconcilePrompt,
      writeAccess: async () => ({ libraryID: "library", operations: ["prompt", "prompt.reconcile"] }),
    } as unknown as SidebarConnection,
    prompt, reconcilePrompt, accepted,
  }
}

it("sends a browser attachment without text and reconciles its original ordered draft IDs", async () => {
  const { connection, prompt, reconcilePrompt } = promptConnection()
  Object.assign(connection, {
    capabilities: async () => ({ features: { ordinarySessionPrompt: 3 }, attachments: { uploadModes: ["single"], limits: {} } }),
    attachments: { uploadDraft: async () => ({ id: "asset-a", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3, status: "ready" }) },
  })
  const container = await mount(<WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session" canSend canRecover />)
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  expect(input).not.toBeNull()
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["abc"], "notes.txt", { type: "text/plain" })] })
  await act(async () => { input!.dispatchEvent(new Event("change", { bubbles: true })) })
  await submit(container)
  expect(readWebComposer("library", "session").pending[0]).toMatchObject({
    content: "", attachments: [{ assetId: "asset-a", displayName: "notes.txt" }], draftAttachmentIds: [expect.any(String)],
  })
  const original = readWebComposer("library", "session").pending[0]!
  const read = getDraftAttachmentRead(original.draftAttachmentIds![0]!)!
  expect(read.signal.aborted).toBe(false)
  await submit(container)
  expect(prompt).toHaveBeenCalledTimes(1)
  expect(reconcilePrompt.mock.calls[0][0]).toMatchObject({ attachments: [{ assetId: "asset-a", intent: "auto", displayName: "notes.txt" }], attachmentDraftIDs: [expect.any(String)] })
  expect(readWebComposer("library", "session").pending).toEqual([])
  expect(read.signal.aborted).toBe(true)
})

it.each([false, true])("keeps the original Web file owner through A-B-A remount (uploadPending=%s)", async uploadPending => {
  const { connection, prompt, reconcilePrompt } = promptConnection()
  const ready = Promise.withResolvers<{ id: string; displayName: string; mediaType: string; sizeBytes: number; status: string }>()
  const discardDraft = vi.fn(async () => ({ status: "discarded" }))
  Object.assign(connection, {
    capabilities: async () => ({ features: { ordinarySessionPrompt: 3 }, attachments: { uploadModes: ["single"], limits: {} } }),
    attachments: { uploadDraft: () => ready.promise, discardDraft },
  })
  const element = <WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session-a" canSend canRecover />
  const first = await mount(element)
  const input = first.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["abc"], "notes.txt", { type: "text/plain" })] })
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })) })
  if (!uploadPending) {
    await act(async () => ready.resolve({ id: "asset-a", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3, status: "ready" }))
    await submit(first)
  }
  const original = readWebComposer("library", "session-a").pending[0]
  await act(() => roots.shift()!.unmount())
  await mount(<WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session-b" canSend canRecover />)
  const restored = await mount(element)
  if (uploadPending) await act(async () => ready.resolve({ id: "asset-a", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3, status: "ready" }))
  expect(restored.textContent).not.toContain("来源已失效")
  expect(discardDraft).not.toHaveBeenCalled()
  await submit(restored)
  if (original) {
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(reconcilePrompt.mock.calls[0][0]).toMatchObject({ inputID: original.id, attachmentDraftIDs: original.draftAttachmentIds,
      attachments: [{ assetId: "asset-a" }] })
  } else expect(prompt).toHaveBeenCalledOnce()
})

it("keeps first-message attachment IDs while recovering a lost Web creation receipt", async () => {
  const { connection, prompt } = promptConnection()
  let created: string | undefined
  const create = vi.fn(async (input: { sessionID: string }) => { created = input.sessionID; throw new TypeError("response lost") })
  const reconcileCreation = vi.fn(async (input: { sessionID: string }) => ({ status: "created", session: {
    id: input.sessionID, title: "new", cwd: "/project", status: "idle", createdAt: 1, updatedAt: 1, metadata: {},
  } }))
  Object.assign(connection, { create, reconcileCreation,
    writeAccess: async () => ({ libraryID: "library", operations: ["create", "create.reconcile", "prompt", "prompt.reconcile"] }),
    models: vi.fn(async () => ({ model: "default", provider: "global", models: [] })),
    capabilities: async () => ({ features: { ordinarySessionPrompt: 3 }, attachments: { uploadModes: ["single"], limits: {} } }),
    attachments: { uploadDraft: async () => ({ id: "asset-a", displayName: "notes.txt", mediaType: "text/plain", sizeBytes: 3, status: "ready" }) },
  })
  const projects = ["first", "second"].map(id => ({ id, name: id, path: "/" + id, available: true, lastOpenedAt: 1 }))
  const container = await mount(<WebSessionCreation connection={connection} projects={projects}
    access={{ libraryID: "library", operations: ["create", "create.reconcile"], outsideProject: true } as never} onCreated={() => {}} />)
  await act(async () => {
    const project = container.querySelector("select")!
    project.value = "second"
    project.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(connection.models).toHaveBeenCalledOnce()
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  expect(input).not.toBeNull()
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["abc"], "notes.txt", { type: "text/plain" })] })
  await act(async () => { input!.dispatchEvent(new Event("change", { bubbles: true })) })
  await submit(container)
  expect(created).toBeDefined()
  expect(create.mock.calls[0][0]).toMatchObject({ projectId: "second", model: "default", provider: "global" })
  const first = readWebComposer("library", created!).pending[0]!
  expect(first).toMatchObject({ attachments: [{ assetId: "asset-a" }], draftAttachmentIds: [expect.any(String)] })
  expect(container.textContent).not.toContain("继续创建会话")
  expect(reconcileCreation).toHaveBeenCalledOnce()
  Reflect.deleteProperty(navigator, "locks")
  await submit(container)
  expect(readWebComposer("library", created!).pending).toEqual([])
  expect(create).toHaveBeenCalledTimes(1)
  expect(prompt.mock.calls[0][0]).toMatchObject({ inputID: first.id, attachmentDraftIDs: first.draftAttachmentIds, attachments: [{ assetId: "asset-a" }] })
})

it.each([false, true])("reuses the durable request in another already-open page (simultaneous=%s)", async simultaneous => {
  const { connection, prompt, reconcilePrompt, accepted } = promptConnection()
  saveWebDraft("library", "session", "shared draft")
  const element = <WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />
  const first = await mount(element)
  const second = await mount(element)

  if (simultaneous) await submit(first, second)
  else { await submit(first); await submit(second) }

  expect(new Set(prompt.mock.calls.map(([input]) => input.inputID)).size).toBe(1)
  if (!simultaneous) expect(prompt).toHaveBeenCalledTimes(1)
  expect(reconcilePrompt).toHaveBeenCalledTimes(1)
  expect(reconcilePrompt.mock.calls[0][0].inputID).toBe(prompt.mock.calls[0][0].inputID)
  expect(accepted.size).toBe(1)
  expect(readWebComposer("library", "session").pending).toEqual([])
})

it("keeps distinct drafts as separate requests and does not replace an uncertain payload", async () => {
  const { connection, prompt } = promptConnection()
  saveWebDraft("library", "session", "first draft")
  const element = <WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />
  const first = await mount(element)
  await submit(first)
  saveWebDraft("library", "session", "different draft")
  const second = await mount(element)
  await submit(second)

  expect(prompt).toHaveBeenCalledTimes(2)
  const pending = readWebComposer("library", "session").pending
  expect(pending.map(record => record.content).sort()).toEqual(["different draft", "first draft"])
  expect(new Set(pending.map(record => record.id)).size).toBe(2)
})

it("still reconciles an uncertain prompt when another page removes an earlier completed record during the read", async () => {
  const { connection, prompt, reconcilePrompt, accepted } = promptConnection()
  saveWebDraft("library", "session", "target")
  for (const id of ["first", "target"]) saveWebSubmission({
    id, libraryID: "library", sessionId: "session", content: id, items: [{ type: "text", text: id }],
    attachments: [], phase: "submitting", createdAt: 1, placement: "queue",
  })
  accepted.add("target")
  const container = await mount(<WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />)
  const get = Storage.prototype.getItem
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    const value = get.call(this, key)
    if (key === "vykor.web.composer.v1:library:session:first") this.removeItem(key)
    return value
  })
  try {
    await submit(container)
    expect(prompt).not.toHaveBeenCalled()
    expect(reconcilePrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inputID: "target" }), expect.anything())
  } finally { read.mockRestore() }
})

it("does not submit a stale page's copy after another page has cleared the accepted draft", async () => {
  const { connection, prompt } = promptConnection()
  prompt.mockImplementation(async input => ({ status: "admitted", inputID: input.inputID }))
  saveWebDraft("library", "session", "shared draft")
  const element = <WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />
  const first = await mount(element)
  const second = await mount(element)
  await submit(first)
  await submit(second)

  expect(prompt).toHaveBeenCalledTimes(1)
  expect(second.textContent).toContain("草稿已在其他页面修改")
})

it("does not allocate a fresh request without native cross-page coordination", async () => {
  const { connection, prompt } = promptConnection()
  saveWebDraft("library", "session", "unsent")
  const container = await mount(<WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />)
  Reflect.deleteProperty(navigator, "locks")
  await submit(container)

  expect(prompt).not.toHaveBeenCalled()
  expect(container.textContent).toContain("无法安全协调")
  expect(readWebComposer("library", "session").pending).toEqual([])
})

it("does not dispatch when reserving the durable request fails", async () => {
  const { connection, prompt } = promptConnection()
  saveWebDraft("library", "session", "unsent")
  const container = await mount(<WebPromptComposer connection={connection} viewSignal={connection.signal} libraryID="library" sessionId="session"
    canSend canRecover />)
  const original = Storage.prototype.setItem
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith("vykor.web.composer.v1:library:session:")) throw new Error("quota")
    return original.call(this, key, value)
  })
  try {
    await submit(container)
    expect(prompt).not.toHaveBeenCalled()
    expect(container.textContent).toContain("无法保存")
    expect(container.querySelector("textarea")!.value).toBe("unsent")
  } finally { write.mockRestore() }
})

it("reconciles the original creation from another already-open page", async () => {
  const create = vi.fn<(input: { sessionID: string }) => Promise<never>>(async () => { throw new Error("response lost after creation") })
  const reconcileCreation = vi.fn(async (input: { sessionID: string }) => ({
    status: "created", session: { id: input.sessionID, metadata: {} },
  }))
  const connection = { prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-recovery" }), signal: new AbortController().signal, create, reconcileCreation,
    models: async () => ({ model: "fixture", models: [] }),
    writeAccess: async () => ({ libraryID: "library", operations: ["create", "create.reconcile"] }),
  } as unknown as SidebarConnection
  const element = <WebSessionCreation connection={connection}
    access={{ libraryID: "library", operations: ["create", "create.reconcile"], outsideProject: true }}
    projects={[]} onCreated={() => {}} />
  const first = await mount(element)
  const second = await mount(element)
  await submit(first)
  await submit(second)

  expect(create).toHaveBeenCalledTimes(1)
  expect(reconcileCreation).toHaveBeenCalledTimes(1)
  expect(reconcileCreation.mock.calls[0][0].sessionID).toBe(create.mock.calls[0][0].sessionID)
})

it("still reconciles an uncertain creation when another page removes an earlier completed record during the read", async () => {
  const prefix = "vykor.web.creation.v1:library:"
  localStorage.setItem(prefix + "first", JSON.stringify({
    sessionID: "first", libraryID: "library", location: "current", projectId: "other",
  }))
  localStorage.setItem(prefix + "target", JSON.stringify({ sessionID: "target", libraryID: "library", location: "current" }))
  const create = vi.fn()
  const reconcileCreation = vi.fn(async (input: { sessionID: string }) => ({
    status: "created", session: { id: input.sessionID, metadata: {} },
  }))
  const connection = { prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-recovery" }), signal: new AbortController().signal, create, reconcileCreation,
    models: async () => ({ model: "fixture", models: [] }),
    writeAccess: async () => ({ libraryID: "library", operations: ["create", "create.reconcile"] }),
  } as unknown as SidebarConnection
  const container = await mount(<WebSessionCreation connection={connection}
    access={{ libraryID: "library", operations: ["create", "create.reconcile"], outsideProject: true }}
    projects={[]} onCreated={() => {}} />)
  const get = Storage.prototype.getItem
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    const value = get.call(this, key)
    if (key === prefix + "first") this.removeItem(key)
    return value
  })
  try {
    await submit(container)
    expect(create).not.toHaveBeenCalled()
    expect(reconcileCreation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionID: "target" }), expect.anything())
  } finally { read.mockRestore() }
})

it("only clears the confirmed edit ID when two pages hold different edits", async () => {
  const first: WebSessionOperation = { kind: "edit", libraryID: "library", input: { sessionID: "session", id: "edit-A", sourceMessageId: "source-A",
    items: [{ type: "text", text: "Page A original" }], attachments: [] } }
  const second: WebSessionOperation = { kind: "edit", libraryID: "library", input: { ...first.input, id: "edit-B", sourceMessageId: "source-B", items: [{ type: "text", text: "Page B replacement" }] } }
  await Promise.all([reserveWebOperation(first), reserveWebOperation(second)])
  await clearWebOperation(second)
  expect(readWebOperations("library", "session")).toEqual([first])
  const retry = await reserveWebOperation({ kind: "edit", libraryID: "library", input: { ...first.input, id: "would-be-new-ID" } })
  expect(retry).toEqual({ record: first, retry: true })
})

it("re-submits the original pending Goal payload so the daemon can resume dispatch", async () => {
  const record: WebSessionOperation = { kind: "goal.action", libraryID: "library", input: { recovery: "test-recovery", sessionID: "session", goalID: "goal",
    requestId: "pending-dispatch", expectedRevision: 1, action: "resume" } }
  await reserveWebOperation(record)
  const sequence: string[] = []
  const applyGoalAction = vi.fn(async () => { sequence.push("resubmit"); return { id: "goal", objective: "original", revision: 3, status: "active" } })
  const goalRequest = vi.fn(async () => { sequence.push("reconcile"); return { status: "pending" } })
  const connection = { prepare: async <T extends object>(input: T) => ({ ...input, recovery: "test-recovery" }), signal: new AbortController().signal, goalRequest, applyGoalAction } as unknown as SidebarConnection
  const view = { libraryID: "library", session: { id: "session", metadata: {} }, inputs: [] } as unknown as DesktopSessionView
  const container = await mount(<WebSessionControls view={view} access={{ connection, signal: connection.signal, libraryID: "library", sessionID: "session" }}
    can={() => false} recovery={{}} clearEditing={() => {}} />)
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "重试目标操作")!.click())
  expect(sequence).toEqual(["reconcile", "resubmit"])
  expect(goalRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionID: "session", requestID: "pending-dispatch", recovery: "test-recovery" }), expect.anything())
  expect(applyGoalAction).toHaveBeenCalledExactlyOnceWith(record.input, expect.anything())
  expect(container.textContent).toContain("目标已更新")
  expect(readWebOperations("library", "session")).toEqual([])
})


it("does not prepare a saved Web operation whose original scope is missing", async () => {
  const record: WebSessionOperation = { kind: "goal.action", libraryID: "library", input: {
    sessionID: "session", goalID: "goal", requestId: "missing-scope", expectedRevision: 1, action: "resume",
  } }
  await reserveWebOperation(record)
  const prepare = vi.fn(), goalRequest = vi.fn(), applyGoalAction = vi.fn()
  const connection = { prepare, signal: new AbortController().signal, goalRequest, applyGoalAction } as unknown as SidebarConnection
  const view = { libraryID: "library", session: { id: "session", metadata: {} }, inputs: [] } as unknown as DesktopSessionView
  const container = await mount(<WebSessionControls view={view} access={{ connection, signal: connection.signal, libraryID: "library", sessionID: "session" }}
    can={() => false} recovery={{}} clearEditing={() => {}} />)
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "重试目标操作")!.click())
  expect(container.textContent).toContain("无法恢复这次操作")
  expect(prepare).not.toHaveBeenCalled()
  expect(goalRequest).not.toHaveBeenCalled()
  expect(applyGoalAction).not.toHaveBeenCalled()
  expect(readWebOperations("library", "session")).toEqual([record])
})
