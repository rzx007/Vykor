import { expect, it, vi } from "vitest"
import { VykorApiError, VykorClient } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol"
import { IpcChannels } from "@shared/ipc-channels"

const { claim, refresh, native, invalidate, documentSignal } = vi.hoisted(() => ({
  claim: vi.fn(), refresh: vi.fn(), native: vi.fn(), invalidate: vi.fn(), documentSignal: vi.fn(),
}))
vi.mock("../renderer-session-access", () => ({ desktopRendererSessionAccess: () => claim }))
vi.mock("../session-service", () => ({ desktopSessionService: {
  connection: { refreshClient: refresh, getClient: native, invalidateIfDaemonReplaced: invalidate },
  bindings: { documentSignal },
} }))
import { sessionIpcContribution } from "../ipc"

function grant(token: string, status = 200, library?: () => Promise<Response>) {
  const controller = new AbortController()
  const signal = controller.signal
  const credential = { baseUrl: "http://127.0.0.1:4310", token, expiresAt: Date.now() + 60_000 }
  const scopedClient = new VykorClient({ ...credential, fetch: async url => {
    if (new URL(String(url)).pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 3 },
    })
    if (library) return library()
    return status === 200 ? Response.json({ id: "library" }) : Response.json({ error: "revoked" }, { status })
  } })
  return { signal, credential, scopedClient, controller }
}

function entry() {
  claim.mockReset(); refresh.mockReset(); refresh.mockResolvedValue(undefined)
  native.mockReset(); invalidate.mockReset(); documentSignal.mockReset()
  native.mockResolvedValue({ instance: "original" })
  const document = new AbortController()
  documentSignal.mockReturnValue(document.signal)
  const mainFrame = { url: "vykor-desktop://app/index.html#/" }
  const sender = { mainFrame, isDestroyed: () => false }
  const ctx = { paths: {}, windowManager: { getMain: () => ({ webContents: sender }) } }
  const handlers = sessionIpcContribution.register(ctx as never)
  const invoke = handlers.find(item => item.channel === IpcChannels.sessionReadAccess)!.handler
  return Object.assign(() => invoke({ sender, senderFrame: mainFrame } as never, true), { document })
}

it("keeps a verified original scope after a transient renewal failure instead of invalidating the daemon", async () => {
  const invoke = entry()
  const original = grant("vks1_" + "a".repeat(64))
  claim.mockRejectedValueOnce(new TypeError("connection reset during issue")).mockResolvedValue(original)
  expect(await invoke()).toEqual(original.credential)
  expect(refresh).not.toHaveBeenCalled()
})

it("rediscovers a confirmed replacement when the retained ordinary scope no longer works", async () => {
  const invoke = entry()
  const revoked = grant("vks1_" + "a".repeat(64), 401)
  const replacement = grant("vks1_" + "b".repeat(64))
  claim.mockRejectedValueOnce(new TypeError("connection reset during issue"))
    .mockResolvedValueOnce(revoked).mockResolvedValueOnce(replacement)
  native.mockResolvedValueOnce({ instance: "original" }).mockResolvedValueOnce({ instance: "replacement" })
  expect(await invoke()).toEqual(replacement.credential)
  expect(invalidate).toHaveBeenCalledOnce()
  expect(refresh).not.toHaveBeenCalled()
})

it("rediscovers an explicitly rejected native daemon connection", async () => {
  const invoke = entry()
  const replacement = grant("vks1_" + "b".repeat(64))
  claim.mockRejectedValueOnce(new VykorApiError("Unauthorized", 401, null)).mockResolvedValueOnce(replacement)
  expect(await invoke()).toEqual(replacement.credential)
  expect(refresh).toHaveBeenCalledOnce()
})

it("does not refresh the global daemon from a discarded document's late probe", async () => {
  const invoke = entry()
  const entered = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  const original = grant("vks1_" + "a".repeat(64), 200, () => {
    entered.resolve()
    return response.promise
  })
  claim.mockRejectedValueOnce(new TypeError("connection reset during issue")).mockResolvedValueOnce(original)
  const pending = invoke()
  const rejected = expect(pending).rejects.toThrow()
  await entered.promise
  original.controller.abort()
  response.resolve(Response.json({ id: "library" }))
  await rejected
  expect(refresh).not.toHaveBeenCalled()
})

it.each(["network", "timeout", "unavailable"] as const)("retains all grants when the second probe is also transient (%s)", async failure => {
  const invoke = entry()
  const issueError = new TypeError("connection reset during issue")
  const original = grant("vks1_" + "a".repeat(64), 200, async () => {
    if (failure === "unavailable") return Response.json({ error: "try later" }, { status: 503 })
    throw failure === "timeout" ? new DOMException("timed out", "TimeoutError") : new TypeError("network interrupted")
  })
  claim.mockRejectedValueOnce(issueError).mockResolvedValueOnce(original)
  await expect(invoke()).rejects.toBe(issueError)
  expect(refresh).not.toHaveBeenCalled()
  expect(original.signal.aborted).toBe(false)
})

it.each([401, "network"] as const)("does not recover a late issue error after the original document ended (%s)", async reason => {
  const invoke = entry()
  const issue = Promise.withResolvers<never>()
  claim.mockReturnValueOnce(issue.promise)
  const pending = invoke()
  const rejected = expect(pending).rejects.toThrow()
  invoke.document.abort()
  issue.reject(reason === 401 ? new VykorApiError("Unauthorized", 401, null) : new TypeError("network interrupted"))
  await rejected
  expect(refresh).not.toHaveBeenCalled()
  expect(invalidate).not.toHaveBeenCalled()
})
