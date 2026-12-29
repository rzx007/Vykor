// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { DesktopExtensionsAPI } from "@shared/desktop-extension-types"
import { bindFramePort, type FrameInputs } from "../port"

const ready = { type: "vykor.desktop.ready", version: 1 }
let tick: (() => void) | undefined
let frame: HTMLIFrameElement
let send: ReturnType<typeof vi.fn>
let port: {
  postMessage: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  onmessage?: (event: MessageEvent) => void
}
let inputs: FrameInputs
let handshake: ReturnType<typeof vi.fn>
let request: ReturnType<typeof vi.fn>
let discardSessionAction: ReturnType<typeof vi.fn>
let session: ReturnType<typeof bindFramePort>
let changeCatalog: (snapshot: NonNullable<FrameInputs["catalog"]>) => void
let sessionChanged: (event: { bindingId: string }) => void
let pageEvent: Parameters<DesktopExtensionsAPI["onPageEvent"]>[0]

function announce(source: Window | null, origin = "null") {
  window.dispatchEvent(new MessageEvent("message", { data: ready, source, origin }))
}
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  frame = document.body.appendChild(document.createElement("iframe"))
  send = vi.fn()
  frame.contentWindow!.postMessage = send
  port = { postMessage: vi.fn(), close: vi.fn() }
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port
      port2 = {}
    }
  )
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    tick = callback
    return 1
  })
  tick = undefined
  inputs = {
    connected: true,
    collapsed: false,
    open: vi.fn(),
    close: vi.fn(),
    context: { theme: "dark", reducedMotion: false, page: "start" },
    surface: { width: 64, height: 64, pixelRatio: 1, visible: true },
  }
  handshake = vi.fn().mockResolvedValue("ready")
  request = vi.fn().mockImplementation(async ({ context }) => context)
  discardSessionAction = vi.fn().mockResolvedValue(undefined)
  session = bindFramePort(
    frame,
    "binding",
    { handshake, request, discardSessionAction, onPageEvent(listener: typeof pageEvent) {
      pageEvent = listener
      return () => {}
    }, onSessionChanged(listener: typeof sessionChanged) {
      sessionChanged = listener
      return () => {}
    } } as unknown as DesktopExtensionsAPI,
    () => inputs,
    vi.fn(),
    listener => { changeCatalog = listener; return () => {} }
  )
})
afterEach(() => {
  session.dispose()
  frame.remove()
  vi.unstubAllGlobals()
})

it("hands one port to its actual sandboxed frame after Main claims the served binding", async () => {
  announce(window)
  announce(frame.contentWindow, "https://example.invalid")
  expect(handshake).not.toHaveBeenCalled()
  announce(frame.contentWindow)
  announce(frame.contentWindow)
  expect(send).not.toHaveBeenCalled()
  await flush()
  expect(handshake).toHaveBeenCalledExactlyOnceWith({ bindingId: "binding" })
  expect(send).toHaveBeenCalledOnce()
})

it("delivers the pending action only after connecting the authorized page", async () => {
  inputs.pageAI = { model: ["generate"] }
  const action = { event: "activation", message: "opaque" }
  handshake.mockImplementationOnce(async () => {
    pageEvent({ bindingId: "binding", data: action })
    pageEvent({ bindingId: "other", data: { event: "activation", message: "foreign" } })
    return "ready"
  })
  window.dispatchEvent(new MessageEvent("message", {
    data: { type: "vykor.plugin-view.ready", version: 2 }, source: frame.contentWindow, origin: "null",
  }))
  await flush()
  expect(port.postMessage.mock.calls).toEqual([
    [{ version: 2, event: "connected", desktop: true, pageAI: inputs.pageAI }],
    [{ version: 2, ...action }],
  ])
})

it("drops a late handshake and closes its listener when the owning frame leaves", async () => {
  announce(frame.contentWindow)
  session.dispose()
  await flush()
  expect(send).not.toHaveBeenCalled()
})

it("drops a late session reply as soon as the original SDK read scope is revoked", async () => {
  const controller = new AbortController()
  inputs.scope = "first"
  inputs.sessionSignal = controller.signal
  session.update()
  announce(frame.contentWindow)
  await flush()
  const reply = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(reply.promise)
  port.onmessage!(new MessageEvent("message", {
    data: { version: 1, id: "messages", method: "session.readMessages" },
  }))
  expect(request).toHaveBeenCalledTimes(1)
  controller.abort()
  reply.resolve({ messages: [{ text: "stale content" }] })
  await flush()
  expect(port.postMessage).not.toHaveBeenCalled()
})

it("keeps a visible floating frame from reading Main without a current SDK session", async () => {
  inputs.sessionSignal = new AbortController().signal
  inputs.scope = "old"
  session.update()
  announce(frame.contentWindow)
  await flush()
  port.onmessage!({ data: { id: "subscribe", version: 1, method: "session.subscribe" } } as MessageEvent)
  await flush()
  inputs.scope = null
  inputs.sessionSignal = undefined
  session.update()
  request.mockClear().mockResolvedValue({ messages: ["old contents"] })
  port.postMessage.mockClear()
  sessionChanged({ bindingId: "binding" })
  port.onmessage!({ data: { id: "messages", version: 1, method: "session.readMessages" } } as MessageEvent)
  await flush()
  expect(request).not.toHaveBeenCalled()
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ id: "messages", version: 1, error: expect.any(String) })
  port.onmessage!({ data: { id: "theme", version: 1, method: "context.read" } } as MessageEvent)
  await flush()
  expect(request).toHaveBeenCalledOnce()
})

it("lets a following floating frame read and subscribe to the confirmed empty route", async () => {
  Object.assign(inputs, { scope: null, emptySessionRoute: true })
  session.update()
  announce(frame.contentWindow)
  await flush()
  request.mockResolvedValueOnce(null).mockResolvedValueOnce({ cursor: null })

  port.onmessage!({ data: { id: "summary", version: 1, method: "session.readSummary" } } as MessageEvent)
  port.onmessage!({ data: { id: "subscribe", version: 1, method: "session.subscribe" } } as MessageEvent)
  port.onmessage!({ data: { id: "messages", version: 1, method: "session.readMessages" } } as MessageEvent)
  await flush()

  expect(request.mock.calls.map(([input]) => input.request.method)).toEqual([
    "session.readSummary", "session.subscribe",
  ])
  expect(port.postMessage).toHaveBeenCalledWith({ id: "summary", version: 1, result: null })
  expect(port.postMessage).toHaveBeenCalledWith({ id: "subscribe", version: 1, result: { cursor: null } })
  expect(port.postMessage).toHaveBeenCalledWith({ id: "messages", version: 1, error: expect.any(String) })
})

it("clears the current session in a subscribed floating frame when the route becomes empty", async () => {
  inputs.scope = "chat"
  inputs.sessionSignal = new AbortController().signal
  session.update()
  announce(frame.contentWindow)
  await flush()
  request.mockResolvedValueOnce({ cursor: 17 })
  port.onmessage!(new MessageEvent("message", {
    data: { id: "subscribe", version: 1, method: "session.subscribe" },
  }))
  await flush()
  expect(port.postMessage).toHaveBeenCalledWith({ id: "subscribe", version: 1, result: { cursor: 17 } })

  Object.assign(inputs, { scope: null, emptySessionRoute: true, sessionSignal: undefined })
  session.update()
  request.mockResolvedValueOnce({ cursor: 17 }).mockResolvedValueOnce({ cursor: null })
  sessionChanged({ bindingId: "binding" })
  await flush()
  expect(port.postMessage).not.toHaveBeenCalledWith({ event: "session", version: 1, value: { cursor: 17 } })
  sessionChanged({ bindingId: "binding" })
  await flush()
  expect(port.postMessage).toHaveBeenCalledWith({ event: "session", version: 1, value: { cursor: null } })
})

it("keeps an old summary and cursor out of the confirmed empty route", async () => {
  Object.assign(inputs, { scope: null, emptySessionRoute: true })
  session.update()
  announce(frame.contentWindow)
  await flush()
  request.mockResolvedValueOnce({ title: "old chat" }).mockResolvedValueOnce({ cursor: 17 })

  port.onmessage!({ data: { id: "summary", version: 1, method: "session.readSummary" } } as MessageEvent)
  port.onmessage!({ data: { id: "subscribe", version: 1, method: "session.subscribe" } } as MessageEvent)
  await flush()

  expect(port.postMessage.mock.calls).toEqual([
    [{ id: "summary", version: 1, error: expect.any(String) }],
    [{ id: "subscribe", version: 1, error: expect.any(String) }],
  ])
})

it("remembers a ready frame while the catalog is offline and connects it on resume", async () => {
  inputs.connected = false
  session.update()
  announce(frame.contentWindow)
  await flush()
  expect(handshake).not.toHaveBeenCalled()
  inputs.connected = true
  session.update()
  await flush()
  expect(handshake).toHaveBeenCalledExactlyOnceWith({ bindingId: "binding" })
  expect(send).toHaveBeenCalledOnce()
})

it("resumes a completed Main handshake without claiming the binding a second time", async () => {
  let finish!: (result: "ready") => void
  handshake.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  announce(frame.contentWindow)
  inputs.connected = false
  session.update()
  finish("ready")
  await flush()
  expect(send).not.toHaveBeenCalled()
  inputs.connected = true
  session.update()
  await flush()
  expect(handshake).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
})

it("keeps the ready signal if Main reports an outage before the refreshed window snapshot arrives", async () => {
  handshake.mockResolvedValueOnce("offline")
  announce(frame.contentWindow)
  await flush()
  expect(send).not.toHaveBeenCalled()
  inputs.connected = false
  session.update()
  inputs.connected = true
  session.update()
  await flush()
  expect(handshake).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledOnce()
})

it("retries the handshake if the host disconnects and reconnects before the failure arrives", async () => {
  let reject!: (error: Error) => void
  handshake.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
  announce(frame.contentWindow)
  inputs.connected = false
  session.update()
  inputs.connected = true
  session.update()
  reject(new Error("connection closed"))
  await flush()
  expect(handshake).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledOnce()
})

it("stops collapsed subscriptions, rechecks on resume, and discards results after disconnect", async () => {
  announce(frame.contentWindow)
  await flush()
  port.onmessage!({ data: { id: "1", version: 1, method: "context.subscribe" } } as MessageEvent)
  await flush()
  expect(port.postMessage).toHaveBeenCalledWith({ version: 1, id: "1", result: inputs.context })
  inputs.collapsed = true
  inputs.context = { ...inputs.context, page: "settings" }
  tick!()
  expect(request).toHaveBeenCalledTimes(1)
  inputs.collapsed = false
  session.update()
  tick!()
  expect(request).toHaveBeenCalledTimes(2)
  inputs.connected = false
  await flush()
  expect(port.postMessage).toHaveBeenCalledTimes(1)
})

it("cancels a pending view action on teardown and refuses a non-JSON payload", async () => {
  announce(frame.contentWindow)
  await flush()
  port.onmessage!({
    data: { id: "x", version: 1, method: "state.write", params: { value: new Map() } },
  } as MessageEvent)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValue({ key: { id: "timer", pluginId: "test", sourceKey: "source" } })
  port.onmessage!({
    data: { id: "2", version: 1, method: "view.open", params: { id: "timer" } },
  } as MessageEvent)
  session.dispose()
  await flush()
  expect(inputs.open).not.toHaveBeenCalled()
})

it("does not deliver an older result after a disconnect and reconnect to the same source", async () => {
  announce(frame.contentWindow)
  await flush()
  port.onmessage!({ data: { id: "pending", version: 1, method: "state.read" } } as MessageEvent)
  inputs.connected = false
  session.update()
  inputs.connected = true
  session.update()
  await flush()
  expect(request).toHaveBeenCalledTimes(1)
  expect(port.postMessage).not.toHaveBeenCalled()
})

it("ends a pending draft confirmation without exposing the previous session's result", async () => {
  inputs.sessionSignal = new AbortController().signal
  announce(frame.contentWindow)
  await flush()
  inputs.scope = "first"
  session.update()
  let complete!: (result: unknown) => void
  request.mockImplementation(() => new Promise(resolve => { complete = resolve }))
  inputs.handleAction = vi.fn()
  port.onmessage!({ data: { id: "draft", version: 1, method: "composer.insert", params: { text: "draft" } } } as MessageEvent)
  inputs.scope = "second"
  session.update()
  complete({ actionId: "old", sessionId: "first" })
  await flush()
  expect(inputs.handleAction).not.toHaveBeenCalled()
  expect(discardSessionAction).toHaveBeenCalledExactlyOnceWith({ bindingId: "binding", actionId: "old" })
  expect(port.postMessage.mock.calls).toEqual([[{ version: 1, id: "draft", error: "草稿请求已取消" }]])
})

it("drops a successful Main read and cancels an open draft confirmation on a catalog revision", async () => {
  inputs.sessionSignal = new AbortController().signal
  inputs.catalog = { online: true, revision: 1, connectionGeneration: 1 }
  session.update()
  announce(frame.contentWindow)
  await flush()
  let confirmSignal: AbortSignal | undefined
  let confirm!: (success: boolean) => void
  inputs.handleAction = (_method, _action, _text, signal) => {
    confirmSignal = signal
    return new Promise(resolve => { confirm = resolve })
  }
  request.mockResolvedValueOnce({ actionId: "action", sessionId: "chat" })
  port.onmessage!({ data: { id: "draft", version: 1, method: "composer.insert", params: { text: "draft" } } } as MessageEvent)
  await flush()
  let deliver!: (value: unknown) => void
  request.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve }))
  port.onmessage!({ data: { id: "pending", version: 1, method: "state.read" } } as MessageEvent)
  changeCatalog({ ...inputs.catalog, online: false })
  changeCatalog({ ...inputs.catalog, revision: 2 })
  expect(confirmSignal?.aborted).toBe(true)
  deliver("late private state")
  confirm(true)
  await flush()
  expect(port.postMessage.mock.calls).toEqual([[{ version: 1, id: "draft", error: "草稿请求已取消" }]])
})
