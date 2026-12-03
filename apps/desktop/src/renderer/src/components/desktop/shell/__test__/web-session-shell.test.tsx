// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { saveWebDraft } from "@renderer/stores/desktop-session/web-composer-recovery"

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

function serve(
  read: (url: URL, signal: AbortSignal) => Response | Promise<Response>,
  writable = false,
  activity = false,
  list = (): Response | Promise<Response> => Response.json({ sessions: [session] })
): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/capabilities") return Response.json({
      serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 2, ...(writable ? { ordinarySessionPrompt: 1, ordinarySessionCreate: 1 } : {}),
        ...(activity ? { scopedSessionActivity: 1 } : {}) },
    })
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token)
    if (url.pathname === "/sessions" && init?.method !== "POST") return list()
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
  await act(async () => {
    const row = [...container.querySelectorAll("button")].find(button => button.textContent === session.title)
    expect(row).toBeDefined()
    row!.click()
    await import("../web-conversation")
  })
}

function creationDetails(): HTMLDetailsElement {
  const summary = [...container.querySelectorAll("summary")].find(
    (element) => element.textContent === "新建会话"
  )!
  return summary.closest("details")!
}

async function openCreation(details = creationDetails()): Promise<HTMLFormElement> {
  await act(async () => {
    details.open = true
    details.dispatchEvent(new Event("toggle"))
    await import("../web-session-creation")
  })
  return details.querySelector("form")!
}

function conversation(): HTMLElement {
  return container.querySelector("main > div > section")!
}

it("activates session creation on first expansion and keeps its draft when collapsed", async () => {
  serve((url) => {
    if (url.pathname === "/session-sidebar/write-access") return Response.json({
      libraryID: "same-library", operations: ["create", "create.reconcile"],
    })
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname === "/session-sidebar/models") return Response.json({ models: [] })
    throw new Error("Unexpected request: " + url.pathname)
  }, true)
  await mountAndConnect()

  const details = creationDetails()
  expect(Boolean(details.querySelector("form"))).toBe(false)
  await openCreation(details)

  const draft = details.querySelector<HTMLTextAreaElement>("textarea")!
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft, "仍在输入")
    draft.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(() => {
    details.open = false
    details.dispatchEvent(new Event("toggle"))
    details.open = true
    details.dispatchEvent(new Event("toggle"))
  })
  expect(details.querySelector("textarea")).toBe(draft)
  expect(draft.value).toBe("仍在输入")
})

it("offers a side chat from a writable ordinary conversation without a preload", async () => {
  const warnings = vi.spyOn(console, "error")
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/write-access") return Response.json({
      libraryID: "same-library", clientID: "11111111-1111-4111-8111-111111111111",
      operations: ["create", "prompt", "prompt.reconcile", "auxiliary.destroy"],
    })
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname.endsWith("/state")) return snapshot(session.title)
    if (url.pathname === "/events/stream") return stream(signal)
    throw new Error("Unexpected request: " + url.pathname)
  }, true)
  await mountAndConnect()
  await openSaved()
  expect([...conversation().querySelectorAll("button")].find(button => button.textContent === "侧边聊天")).toBeDefined()
  expect(warnings.mock.calls.some(call => String(call[0]).includes("same key"))).toBe(false)
})

it("removes the selected conversation when the refreshed activity baseline omits it", async () => {
  let activityStreams = 0
  let closeActivity!: () => void
  let conversationSignal: AbortSignal | undefined
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "same-library" })
    if (url.pathname.endsWith("/state")) return snapshot(session.title)
    if (url.pathname === "/events/stream") {
      conversationSignal = signal
      return stream(signal)
    }
    expect(url.pathname).toBe("/session-sidebar/activity")
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const cursor = ++activityStreams
        const data = { libraryID: "same-library", cursor, delivery: "baseline",
          sessions: cursor === 1 ? [{ session, executionState: "running", activitySeq: 1, updatedAt: 1 }] : [] }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`))
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
        closeActivity = () => controller.close()
      },
    }), { headers: { "content-type": "text/event-stream" } })
  }, false, true)
  await mountAndConnect()
  await openSaved()
  expect(conversation().querySelector("h2")?.textContent).toBe(session.title)
  expect(useDesktopSessionStore.getState().activity.sessions[session.id]?.executionState).toBe("running")
  await act(() => closeActivity())
  await act(() => new Promise(resolve => setTimeout(resolve, 325)))
  expect(conversation()).toBeNull()
  expect(conversationSignal?.aborted).toBe(true)
  expect(useDesktopSessionStore.getState().sessions).toEqual([])
})

it.each(["directory", "permissions"])("keeps the activity-refreshed sidebar when the initial %s arrives late", async delay => {
  const libraryID = "sidebar-library"
  const newSession = { ...session, id: "new-session", title: "A new conversation", updatedAt: 2 }
  const initialResult = Promise.withResolvers<Response>()
  const currentAccess = () => Response.json({ libraryID, operations: [] })
  const firstDirectory = () => Response.json({ sessions: [session] })
  let listCalls = 0
  let emitNewSession!: () => void
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: libraryID })
    if (url.pathname === "/session-sidebar/write-access")
      return delay === "permissions" ? initialResult.promise : currentAccess()
    expect(url.pathname).toBe("/session-sidebar/activity")
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const enqueue = (record: typeof session, cursor: number, delivery: "baseline" | "live") => {
          const data = {
            libraryID, cursor, delivery,
            ...(delivery === "live" && { eventType: "session.created" }),
            sessions: [{ session: record, executionState: "idle", activitySeq: cursor, updatedAt: cursor }],
          }
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`))
        }
        enqueue(session, 1, "baseline")
        emitNewSession = () => enqueue(newSession, 2, "live")
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
      },
    }), { headers: { "content-type": "text/event-stream" } })
  }, true, true, () => {
    if (++listCalls === 1) return delay === "directory" ? initialResult.promise : firstDirectory()
    return Response.json({ sessions: [session, newSession] })
  })

  await act(() => root.render(<WebSessionShell />))
  await edit(container.querySelector<HTMLInputElement>('input[type="password"]')!, token)
  await submit()
  expect(container.querySelector('form button[type="submit"]')).toHaveProperty("disabled", true)
  await act(() => emitNewSession())
  expect(container.querySelector("aside")?.textContent).toContain(newSession.title)

  await act(() => initialResult.resolve(delay === "directory" ? firstDirectory() : currentAccess()))
  expect(container.querySelector('form [role="status"]')?.textContent).toBe("已连接")
  expect(container.querySelector("aside")?.textContent).toContain(newSession.title)
})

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

it("cancels a queued send and a pending control when the session stream reconnects", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const locked = Promise.withResolvers<void>()
  let delayLock = true
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name: string, action: () => unknown) => { if (delayLock) await locked.promise; return action() },
  } })
  saveWebDraft("library", session.id, "原草稿")
  let closeStream!: () => void
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return Response.json({ id: "library" })
    if (url.pathname === "/session-sidebar/write-access") return Response.json({
      libraryID: "library", operations: ["prompt", "prompt.reconcile", "interrupt"],
    })
    if (url.pathname.endsWith("/state")) return Response.json({
      cursor: 1, session, messages: [], parts: [], inputs: [], permissions: [], tasks: [], attempts: [],
      runs: [{ id: "run", sessionId: session.id, status: "running", createdAt: 1, updatedAt: 1, metadata: {} }],
    })
    expect(url.pathname).toBe("/events/stream")
    return stream(signal, close => { closeStream = close })
  }, true)
  try {
    await mountAndConnect()
    await openSaved()
    const client = sidebarQuery.connection!
    const interrupted = Promise.withResolvers<Awaited<ReturnType<typeof client.interrupt>>>()
    const stop = vi.spyOn(client, "interrupt").mockReturnValue(interrupted.promise)
    const prompt = vi.spyOn(client, "prompt").mockImplementation(async input => ({
      status: "admitted", sessionID: session.id, inputID: input.inputID!, runID: "new-run",
    }))
    const button = (label: string) => [...conversation().querySelectorAll("button")].find(item => item.textContent === label)
    await act(() => { button("发送")!.click(); button("停止当前运行")!.click() })
    expect(stop).toHaveBeenCalledOnce()
    const originalControl = stop.mock.calls[0]![1]!.signal!
    await act(() => closeStream())
    expect(originalControl.aborted).toBe(true)
    expect(button("停止当前运行")?.disabled ?? true).toBe(true)
    expect(button("发送")?.disabled ?? true).toBe(true)
    await act(() => new Promise(resolve => setTimeout(resolve, 325)))
    await act(async () => { delayLock = false; locked.resolve(); interrupted.resolve({ interrupted: true, queuedRunIds: [] }) })
    expect(prompt).not.toHaveBeenCalled()
    expect(button("停止当前运行")?.disabled).toBe(false)
    expect(conversation().querySelector("textarea")?.value).toBe("原草稿")
    await act(async () => {
      button("发送")!.click()
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce())
    })
    expect(conversation().textContent).toContain("消息已受理")
  } finally { await act(async () => { locked.resolve() }); Reflect.deleteProperty(navigator, "locks") }
})

it("refreshes the same selected conversation after its initial library read fails", async () => {
  // Keeping the same connection and session ID must not keep a failed observer forever.
  let rejectSelectedLibrary = false
  serve((url, signal) => {
    if (url.pathname === "/session-sidebar/library") return rejectSelectedLibrary
      ? Response.json({ error: "library unavailable for this read" }, { status: 404 })
      : Response.json({ id: "same-library" })
    if (url.pathname === "/sessions/saved-session/state") return snapshot("Recovered conversation")
    expect(url.pathname).toBe("/events/stream")
    return stream(signal)
  })
  await mountAndConnect()
  // The directory binds the library too. Fail only after that succeeds.
  rejectSelectedLibrary = true
  await openSaved()
  expect(conversation().textContent).toContain("library unavailable for this read")
  const connection = sidebarQuery.connection
  const revision = sidebarQuery.revision()

  rejectSelectedLibrary = false
  await submit()

  expect(sidebarQuery.connection).toBe(connection)
  expect(sidebarQuery.revision()).toBe(revision)
  expect(conversation().querySelector("h2")?.textContent).toBe("Recovered conversation")
  expect(conversation().textContent).toContain("只读会话")
  expect(conversation().textContent).not.toContain("library unavailable for this read")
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
    const form = await openCreation()
    await act(async () => { form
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
    const form = await openCreation()
    await act(async () => { form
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
