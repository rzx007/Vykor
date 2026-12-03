import { expect, it, vi } from "vitest"
import { imageSourceKey, readImageSource, makeDraftAttachmentImageSource } from "../image-source"
import type { AttachmentSource, ConversationImageAccess, ImageSource } from "../image-source"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

function attachment(bytes: Uint8Array, mediaType = "image/png") {
  const controller = new AbortController()
  const getScoped = vi.fn(async () => ({ id: "asset", status: "ready", displayName: "test.png", mediaType, sizeBytes: bytes.byteLength }))
  const downloadScoped = vi.fn(async () => new Response(new Uint8Array(bytes).buffer))
  const connection = { signal: controller.signal, attachments: { getScoped, downloadScoped } } as unknown as SidebarConnection
  const access: ConversationImageAccess = {
    id: "scope", sessionId: "session", attachmentRead: { connection, signal: controller.signal },
    isCurrent: () => !controller.signal.aborted, subscribe: () => () => {},
  }
  const source: AttachmentSource = { kind: "attachment", name: "test.png", assetId: "asset", sessionId: "session", access }
  return { source, getScoped, downloadScoped, controller }
}

function png(width = 1, height = 1, frames?: number) {
  const bytes = new Uint8Array(frames ? 65 : 45)
  bytes.set([137,80,78,71,13,10,26,10])
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13); bytes.set([73,72,68,82], 12)
  view.setUint32(16, width); view.setUint32(20, height)
  if (frames) { view.setUint32(33, 8); bytes.set([97,99,84,76], 37); view.setUint32(41, frames) }
  bytes.set([73,69,78,68], bytes.length - 8)
  return bytes
}

function toolImage(response: () => Response | Promise<Response>) {
  const controller = new AbortController()
  const readPartImage = vi.fn(async () => response())
  const connection = { signal: new AbortController().signal, readPartImage } as unknown as SidebarConnection
  const access: ConversationImageAccess = {
    id: "scope", sessionId: "session", sessionRead: { sessionID: "session", connection, signal: controller.signal },
    isCurrent: () => !controller.signal.aborted, subscribe: () => () => {},
  }
  const source: ImageSource = {
    kind: "tool-read", name: "test", displayPath: "test",
    sessionId: "session", messageId: "message", partId: "part", partRevision: "1", access,
  }
  return { source, controller, readPartImage }
}

it.each([
  ["unsupported declared type", "image/svg+xml", 45, png(), "format"],
  ["mismatched declared type", "image/jpeg", 45, png(), "format"],
  ["oversized declared length", "image/png", 10 * 1024 * 1024 + 1, png(), "size"],
  ["oversized body", "image/png", 45, new Uint8Array(10 * 1024 * 1024 + 1), "size"],
  ["oversized decoded layout", "image/png", 45, png(8193, 1), "size"],
] as const)("rejects a Read image with %s", async (_case, type, size, bytes, reason) => {
  const { source } = toolImage(() => new Response(new Uint8Array(bytes), {
    headers: { "Content-Type": type, "Content-Length": String(size) },
  }))
  await expect(readImageSource(source)).rejects.toMatchObject({ reason })
})

it.each([null, "invalid", "44", "46"])("rejects a malformed Read content length: %s", async length => {
  const headers = new Headers({ "Content-Type": "image/png" })
  if (length) headers.set("Content-Length", length)
  const { source } = toolImage(() => new Response(png(), { headers }))
  await expect(readImageSource(source)).rejects.toThrow(/大小|不完整/)
})

it("cancels a late Read response even when the transport does not respect abort", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({ cancel }), {
    headers: { "Content-Type": "image/png", "Content-Length": "45" },
  })
  const { source, controller } = toolImage(() => {
    controller.abort()
    return response
  })
  await expect(readImageSource(source)).rejects.toMatchObject({ name: "AbortError" })
  expect(cancel).toHaveBeenCalledOnce()
})

it("reads ordinary attachments with the scoped SDK without a Desktop bridge", async () => {
  const { source, getScoped, downloadScoped } = attachment(png())
  const result = await readImageSource(source)
  expect(result.bytes.byteLength).toBe(45)
  expect(getScoped).toHaveBeenCalledWith({ assetID: "asset", sessionID: "session" }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  expect(downloadScoped).toHaveBeenCalledOnce()
})

it.each([[8193, 1, undefined], [4096,4096,2], [1,1,65]])("rejects oversized or excessive animated images before rendering %s/%s/%s", async (width, height, frames) => {
  const { source } = attachment(png(width, height, frames))
  await expect(readImageSource(source)).rejects.toMatchObject({ reason: "size" })
})

it("rejects expired reads and malformed image bytes", async () => {
  const { source, controller, downloadScoped } = attachment(png())
  controller.abort()
  await expect(readImageSource(source)).rejects.toThrow()
  expect(downloadScoped).not.toHaveBeenCalled()
  await expect(readImageSource(attachment(new Uint8Array([1,2,3])).source)).rejects.toMatchObject({ reason: "format" })
})

it("reads a draft with its original credential and no fabricated session ID", async () => {
  const { source, getScoped } = attachment(png())
  const draft = makeDraftAttachmentImageSource("asset", "test.png", "draft", source.access!.attachmentRead!)
  await readImageSource(draft)
  expect(getScoped).toHaveBeenCalledWith({ assetID: "asset" }, expect.anything())
})

it("rejects a download that completes after its captured connection expires", async () => {
  const { source, controller, downloadScoped } = attachment(png())
  downloadScoped.mockImplementationOnce(async () => { controller.abort(); return new Response(png().buffer) })
  await expect(readImageSource(source)).rejects.toThrow()
})

it("rejects a body larger than its metadata instead of buffering it", async () => {
  const { source, downloadScoped } = attachment(png())
  downloadScoped.mockImplementationOnce(async () => new Response(new Uint8Array(100).buffer))
  await expect(readImageSource(source)).rejects.toMatchObject({ reason: "size" })
})

it("keeps attachment, workspace and byte-only images distinct without treating their name as identity", () => {
  const bytes = new ArrayBuffer(1)
  expect(imageSourceKey({ kind: "attachment", assetId: "one", name: "image.png" })).not.toBe(
    imageSourceKey({ kind: "attachment", assetId: "two", name: "image.png" })
  )
  expect(
    imageSourceKey({
      kind: "file",
      path: "D:/a/image.png",
      name: "image.png",
      bytes,
      mediaType: "image/png",
    })
  ).not.toBe(
    imageSourceKey({
      kind: "file",
      path: "D:/b/image.png",
      name: "image.png",
      bytes,
      mediaType: "image/png",
    })
  )
  expect(
    imageSourceKey({ kind: "memory", id: "one", name: "image.png", bytes, mediaType: "image/png" })
  ).not.toBe(imageSourceKey({ kind: "attachment", assetId: "one", name: "image.png" }))
})

it("opens raw image bytes without requiring a project path or uploaded attachment", async () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer
  const image = await readImageSource({
    kind: "memory",
    id: "capture-1",
    name: "页面截图.png",
    bytes,
    mediaType: "image/png",
  })
  expect(image).toEqual({ bytes, mediaType: "image/png" })
})

it("classifies unsupported formats separately from temporary image reads", async () => {
  await expect(
    readImageSource({
      kind: "memory",
      id: "vector",
      name: "vector.svg",
      bytes: new ArrayBuffer(1),
      mediaType: "image/svg+xml",
    })
  ).rejects.toMatchObject({
    name: "ImagePreviewUnavailableError",
    reason: "format",
  })
})
