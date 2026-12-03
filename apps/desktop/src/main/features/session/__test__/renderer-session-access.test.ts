import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import { IpcEvents } from "@shared/ipc-channels"
import { WindowSessionBindings } from "../window-session-bindings"
import { rendererSessionAccess } from "../renderer-session-access"

function registration() {
  const cancel = vi.fn()
  const stream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const response = new Response(new ReadableStream({ start: stream.resolve, cancel }))
  return {
    response, cancel,
    ready: async (heartbeat = "") =>
      (await stream.promise).enqueue(new TextEncoder().encode("ready\n" + heartbeat)),
    close: async () => (await stream.promise).close(),
  }
}

const session = () => ({ webRequest: {
  onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn(), onErrorOccurred: vi.fn(),
} })
const windowOwner = (id: number) => Object.assign(new EventEmitter(), {
  id, mainFrame: { url: "vykor-desktop://app/index.html#/" }, session: session(),
  isDestroyed: () => false, send: vi.fn(),
})

function fixture(observe?: Parameters<typeof rendererSessionAccess>[4]) {
  const owner = windowOwner(77)
  let primary = owner
  const ctx = { paths: {}, windowManager: { getMain: () => ({ webContents: primary }) } } as never
  const event = { sender: owner, senderFrame: owner.mainFrame } as never
  const request = vi.fn()
  const getTransport = vi.fn(async () => ({
    baseUrl: "http://127.0.0.1:4310", token: "instance-token", requestResponse: request,
  }))
  const bindings = new WindowSessionBindings()
  const clients = {
    getClient: vi.fn(async () => ({})), onInvalidated: vi.fn(), invalidateIfDaemonReplaced: vi.fn(),
  }
  const connect = rendererSessionAccess(
    ctx, clients as never, getTransport as never, value => bindings.documentSignal(value), observe
  )
  return { connect, event, owner, request, clients, setPrimary: (next: typeof owner) => { primary = next } }
}

it("accepts registration with a coalesced heartbeat and releases the trusted window on navigation", async () => {
  const observe = vi.fn()
  const f = fixture(observe)
  const stream = registration()
  f.request.mockResolvedValue(stream.response)
  const first = f.connect(f.event)
  expect(f.connect(f.event)).toBe(first)
  await stream.ready("\n")
  const access = await first
  expect(Object.keys(access.connection).sort()).toEqual(["baseUrl", "connectionId"])
  const data = JSON.parse(f.request.mock.calls[0]![1].body)
  expect(data).toEqual({
    origin: "vykor-desktop://app", clientId: access.connection.connectionId,
  })
  expect(f.request).toHaveBeenCalledExactlyOnceWith("/session-access/desktop", expect.objectContaining({
    method: "POST", signal: access.signal, redirect: "error",
  }))
  expect(observe).toHaveBeenCalledExactlyOnceWith(f.owner, access.client, expect.any(AbortSignal))
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  expect(access.signal.aborted).toBe(true)
  expect(stream.cancel).toHaveBeenCalledOnce()
  expect(f.owner.send).not.toHaveBeenCalled()
})

it("rejects a late registration without installing any credentials after navigation", async () => {
  const f = fixture()
  const stream = registration()
  f.request.mockResolvedValue(stream.response)
  expect(() => f.connect({ sender: f.owner, senderFrame: { ...f.owner.mainFrame } } as never)).toThrow(/可信主窗口/)
  const result = expect(f.connect(f.event)).rejects.toThrow()
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce())
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  await result
  expect(stream.cancel).toHaveBeenCalledOnce()
  expect(f.owner.session.webRequest.onBeforeSendHeaders).not.toHaveBeenCalled()
})

it("reports an unexpected close for the exact connection and checks the registered daemon before reopening", async () => {
  const f = fixture()
  const original = registration()
  const replacement = registration()
  await original.ready()
  await replacement.ready()
  f.request.mockResolvedValueOnce(original.response).mockResolvedValueOnce(replacement.response)
  const first = await f.connect(f.event)
  await original.close()
  await vi.waitFor(() => expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(
    IpcEvents.sessionConnectionClosed, first.connection.connectionId
  ))
  expect(first.signal.aborted).toBe(true)
  expect(f.clients.invalidateIfDaemonReplaced).toHaveBeenCalledWith(first.client)
  const second = await f.connect(f.event)
  expect(second.connection.connectionId).not.toBe(first.connection.connectionId)
  f.owner.emit("destroyed")
})

it("publishes the same exact close notification on deliberate daemon invalidation", async () => {
  const f = fixture()
  const stream = registration()
  f.request.mockResolvedValue(stream.response)
  await stream.ready()
  const connected = await f.connect(f.event)
  f.clients.onInvalidated.mock.calls[0]![0]()
  expect(connected.signal.aborted).toBe(true)
  expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(IpcEvents.sessionConnectionClosed, connected.connection.connectionId)
  expect(f.clients.invalidateIfDaemonReplaced).not.toHaveBeenCalled()
})

it("reports the original close even when the daemon registry cannot be read", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const f = fixture()
  const stream = registration()
  const registryError = new SyntaxError("fixture registry read error")
  f.clients.invalidateIfDaemonReplaced.mockImplementation(() => { throw registryError })
  f.request.mockResolvedValue(stream.response)
  await stream.ready()
  const connected = await f.connect(f.event)
  try {
    await stream.close()
    await vi.waitFor(() => expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(
      IpcEvents.sessionConnectionClosed, connected.connection.connectionId
    ))
    expect(connected.signal.aborted).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.any(String), registryError)
  } finally {
    warn.mockRestore()
    f.owner.emit("destroyed")
  }
})

it("keeps window ownership separate with an exact Main-selected project scope", async () => {
  vi.stubEnv("VYKOR_DESKTOP_SESSION_PROJECTS", "a, b")
  try {
    const f = fixture()
    const original = registration()
    const replacement = registration()
    await original.ready()
    await replacement.ready()
    f.request.mockResolvedValueOnce(original.response).mockResolvedValueOnce(replacement.response)
    const first = await f.connect(f.event)
    const secondOwner = windowOwner(78)
    f.setPrimary(secondOwner)
    expect(() => f.connect(f.event)).toThrow(/可信主窗口/)
    const second = await f.connect({ sender: secondOwner, senderFrame: secondOwner.mainFrame } as never)
    expect(first.projectRestricted).toBe(true)
    expect(second.connection.connectionId).not.toBe(first.connection.connectionId)
    expect(JSON.parse(f.request.mock.calls[1]![1].body).projectIds).toEqual(["a", "b"])
    f.owner.emit("destroyed")
    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(false)
    secondOwner.emit("destroyed")
  } finally {
    vi.unstubAllEnvs()
  }
})
