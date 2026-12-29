import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol"
import type { DesktopContributionEntry, PluginAIEditor, PluginAIRequest } from "@vykor/protocol"
export interface InstanceHostTransport {
  url: string
  token: string
  hostToken: string
  dataScopeId: string
  signal: AbortSignal
  assertCurrent(): void
}

class PluginAIRequestError extends Error {}

async function request(instance: InstanceHostTransport, path: string, signal: AbortSignal, body?: object) {
  instance.assertCurrent()
  if (!instance.hostToken || instance.hostToken === instance.token) throw new Error("unavailable")
  const response = await fetch(new URL("/internal/plugin-pages/" + path, instance.url), {
    method: body ? "POST" : "GET", redirect: "error",
    headers: { authorization: "Bearer " + instance.token, "x-vykor-host-token": instance.hostToken,
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: instance.signal ? AbortSignal.any([signal, instance.signal]) : signal,
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (path === "ai") {
      if (response.status === 400) throw new PluginAIRequestError("插件 AI 设置无效，请检查后重试。")
      if (response.status === 403) throw new PluginAIRequestError("没有权限管理此插件的 AI 设置。")
      if (response.status === 409) throw new PluginAIRequestError("插件 AI 设置已变化，请重新加载后重试。")
      throw new PluginAIRequestError("插件 AI 服务暂不可用，请稍后重试。")
    }
    throw new Error(response.status === 403 ? "forbidden" : "unavailable")
  }
  return response
}

/** The trusted Workbench manages grants through the host-only daemon route. */
export async function requestPluginAI(instance: InstanceHostTransport, input: PluginAIRequest,
  signal: AbortSignal): Promise<PluginAIEditor> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  let response: Response
  try { response = await request(instance, "ai", requestSignal, input) }
  catch (error) {
    if (signal.aborted || instance.signal?.aborted) throw new Error("插件页面已失效，请重新打开。")
    try { instance.assertCurrent() } catch { throw new Error("插件页面已失效，请重新打开。") }
    if (error instanceof PluginAIRequestError) throw error
    throw new Error("插件 AI 服务暂不可用，请稍后重试。")
  }
  try {
    const result = await response.json() as PluginAIEditor
    requestSignal.throwIfAborted()
    instance.assertCurrent()
    return result
  } catch {
    await response.body?.cancel().catch(() => {})
    if (signal.aborted || instance.signal?.aborted) throw new Error("插件页面已失效，请重新打开。")
    try { instance.assertCurrent() } catch { throw new Error("插件页面已失效，请重新打开。") }
    if (requestSignal.aborted) throw new Error("插件 AI 服务暂不可用，请稍后重试。")
    throw new Error("插件 AI 服务返回无效结果，请重新加载后重试。")
  }
}

async function observe<T>(response: Response, signal: AbortSignal, accept: (frame: T) => void) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  try {
    while (!signal.aborted) {
      const frame = await reader.read()
      if (frame.done || signal.aborted) break
      buffer += frame.value
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        accept(JSON.parse(buffer.slice(0, end)))
        buffer = buffer.slice(end + 1)
      }
    }
  } finally { await reader.cancel().catch(() => {}) }
}

export async function observeMessageActions(instance: InstanceHostTransport, signal: AbortSignal, send: (data: object) => void, window?: string) {
  const response = await request(instance, window ? "actions?window=" + window : "actions", signal)
  await observe(response, signal, actions => {
    instance.assertCurrent()
    send({ event: "actions", actions })
  })
}

export type Selection = { id: string; messageId: string; sessionId: string; dataScopeId: string }

/** One stream per visible selection. A replaced page cannot send an old reference to a new stream. */
export function createPageActivation(instance: InstanceHostTransport, entry: DesktopContributionEntry,
  lifetime: AbortSignal, view: { send(value: object): void; ready: Promise<void>; isVisible(): boolean },
  checkVisible: (id: string, signal: AbortSignal) => Promise<unknown>, window?: string) {
  let active: { controller: AbortController; message?: string; selected: Selection } | undefined
  type PageAIConnection = { controller: AbortController; ready: Promise<string> }
  const ai = new Map<string, PageAIConnection>()
  function clear() {
    const previous = active
    active = undefined
    if (!previous) return
    previous.controller.abort()
    view.send({ event: "clear" })
  }
  lifetime.addEventListener("abort", clear, { once: true })
  function closeAI() {
    for (const connection of ai.values()) connection.controller.abort()
    ai.clear()
  }
  lifetime.addEventListener("abort", closeAI, { once: true })
  async function select(selected?: Selection) {
    clear()
    if (!selected || lifetime.aborted || selected.dataScopeId !== instance.dataScopeId) return
    const controller = new AbortController()
    active = { controller, selected }
    const signal = controller.signal
    try {
      await view.ready
      signal.throwIfAborted()
      if (!view.isVisible() || !await checkVisible(selected.messageId, signal)) return
      const response = await request(instance, "activate", signal, {
        window, pluginId: entry.pluginId, targetId: entry.id, packageDigest: entry.packageDigest,
        id: selected.id, sessionId: selected.sessionId, messageId: selected.messageId,
      })
      await observe<{ message: string }>(response, signal, data => {
        instance.assertCurrent()
        if (active?.controller !== controller) return
        if (!view.isVisible()) return clear()
        active.message = data.message
        view.send({ event: "activation", ...data })
      })
    } finally { if (active?.controller === controller) clear() }
  }
  async function call(params: Record<string, unknown>, caller?: AbortSignal) {
    const item = active
    if (!item?.message || params.message !== item.message || !view.isVisible()) throw new Error("forbidden")
    const signal = caller ? AbortSignal.any([item.controller.signal, caller]) : item.controller.signal
    const check = async () => {
      signal.throwIfAborted()
      if (!await checkVisible(item.selected.messageId, signal) || active !== item || !view.isVisible()) throw new Error("forbidden")
      signal.throwIfAborted()
      instance.assertCurrent()
    }
    await check()
    const response = await request(instance, "call", signal, { message: item.message, method: params.method, input: params.input })
    const reply = await response.json() as { error?: string; result?: unknown }
    await check()
    if (reply.error) throw new Error(reply.error)
    return reply.result
  }
  // Only document-local sequence numbers cross the page port. Daemon request IDs stay in Main.
  const providers = new Set<string>()
  const pending = new Map<number, { requestId: string; alias: string }>()
  let serial = 0
  type Frame = { event: "registered" } | { event: "invoke" | "cancel"; requestId: string; method?: string; input?: unknown }

  async function provide(params: Record<string, unknown>) {
    const { alias, methods } = params
    if (!window || typeof alias !== "string" || !entry.pageServices || !Object.hasOwn(entry.pageServices, alias) ||
        providers.has(alias) || !Array.isArray(methods)) throw new Error("forbidden")
    const declared = entry.pageServices[alias]!
    if (declared.length !== methods.length || !declared.every(key => methods.includes(key))) throw new Error("invalid")
    providers.add(alias)
    return new Promise<null>((resolve, reject) => {
      const serve = async () => {
        const response = await request(instance, "provide", lifetime, {
          window, pluginId: entry.pluginId, targetId: entry.id, packageDigest: entry.packageDigest, alias,
        })
        await observe<Frame>(response, lifetime, frame => {
          instance.assertCurrent()
          if (frame.event === "registered") return resolve(null)
          if (frame.event === "invoke") {
            const callId = ++serial
            pending.set(callId, { requestId: frame.requestId, alias })
            view.send({ event: "invoke", callId, alias, method: frame.method, input: frame.input })
          } else {
            for (const [callId, item] of pending) {
              if (item.requestId !== frame.requestId) continue
              pending.delete(callId)
              view.send({ event: "cancel", callId })
            }
          }
        })
      }
      void serve().catch(() => {}).finally(() => {
        providers.delete(alias)
        for (const [callId, item] of pending) {
          if (item.alias !== alias) continue
          pending.delete(callId)
          if (!lifetime.aborted) view.send({ event: "cancel", callId })
        }
        reject(new Error("unavailable"))
      })
    })
  }

  async function reply(params: Record<string, unknown>) {
    const callId = params.callId
    if (typeof callId !== "number") throw new Error("forbidden")
    const item = pending.get(callId)
    if (!item) throw new Error("forbidden")
    pending.delete(callId)
    const response = await request(instance, "reply", lifetime, {
      requestId: item.requestId, result: params.result, failed: params.failed === true,
    })
    await response.body?.cancel()
    return null
  }
  function connectAI(alias: string, methods: string[]) {
    const existing = ai.get(alias)
    if (existing) return existing
    const controller = new AbortController()
    const { promise: ready, resolve, reject } = Promise.withResolvers<string>()
    const item = { controller, ready }
    ai.set(alias, item)
    void (async () => {
      const { signal } = controller
      try {
        const response = await request(instance, "connect", signal, {
          window, pluginId: entry.pluginId, targetId: entry.id, packageDigest: entry.packageDigest, alias,
        })
        await observe<{ message?: unknown; alias?: unknown; methods?: unknown }>(response, signal, frame => {
          instance.assertCurrent()
          if (ai.get(alias) !== item) return
          const granted = frame.methods
          if (frame.alias !== alias || typeof frame.message !== "string" || !frame.message || !Array.isArray(granted) ||
              granted.length !== methods.length || !methods.every(method => granted.includes(method)))
            throw new Error("unavailable")
          resolve(frame.message)
        })
        // EOF before the first frame must also release callers waiting for the grant.
        reject(new Error("unavailable"))
      } catch (error) { reject(error) }
      finally {
        controller.abort()
        if (ai.get(alias) === item) ai.delete(alias)
      }
    })()
    return item
  }
  async function callAI(params: Record<string, unknown>, caller?: AbortSignal) {
    const { alias, method, input } = params
    if (!window || typeof alias !== "string" || typeof method !== "string" || !entry.pageAI ||
        !Object.hasOwn(entry.pageAI, alias) || !entry.pageAI[alias]!.includes(method) ||
        lifetime.aborted || !view.isVisible()) throw new Error("forbidden")
    caller?.throwIfAborted()
    const item = connectAI(alias, entry.pageAI[alias]!)
    const signal = caller ? AbortSignal.any([item.controller.signal, caller]) : item.controller.signal
    const message = caller ? await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(caller.reason)
      caller.addEventListener("abort", cancel, { once: true })
      void item.ready.then(resolve, reject).finally(() => caller.removeEventListener("abort", cancel))
    }) : await item.ready
    signal.throwIfAborted()
    if (!view.isVisible()) throw new Error("forbidden")
    const response = await request(instance, "call", signal, { message, method, input })
    const result = await response.json() as { error?: string; result?: unknown }
    signal.throwIfAborted()
    if (!view.isVisible()) throw new Error("forbidden")
    instance.assertCurrent()
    if (result.error) throw new Error(result.error)
    return result.result
  }
  return { select, clear, call, provide, reply, callAI, closeAI }
}
