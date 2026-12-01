// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { readWebComposer, saveWebDraft, saveWebSubmission } from "@renderer/stores/desktop-session/web-composer-recovery"
import { WebPromptComposer } from "../web-prompt-composer"
import { WebSessionCreation } from "../web-session-creation"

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
    connection: { signal: new AbortController().signal, prompt, reconcilePrompt,
      writeAccess: async () => ({ libraryID: "library", operations: ["prompt", "prompt.reconcile"] }),
    } as unknown as SidebarConnection,
    prompt, reconcilePrompt, accepted,
  }
}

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
  const connection = { signal: new AbortController().signal, create, reconcileCreation,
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
  const connection = { signal: new AbortController().signal, create, reconcileCreation,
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
