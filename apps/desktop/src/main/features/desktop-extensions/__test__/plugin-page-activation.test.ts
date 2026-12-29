import { expect, it, vi } from "vitest"
import { createPageActivation } from "../plugin-page-activation"

const entry = {
  pluginId: "fixture.plugin", id: "panel", packageDigest: "a".repeat(64), pageAI: { model: ["generate"] },
} as never

it("opens a document-bound model dependency and forwards calls through the private route", async () => {
  const lifetime = new AbortController()
  const opened = Promise.withResolvers<AbortSignal>()
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async (_, options) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"opaque-ref","alias":"model","methods":["generate"]}\n'))
        opened.resolve(options!.signal!)
        options!.signal!.addEventListener("abort", () => controller.close(), { once: true })
      },
    })))
    .mockResolvedValueOnce(Response.json({ result: "generated" }))
  const page = createPageActivation({
    url: "http://127.0.0.1:1", token: "fixture", hostToken: "host", dataScopeId: "scope", assertCurrent() {},
  } as never, entry, lifetime.signal, {
    send: () => {}, ready: Promise.resolve(), isVisible: () => true,
  }, async () => true, "window-id")
  try {
    await expect(page.callAI({ alias: "model", method: "generate", input: { instruction: "short", input: "x" } }))
      .resolves.toBe("generated")
    expect(fetch.mock.calls.map(([url, options]) => [String(url), options?.method, options?.body && JSON.parse(options.body as string)]))
      .toEqual([
        ["http://127.0.0.1:1/internal/plugin-pages/connect", "POST", {
          window: "window-id", pluginId: "fixture.plugin", targetId: "panel", packageDigest: "a".repeat(64), alias: "model",
        }],
        ["http://127.0.0.1:1/internal/plugin-pages/call", "POST", {
          message: "opaque-ref", method: "generate", input: { instruction: "short", input: "x" },
        }],
      ])
    expect(await opened.promise).toBeInstanceOf(AbortSignal)
  } finally { lifetime.abort(); fetch.mockRestore() }
})

it("refuses undeclared aliases and aborts a bound AI stream when the page lifetime ends", async () => {
  const lifetime = new AbortController()
  const started = Promise.withResolvers<AbortSignal>()
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async (_, options) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"opaque-ref","alias":"model","methods":["generate"]}\n'))
        started.resolve(options!.signal!)
        options!.signal!.addEventListener("abort", () => controller.close(), { once: true })
      },
    })))
    .mockResolvedValueOnce(Response.json({ result: "generated" }))
  const page = createPageActivation({
    url: "http://127.0.0.1:1", token: "fixture", hostToken: "host", dataScopeId: "scope", assertCurrent() {},
  } as never, entry, lifetime.signal, { send: () => {}, ready: Promise.resolve(), isVisible: () => true }, async () => true, "window-id")
  try {
    await expect(page.callAI({ alias: "assistant", method: "ask", input: {} })).rejects.toThrow("forbidden")
    const pending = page.callAI({ alias: "model", method: "generate", input: {} })
    const signal = await started.promise
    await pending
    lifetime.abort()
    expect(signal.aborted).toBe(true)
    await expect(page.callAI({ message: "opaque-ref", method: "generate", input: {} })).rejects.toThrow()
  } finally { lifetime.abort(); fetch.mockRestore() }
})

it("propagates a canceled model request to the daemon without closing its document connection", async () => {
  const lifetime = new AbortController()
  const streamSignal = Promise.withResolvers<AbortSignal>()
  const callSignal = Promise.withResolvers<AbortSignal>()
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async (_, options) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"opaque-ref","alias":"model","methods":["generate"]}\n'))
        streamSignal.resolve(options!.signal!)
        options!.signal!.addEventListener("abort", () => controller.close(), { once: true })
      },
    })))
    .mockImplementationOnce(async (_, options) => {
      callSignal.resolve(options!.signal!)
      return new Promise<Response>((_, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }))
    })
  const page = createPageActivation({
    url: "http://127.0.0.1:1", token: "fixture", hostToken: "host", dataScopeId: "scope", assertCurrent() {},
  } as never, entry, lifetime.signal, { send: () => {}, ready: Promise.resolve(), isVisible: () => true }, async () => true, "window-id")
  try {
    const cancel = new AbortController()
    const pending = page.callAI({ alias: "model", method: "generate", input: {} }, cancel.signal).catch(error => error)
    const signal = await callSignal.promise
    cancel.abort()
    expect(signal.aborted).toBe(true)
    expect(await pending).toBeInstanceOf(Error)
    expect((await streamSignal.promise).aborted).toBe(false)
  } finally { lifetime.abort(); fetch.mockRestore() }
})
