import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import { rendererSessionAccess } from "../renderer-session-access"

it("revokes a late grant after the verified top document navigates", async () => {
  const mainFrame = { url: "vykor-desktop://app/index.html#/" }
  const owner = Object.assign(new EventEmitter(), { mainFrame })
  const ctx = {
    paths: {},
    windowManager: { getMain: () => ({ webContents: owner }) },
  } as never
  const event = { sender: owner, senderFrame: mainFrame } as never
  let finish!: (value: unknown) => void
  const request = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const revoke = vi.fn(async () => new Response(null, { status: 204 }))
  const claim = rendererSessionAccess(ctx, { onInvalidated: vi.fn() } as never, async () => ({
    baseUrl: "http://127.0.0.1:4310",
    ensureProtocol: async () => ({ features: { scopedSessionReads: 1 } }),
    request,
    requestResponse: revoke,
  }) as never)
  expect(() => claim({ sender: owner, senderFrame: { ...mainFrame } } as never, false)).toThrow()
  const result = expect(claim(event, false)).rejects.toThrow(/已切换/)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  finish({ id: "late-id", token: "fixture", expiresAt: Date.now() + 60_000 })
  await result
  expect(revoke).toHaveBeenCalledWith("/session-access/late-id", expect.objectContaining({ method: "DELETE" }))
})
