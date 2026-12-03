import { expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol"
import { SidebarQuery } from "../sidebar-query"

const token = "vks1_" + "a".repeat(64)
const source = { sessionID: "child", messageID: "message", partID: "part" }

it("keeps the SDK image response and aborts its request with the original connection", async () => {
  const image = new Response("image bytes", { headers: { "Content-Type": "image/png" } })
  const fetchFixture = vi.fn<typeof fetch>(async (input) =>
    new URL(String(input)).pathname === "/capabilities"
      ? Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 3 } })
      : image
  )
  const query = new SidebarQuery(fetchFixture)
  const read = query.connect({ baseUrl: "http://127.0.0.1:4310", token })
  const caller = new AbortController()
  const agent = { parentSessionID: "parent", taskID: "task" }

  await expect(read.readPartImage({ ...source, agent }, caller.signal)).resolves.toBe(image)
  const [input, options] = fetchFixture.mock.calls.at(-1)!
  const url = new URL(String(input))
  expect(url.pathname).toBe("/sessions/child/messages/message/parts/part/image")
  expect(Object.fromEntries(url.searchParams)).toEqual({ agentParentId: "parent", agentTaskId: "task" })
  expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${token}`)
  expect(options?.signal?.aborted).toBe(false)
  query.disconnect("ordinary connection replaced")
  expect(options?.signal?.aborted).toBe(true)
})

it("keeps ordinary history access connected when an older daemon lacks image reads", async () => {
  const part = { id: "part", messageId: "message", sessionId: "child", type: "text", status: "completed", text: "history", seq: 1, metadata: {}, createdAt: 1, updatedAt: 1 }
  const fetchFixture = vi.fn<typeof fetch>(async (input) =>
    new URL(String(input)).pathname === "/capabilities"
      ? Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } })
      : Response.json({ part })
  )
  const query = new SidebarQuery(fetchFixture)
  const read = query.connect({ baseUrl: "http://127.0.0.1:4310", token })
  const signal = new AbortController().signal

  await expect(read.readPartImage(source, signal)).rejects.toMatchObject({ status: 426 })
  expect(query.connection).toBe(read)
  await expect(read.readPart(source, signal)).resolves.toMatchObject(part)
  expect(fetchFixture.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/capabilities", "/sessions/child/messages/message/parts/part",
  ])
})
