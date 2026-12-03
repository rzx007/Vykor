import { expect, it, vi } from "vitest"
import { registerIsolatedDocumentPolicy, setRendererConnection } from "../document-security"

it("clears a destroyed window without reading its Electron session", () => {
  const owner = {
    isDestroyed: () => true,
    get session() { throw new Error("Object has been destroyed") },
  }
  expect(() => setRendererConnection(owner as never, "vykor-desktop://app")).not.toThrow()
})

it("restricts main-window requests before any plugin registers a scheme", () => {
  const onBeforeRequest = vi.fn()
  const session = { webRequest: {
    onBeforeRequest, onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn(), onErrorOccurred: vi.fn(),
  } }
  const page = "vykor-desktop://app"
  const daemon = "http://127.0.0.1:4310"
  const owner = { session, mainFrame: { frameTreeNodeId: 1 }, isDestroyed: () => false }
  setRendererConnection(owner as never, page)
  expect(onBeforeRequest).toHaveBeenCalledOnce()
  const request = (url: string) => {
    const callback = vi.fn()
    onBeforeRequest.mock.calls[0]![0]({ url, webContents: owner, resourceType: "xhr" }, callback)
    return callback.mock.calls[0]![0]
  }
  expect(request(page + "/index.html")).toEqual({ cancel: false })
  expect(request(daemon + "/sessions")).toEqual({ cancel: true })

  setRendererConnection(owner as never, page, { daemon, token: "instance-token", connectionId: "window", matches: () => true })
  registerIsolatedDocumentPolicy(session as never, "vykor-plugin-app", { authorizeRequest: () => false, isPluginFrame: () => false })
  expect(onBeforeRequest).toHaveBeenCalledOnce()
  expect(request(daemon + "/sessions")).toEqual({ cancel: false })
  expect(request("http://127.0.0.1:4311/sessions")).toEqual({ cancel: true })
})

it("adds daemon authentication only for the live top-level document and blocks its redirects", () => {
  const onBeforeSendHeaders = vi.fn()
  const onHeadersReceived = vi.fn()
  const session = { webRequest: { onBeforeRequest: vi.fn(), onBeforeSendHeaders, onHeadersReceived, onErrorOccurred: vi.fn() } }
  const page = "vykor-desktop://app"
  const daemon = "http://127.0.0.1:4310"
  const mainFrame = { url: page + "/index.html" }
  const owner = { session, mainFrame, isDestroyed: () => false }
  const scope = { daemon, token: "instance-token", connectionId: "document-1", matches: () => true }
  setRendererConnection(owner as never, page, scope)
  setRendererConnection(owner as never, page, scope)
  expect(onBeforeSendHeaders).toHaveBeenCalledOnce()
  expect(onHeadersReceived).toHaveBeenCalledOnce()
  const details = { id: 1, url: daemon + "/sessions", method: "GET", resourceType: "xhr",
    webContents: owner, frame: mainFrame, initiatorOrigin: page,
    requestHeaders: { "x-vykor-desktop-document": scope.connectionId } as Record<string, string> }
  const request = (overrides: Partial<typeof details & { statusCode: number }>) => {
    const callback = vi.fn()
    onBeforeSendHeaders.mock.calls[0]![0]({ ...details, ...overrides }, callback)
    return callback.mock.calls[0]![0]
  }
  const injected = { Authorization: "Bearer instance-token", "x-vykor-desktop-document": "document-1" }
  expect(request({})).toEqual({ requestHeaders: injected })
  const supplied = { authorization: "Bearer unrelated", "X-Vykor-Desktop-Document": scope.connectionId }
  expect(request({ requestHeaders: supplied })).toEqual({ requestHeaders: injected })
  expect(request({ requestHeaders: {} })).toEqual({ cancel: true })
  expect(request({ requestHeaders: { ...details.requestHeaders, ...supplied } })).toEqual({ cancel: true })
  setRendererConnection(owner as never, page, { ...scope, connectionId: "document-2" })
  expect(request({})).toEqual({ cancel: true })
  setRendererConnection(owner as never, page, scope)
  expect(request({ frame: { ...mainFrame } })).toEqual({ requestHeaders: {} })
  expect(request({ frame: undefined })).toEqual({ requestHeaders: {} })
  expect(request({ webContents: { ...owner } })).toEqual({ requestHeaders: {} })
  expect(request({ initiatorOrigin: "https://preview.example" })).toEqual({ requestHeaders: {} })
  expect(request({ method: "OPTIONS" })).toEqual({ requestHeaders: {} })
  expect(request({ resourceType: "mainFrame" })).toEqual({ requestHeaders: {} })
  expect(request({ url: "http://127.0.0.1:4311/sessions", requestHeaders: injected })).toEqual({ requestHeaders: {} })
  setRendererConnection(owner as never, page)
  const redirect = vi.fn()
  onHeadersReceived.mock.calls[0]![0]({ ...details, statusCode: 307, responseHeaders: { Location: ["https://outside.test"] } }, redirect)
  expect(redirect).toHaveBeenCalledWith({ cancel: true })
  expect(request({ requestHeaders: supplied })).toEqual({ requestHeaders: {} })
})

it("installs one session listener and preserves both scheme owners and retired-frame network blocks", () => {
  const onBeforeRequest = vi.fn(), session = { webRequest: { onBeforeRequest } }
  const old = { authorizeRequest: vi.fn(() => true), isPluginFrame: (_owner: number, frame: number) => frame === 7 }
  const next = { authorizeRequest: vi.fn(() => true), isPluginFrame: (_owner: number, frame: number) => frame === 8 }
  registerIsolatedDocumentPolicy(session as never, "isolated-fixture", old)
  registerIsolatedDocumentPolicy(session as never, "vykor-plugin-app", next)
  expect(onBeforeRequest).toHaveBeenCalledTimes(1)
  const handle = onBeforeRequest.mock.calls[0]![0]
  const call = (url: string, frameId: number, parent = 1) => {
    const callback = vi.fn(); handle({ url, webContentsId: 42, resourceType: "subFrame", method: "GET",
      webContents: { mainFrame: { frameTreeNodeId: 1 } }, frame: { frameTreeNodeId: frameId, parent: { frameTreeNodeId: parent } } }, callback)
    return callback.mock.calls[0]![0]
  }
  expect(call("isolated-fixture://frame/id", 2)).toEqual({ cancel: false })
  expect(call("vykor-plugin-app://frame/id", 3)).toEqual({ cancel: false })
  expect(old.authorizeRequest).toHaveBeenCalledTimes(1); expect(next.authorizeRequest).toHaveBeenCalledTimes(1)
  expect(call("https://outside.test", 7)).toEqual({ cancel: true })
  expect(call("vykor-plugin-app://frame/id", 8)).toEqual({ cancel: true })
  expect(call("https://outside.test", 9, 7)).toEqual({ cancel: true })
})
