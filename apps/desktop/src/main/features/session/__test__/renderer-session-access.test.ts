import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import { VykorApiError } from "@rzx/client"
import { SESSION_WRITE_OPERATIONS } from "@vykor/protocol"
import { WindowSessionBindings } from "../window-session-bindings"
import { rendererSessionAccess } from "../renderer-session-access"

function claimFixture(request: (path: string, options: { body: { desktopDocumentId: string } }) => Promise<unknown>) {
  const mainFrame = { url: "vykor-desktop://app/index.html#/" }
  const owner = Object.assign(new EventEmitter(), { id: 77, mainFrame, isDestroyed: () => false })
  let primary = owner
  const ctx = {
    paths: {},
    windowManager: { getMain: () => ({ webContents: primary }) },
  } as never
  const event = { sender: owner, senderFrame: mainFrame } as never
  const revoke = vi.fn(async (_path: string) => new Response(null, { status: 204 }))
  const bindings = new WindowSessionBindings()
  const getTransport = vi.fn(async () => ({
    baseUrl: "http://127.0.0.1:4310",
    ensureProtocol: async () => ({ features: { scopedSessionReads: 1 } }),
    request,
    requestResponse: revoke,
  }))
  const claim = rendererSessionAccess(ctx, {
    getClient: async () => ({}), onInvalidated: vi.fn(),
  } as never, getTransport as never, owner => bindings.documentSignal(owner))
  return { claim, event, mainFrame, owner, revoke, getTransport, setPrimary: (next: typeof owner) => { primary = next } }
}

it("keeps window grants independent and revokes only the document that navigates", async () => {
  let index = 0
  const request = vi.fn(async (_path: string, _options: { body: { desktopDocumentId: string } }) => {
    const id = String(++index)
    return { id, token: "token-" + id, expiresAt: Date.now() + 60_000 }
  })
  const { claim, event, owner, revoke, setPrimary } = claimFixture(request)
  const first = await claim(event)
  const secondOwner = Object.assign(new EventEmitter(), {
    id: 78, mainFrame: { url: owner.mainFrame.url }, isDestroyed: () => false,
  })
  setPrimary(secondOwner)
  expect(() => claim(event)).toThrow()
  const second = await claim({ sender: secondOwner, senderFrame: secondOwner.mainFrame } as never)
  expect(second.credential.token).not.toBe(first.credential.token)
  owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  expect(first.signal.aborted).toBe(true)
  expect(second.signal.aborted).toBe(false)
  const firstDocument = request.mock.calls[0]![1].body.desktopDocumentId
  const secondDocument = request.mock.calls[1]![1].body.desktopDocumentId
  expect(firstDocument).not.toBe(secondDocument)
  expect(revoke.mock.calls.map(([path]) => path)).toEqual([
    `/session-access/documents/${firstDocument}`, "/session-access/1",
  ])
})

it("revokes a late grant after the verified top document navigates", async () => {
  let finish!: (value: unknown) => void
  const request = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const { claim, event, mainFrame, owner, revoke } = claimFixture(request)
  expect(() => claim({ sender: owner, senderFrame: { ...mainFrame } } as never, false)).toThrow()
  const result = expect(claim(event, false)).rejects.toThrow(/已切换/)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  finish({ id: "late-id", token: "fixture", expiresAt: Date.now() + 60_000 })
  await result
  expect(revoke).toHaveBeenCalledWith("/session-access/late-id", expect.objectContaining({ method: "DELETE" }))
})

it("retries failed document cleanup on its original transport after the new document opens", async () => {
  const request = vi.fn(async (_path: string, { body }: { body: { desktopDocumentId: string } }) => ({
    id: body.desktopDocumentId, token: "fixture", expiresAt: Date.now() + 60_000,
  }))
  const { claim, event, owner, revoke, getTransport } = claimFixture(request)
  await claim(event)
  const original = request.mock.calls[0]![1].body.desktopDocumentId
  const cleanup = Promise.withResolvers<Response>()
  revoke.mockReturnValueOnce(cleanup.promise)
  owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  owner.emit("did-navigate")
  const nextTransport = vi.fn(async (_path: string) => new Response(null, { status: 204 }))
  const replacement = await getTransport.mock.results[0]!.value
  getTransport.mockResolvedValueOnce({ ...replacement, requestResponse: nextTransport })
  const next = await claim(event)
  expect(request.mock.calls[1]![1].body.desktopDocumentId).not.toBe(original)
  cleanup.reject(new TypeError("connection reset"))
  await vi.waitFor(() => expect(revoke.mock.calls.map(([path]) => path)).toEqual([
    `/session-access/documents/${original}`, `/session-access/${original}`, `/session-access/documents/${original}`,
  ]))
  expect(nextTransport).not.toHaveBeenCalled()
  expect(getTransport).toHaveBeenCalledTimes(2)
  expect(next.signal.aborted).toBe(false)
})

it.each([
  { configured: undefined, scope: { allRegisteredProjects: true, includeUnassigned: true, allowManagedOutsideProject: true } },
  { configured: "a", scope: { projectIds: ["a"] } },
])("issues only the scope set by Desktop Main ($configured)", async ({ configured, scope }) => {
  vi.stubEnv("VYKOR_DESKTOP_SESSION_PROJECTS", configured)
  try {
    const request = vi.fn(async () => ({ id: "scope", token: "fixture", expiresAt: Date.now() + 60_000 }))
    const { claim, event } = claimFixture(request)
    await claim(event, false)
    expect(request).toHaveBeenCalledWith("/session-access", expect.objectContaining({
      body: { origin: "vykor-desktop://app", readDesktopExtensions: true, ...scope,
        desktopDocumentId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        operations: [...SESSION_WRITE_OPERATIONS] },
    }))
  } finally {
    vi.unstubAllEnvs()
  }
})

it("keeps a new claim active when the superseded claim finishes first", async () => {
  let finishOld!: (value: unknown) => void
  let finishNew!: (value: unknown) => void
  const request = vi.fn<(path: string, options: { body: { desktopDocumentId: string } }) => Promise<unknown>>()
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve }))
  const { claim, event, owner, revoke } = claimFixture(request)
  const oldResult = expect(claim(event, false)).rejects.toThrow(/已切换/)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  const newResult = claim(event, true)
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(request.mock.calls[1]![1].body.desktopDocumentId).toBe(request.mock.calls[0]![1].body.desktopDocumentId)

  const expiresAt = Date.now() + 60_000
  finishOld({ id: "old-id", token: "old-fixture", expiresAt })
  await oldResult
  expect(owner.listenerCount("did-start-navigation")).toBe(1)
  expect(claim(event, undefined)).toBe(newResult)

  finishNew({ id: "new-id", token: "new-fixture", expiresAt })
  await expect(newResult).resolves.toMatchObject({
    credential: { baseUrl: "http://127.0.0.1:4310", token: "new-fixture", expiresAt },
  })
  expect(revoke).toHaveBeenCalledOnce()
  expect(revoke).toHaveBeenCalledWith("/session-access/old-id", expect.objectContaining({ method: "DELETE" }))
})

it("invalidates a cached document grant when the registered daemon rejects its native connection", async () => {
  const request = vi.fn(async () => ({ id: "old-grant", token: "fixture", expiresAt: Date.now() + 60_000 }))
  const { claim, event, owner, revoke } = claimFixture(request)
  await claim(event, false)
  revoke.mockRejectedValueOnce(new VykorApiError("Unauthorized", 401, null))
  await expect(claim(event, false)).rejects.toThrow(/请重新授权/)
  expect(revoke).toHaveBeenCalledWith("/session-access", expect.objectContaining({ signal: expect.any(AbortSignal) }))
  expect(revoke).toHaveBeenCalledWith("/session-access/old-grant", expect.objectContaining({ method: "DELETE" }))
  expect(owner.listenerCount("did-start-navigation")).toBe(1)
  expect(request).toHaveBeenCalledOnce()
})
