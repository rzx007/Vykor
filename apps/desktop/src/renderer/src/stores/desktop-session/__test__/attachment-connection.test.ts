import { expect, it, vi } from "vitest"
import { SidebarQuery } from "../sidebar-query"
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol"

const token = "vks1_" + "a".repeat(64)
const asset = { id: "asset", displayName: "note.txt", declaredMediaType: "text/plain", mediaType: "text/plain",
  status: "ready", sizeBytes: 4, sha256: "a".repeat(64), createdAt: 1, updatedAt: 1 }

it("reads ordinary attachments through the captured SDK credential without a desktop bridge", async () => {
  const requests: Array<{ path: string; headers: Headers; signal: AbortSignal }> = []
  const query = new SidebarQuery(vi.fn(async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === "/capabilities") return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { ordinarySessionPrompt: 2 } })
    requests.push({ path, headers: new Headers(init?.headers), signal: init!.signal! })
    init?.signal?.throwIfAborted()
    return Response.json(asset)
  }))
  const connection = query.connect({ baseUrl: "http://127.0.0.1:4310", token })
  await expect(connection.attachments.getScoped({ sessionID: "session", assetID: "asset" })).resolves.toMatchObject(asset)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.path).toBe("/sessions/session/attachments/asset")
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${token}`)
  expect(requests[0]?.signal.aborted).toBe(false)
  query.disconnect("original credential revoked")
  expect(requests[0]?.signal.aborted).toBe(true)
  await expect(connection.attachments.getScoped({ sessionID: "session", assetID: "asset" })).rejects.toThrow()
})
