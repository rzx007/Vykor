// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"

// These panels do not participate in connecting, selecting, or observing a session.
vi.mock("@renderer/components/desktop/search/desktop-search-dialog", () => ({ DesktopSearchDialog: () => null }))
vi.mock("@renderer/components/desktop/tools/files/session-files", () => ({ SessionFiles: () => null }))

import WebSessionShell from "../web-session-shell"

const session = {
  id: "saved-session", cwd: "/repo", title: "Saved conversation", model: "fixture", status: "idle",
  createdAt: 1, updatedAt: 1, metadata: {},
}
const token = "vks1_" + "a".repeat(64)
const snapshot = (title: string, cursor = 1) => Response.json({
  cursor, session: { ...session, title },
  messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
})

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  localStorage.clear()
  useDesktopSessionStore.setState({ projects: [], sessions: [], archivedSessions: [] })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(() => root.unmount())
  sidebarQuery.disconnect("cleanup")
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function serve(read: (url: URL, signal: AbortSignal) => Response | Promise<Response>, writable = false): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/capabilities") return Response.json({
      serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 2, ...(writable ? { ordinarySessionPrompt: 1, ordinarySessionCreate: 1 } : {}) },
    })
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token)
    if (url.pathname === "/sessions" && init?.method !== "POST") return Response.json({ sessions: [session] })
    if (url.pathname === "/session-sidebar/projects") return Response.json({ projects: [] })
    return read(url, init!.signal!)
  })
}

function stream(signal: AbortSignal, onOpen?: (close: () => void) => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(": connected\n\n"))
      const abort = () => controller.error(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      onOpen?.(() => {
        signal.removeEventListener("abort", abort)
        controller.close()
      })
    },
  }), { headers: { "content-type": "text/event-stream" } })
}

async function edit(input: HTMLInputElement, value: string): Promise<void> {
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

async function mountAndConnect(): Promise<void> {
  await act(() => root.render(<WebSessionShell />))
  await edit(container.querySelector<HTMLInputElement>('input[type="password"]')!, token)
  await submit()
  expect(container.querySelector('form [role="status"]')?.textContent).toBe("已连接")
}

async function submit(): Promise<void> {
  await act(() => {
    container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
  })
}

async function openSaved(): Promise<void> {
  await act(() => {
    const row = [...container.querySelectorAll("button")].find(button => button.textContent === session.title)
    expect(row).toBeDefined()
    row!.click()
  })
}

function conversation(): HTMLElement {
  return container.querySelector("main > div > section")!
}

it.each(["cached", "pending"])("isolates a %s generated image on Web reopen and reconnect without crypto.randomUUID", async first => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) })
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
  const message = { id: "m1", role: "assistant", sessionId: session.id, seq: 2,
    createdAt: 1, updatedAt: 1, metadata: {} }
  const part = { id: "p1", messageId: message.id, sessionId: session.id, seq: 3, type: "text",
    status: "completed", createdAt: 1, updatedAt: 1, mediaType: "image/png", sizeBytes: atob(png).length,
    metadata: { generatedImage: true, modelGeneration: { generationId: "g1", attempt: 1, committed: true } } }
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  // jsdom has no layout engine. Keep the real virtual transcript in a measured viewport.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)
  const makeUrl = vi.fn(() => `blob:generated-${makeUrl.mock.calls.length}`)
  const revoke = vi.fn()
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: makeUrl })
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke })
  const requests: AbortSignal[] = []
  const late = Promise.withResolvers<Response>()
  const imagePart = () => Response.json({ part: { ...part, output: png } })
  let closeStream: (() => void) | undefined
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") return Response.json({
      cursor: 3, session, messages: [{ ...message, id: "user", role: "user", seq: 1 }, message],
      parts: [part], inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
    })
    if (url.pathname === "/sessions/saved-session/messages/m1/parts/p1") {
      requests.push(signal)
      return requests.length === 1 && first === "pending" ? late.promise : imagePart()
    }
    expect(url.pathname).toBe("/events/stream")
    return stream(signal, close => { closeStream = close })
  })

  expect(window.desktop).toBeUndefined()
  await mountAndConnect()
  await openSaved()
  const image = () => conversation()?.querySelector('img[alt="生成的图片"]')?.getAttribute("src")
  expect(requests).toHaveLength(1)
  const oldUrl = image()
  expect(oldUrl).toBe(first === "cached" ? "blob:generated-1" : undefined)

  await openSaved()
  expect(requests[0]?.aborted).toBe(true)
  await act(async () => { late.resolve(imagePart()) })
  const reopened = first === "cached" ? "blob:generated-2" : "blob:generated-1"
  expect(image()).toBe(reopened)
  expect(requests).toHaveLength(2)
  if (oldUrl) expect(revoke).toHaveBeenCalledWith(oldUrl)

  await act(() => closeStream!())
  expect(image()).toBeUndefined()
  expect(revoke).toHaveBeenCalledWith(reopened)
  // The next valid snapshot authorizes a fresh read, even though the IDs match.
  await act(() => new Promise(resolve => setTimeout(resolve, 325)))
  expect(requests).toHaveLength(3)
  const recovered = image()
  expect(recovered).toBe(first === "cached" ? "blob:generated-3" : "blob:generated-2")
  await act(() => sidebarQuery.disconnect("撤权"))
  expect(conversation()).toBeNull()
  expect(revoke).toHaveBeenCalledWith(recovered)
})

it("requires a current snapshot before opening a stream on a same-session reopen", async () => {
  let cursor = 5
  const liveCursors: string[] = []
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname.endsWith("/state")) return snapshot(`Revision ${cursor}`, cursor)
    expect(url.pathname).toBe("/events/stream")
    liveCursors.push(url.searchParams.get("cursor")!)
    return stream(signal)
  })
  await mountAndConnect()
  await openSaved()
  expect(conversation().querySelector("h2")?.textContent).toBe("Revision 5")
  cursor = 1
  await openSaved()
  expect(conversation().textContent).toMatch(/快照/)
  expect(conversation().textContent).not.toContain("Revision 1")
  expect(liveCursors).toEqual(["5"])
  cursor = 6
  await openSaved()
  expect(conversation().querySelector("h2")?.textContent).toBe("Revision 6")
  expect(liveCursors).toEqual(["5", "6"])
})

it("refreshes the same selected conversation after its initial library read fails", async () => {
  // Keeping the same connection and session ID must not keep a failed observer forever.
  let libraries = 0
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return ++libraries === 1
      ? Response.json({ error: "temporary library failure" }, { status: 503 })
      : Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") return snapshot("Recovered conversation")
    expect(url.pathname).toBe("/events/stream")
    return stream(signal)
  })
  await mountAndConnect()
  await openSaved()
  expect(conversation().textContent).toContain("temporary library failure")
  const connection = sidebarQuery.connection
  const revision = sidebarQuery.revision()

  await submit()

  expect(sidebarQuery.connection).toBe(connection)
  expect(sidebarQuery.revision()).toBe(revision)
  expect(conversation().querySelector("h2")?.textContent).toBe("Recovered conversation")
  expect(conversation().textContent).toContain("只读会话")
  expect(conversation().textContent).not.toContain("temporary library failure")
})

it("keeps the user's selected conversation when an earlier creation returns late", async () => {
  let finishCreation!: (response: Response) => void
  let createdId = ""
  const creation = new Promise<Response>(resolve => { finishCreation = resolve })
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name: string, action: () => unknown) => action(),
  } })
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/write-access") return Response.json({
      libraryID: "same-library", operations: ["create", "create.reconcile"], outsideProject: true,
    })
    if (url.pathname === "/session-sidebar/models") return Response.json({ model: "fixture", models: [] })
    if (url.pathname === "/sessions") {
      const key = Object.keys(localStorage).find(key => key.startsWith("vykor.web.creation.v1:"))!
      createdId = JSON.parse(localStorage.getItem(key)!).sessionID
      return creation
    }
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname.endsWith("/state")) return snapshot("Selected saved conversation")
    expect(url.pathname).toBe("/events/stream")
    return stream(signal)
  }, true)
  try {
    await mountAndConnect()
    await act(() => container.querySelector<HTMLDetailsElement>("aside details")!.open = true)
    await act(async () => { container.querySelector<HTMLFormElement>("aside form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    expect(createdId).toMatch(/^ordinary-/)
    await openSaved()

    await act(async () => { finishCreation(Response.json({ status: "created", session: {
      ...session, id: createdId, title: "New conversation",
    } })) })

    expect(conversation().querySelector("h2")?.textContent).toBe("Selected saved conversation")
    expect(useDesktopSessionStore.getState().sessions.some(item => item.id === createdId)).toBe(true)
  } finally { Reflect.deleteProperty(navigator, "locks") }
})

it("opens a newly created conversation after reselecting the current conversation", async () => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name: string, action: () => unknown) => action(),
  } })
  let createdId = ""
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/write-access") return Response.json({
      libraryID: "same-library", operations: ["create", "create.reconcile"], outsideProject: true,
    })
    if (url.pathname === "/session-sidebar/models") return Response.json({ model: "fixture", models: [] })
    if (url.pathname === "/sessions") {
      const key = Object.keys(localStorage).find(key => key.startsWith("vykor.web.creation.v1:"))!
      createdId = JSON.parse(localStorage.getItem(key)!).sessionID
      return Response.json({ status: "created", session: { ...session, id: createdId, title: "New conversation" } })
    }
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname.endsWith("/state")) return Response.json({
      cursor: 1, session: { ...session, ...(url.pathname.includes(createdId) && createdId
        ? { id: createdId, title: "New conversation" } : {}) },
      messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
    })
    expect(url.pathname).toBe("/events/stream")
    return stream(signal)
  }, true)
  try {
    await mountAndConnect()
    await openSaved()
    await openSaved()
    await act(async () => { container.querySelector<HTMLFormElement>("aside form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    expect(conversation().querySelector("h2")?.textContent).toBe("New conversation")
  } finally { Reflect.deleteProperty(navigator, "locks") }
})

it.each(["snapshot", "error"])("ignores a late old %s after refreshing the selected conversation", async late => {
  // Removing cancellation on refresh would let an old read outlive the user's retry.
  let finishOld!: (response: Response) => void
  const old = new Promise<Response>(resolve => { finishOld = resolve })
  let oldSignal: AbortSignal | undefined
  let snapshots = 0
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") {
      if (++snapshots === 1) { oldSignal = signal; return old }
      return snapshot("Current conversation")
    }
    expect(url.pathname).toBe("/events/stream")
    return stream(signal)
  })
  await mountAndConnect()
  await openSaved()
  expect(oldSignal?.aborted).toBe(false)
  expect(conversation().textContent).toContain("正在读取会话")

  await submit()

  expect(oldSignal?.aborted).toBe(true)
  expect(conversation().querySelector("h2")?.textContent).toBe("Current conversation")
  await act(() => finishOld(late === "snapshot" ? snapshot("Stale conversation")
    : Response.json({ error: "late old failure" }, { status: 503 })))
  expect(conversation().querySelector("h2")?.textContent).toBe("Current conversation")
  expect(conversation().textContent).toContain("只读会话")
  expect(conversation().textContent).not.toContain("late old failure")
})

it("cancels the previous live stream on refresh without showing a false error", async () => {
  let oldSignal: AbortSignal | undefined
  let streams = 0
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") return snapshot("Current conversation")
    expect(url.pathname).toBe("/events/stream")
    if (++streams === 1) oldSignal = signal
    return stream(signal)
  })
  await mountAndConnect()
  await openSaved()
  const connection = sidebarQuery.connection
  expect(oldSignal?.aborted).toBe(false)

  await submit()

  expect(oldSignal?.aborted).toBe(true)
  expect(connection?.signal.aborted).toBe(false)
  expect(sidebarQuery.connection).toBe(connection)
  expect(conversation().querySelector('[role="status"]')?.textContent).toBe("只读会话")
  expect(streams).toBe(2)
})

it("clears the loaded conversation and reports when its session is deleted from the live stream", async () => {
  // 目标被删除后必须清掉旧视图，不能把订阅正常结束当作仍可读取。
  let events!: ReadableStreamDefaultController<Uint8Array>
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") return snapshot("Loaded before deletion")
    expect(url.pathname).toBe("/events/stream")
    expect(url.searchParams.get("sessionId")).toBe("saved-session")
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        events = controller
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
      },
    }), { headers: { "content-type": "text/event-stream" } })
  })
  await mountAndConnect()
  await openSaved()
  expect(conversation().querySelector("h2")?.textContent).toBe("Loaded before deletion")
  expect(conversation().querySelector('[data-slot="message-scroller"]')).not.toBeNull()
  const connection = sidebarQuery.connection

  await act(() => {
    const deleted = {
      id: "deleted-event", seq: 2, schemaVersion: 1, type: "session.deleted", createdAt: 2,
      payload: { sessionIds: ["saved-session"] },
    }
    events.enqueue(new TextEncoder().encode(`id: 2\nevent: session.deleted\ndata: ${JSON.stringify(deleted)}\n\n`))
  })

  expect(conversation().querySelector('[role="status"]')?.textContent).toMatch(/已删除|不可用/)
  expect(conversation().querySelector('[data-slot="message-scroller"]')).toBeNull()
  expect(conversation().textContent).not.toContain("Loaded before deletion")
  expect(sidebarQuery.connection).toBe(connection)
  expect(connection?.signal.aborted).toBe(false)
})
