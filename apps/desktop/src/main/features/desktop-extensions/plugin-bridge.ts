/** Serialized by the offline host or Electron preload. Keep this function self-contained. */
export function installPluginBridge() {
  let port: MessagePort | undefined
  let serial = 0
  let activation: AbortController | undefined
  let settled = false
  let isDesktop = false
  const lifetime = new AbortController()
  const cleanups: Array<() => void> = []
  const actionDeps = new Set<string>()
  type Action = { actionId: string; message: string; signal: AbortSignal }
  const listeners = new Set<(action: Action) => void>()
  const pending = new Map<string, { finish(result: unknown, error?: string): void }>()
  const deps = Object.create(null)
  const error = (code: string) => Object.assign(new Error(code), { code })
  function request(method: string, params: object, signal?: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      if (!port || lifetime.signal.aborted || signal?.aborted) return reject(error("cancelled"))
      const id = String(++serial)
      const cancel = () => stop("cancelled")
      function stop(code: "cancelled" | "timeout") {
        finish(undefined, code)
        if ((method === "call" || method === "ai.call") && !lifetime.signal.aborted) {
          try { port?.postMessage({ version: 2, id, method: "cancel", params: {} }) }
          catch { /* Closing a document already aborts all its requests. */ }
        }
      }
      const timeout = method === "ai.call" ? setTimeout(() => stop("timeout"), 120000)
        : isDesktop && method !== "composer.insert"
          ? setTimeout(() => finish(undefined, "timeout"), 30000) : undefined
      function finish(result: unknown, code?: string) {
        clearTimeout(timeout)
        pending.delete(id)
        signal?.removeEventListener("abort", cancel)
        if (code) reject(error(code))
        else resolve(result)
      }
      pending.set(id, { finish })
      signal?.addEventListener("abort", cancel, { once: true })
      try { port.postMessage({ version: 2, id, method, params }) }
      catch { finish(undefined, "invalid") }
    })
  }
  let current: Action | undefined
  function clear() {
    current = undefined
    for (const name of actionDeps) delete deps[name]
    actionDeps.clear()
    const old = activation
    activation = undefined
    old?.abort()
  }
  const provided = new Map<string, Record<string, unknown>>()
  const calls = new Map<number, AbortController>()
  async function invoke(data: { alias: string; method: string; callId: number; input: unknown }) {
    const { alias, method, callId, input } = data
    const implementation = provided.get(alias)
    const controller = new AbortController()
    calls.set(callId, controller)
    try {
      const fn = implementation && Object.getOwnPropertyDescriptor(implementation, method)?.value
      if (typeof fn !== "function") throw error("invalid")
      const result = await fn.call(implementation, input, { signal: controller.signal })
      if (!controller.signal.aborted) await request("reply", { callId, result })
    } catch {
      if (!controller.signal.aborted) await request("reply", { callId, failed: true }).catch(() => {})
    } finally { calls.delete(callId) }
  }
  const ctx = {
    async provide(alias: string, implementation: Record<string, unknown>) {
      if (lifetime.signal.aborted || provided.has(alias)) throw error("forbidden")
      const methods = Object.keys(implementation)
      if (!methods.length || methods.some(name => typeof implementation[name] !== "function")) throw error("invalid")
      provided.set(alias, implementation)
      try { await request("provide", { alias, methods }) }
      catch (cause) { provided.delete(alias); throw cause }
    },
    deps, signal: lifetime.signal,
    onDispose(fn: () => void) { if (!lifetime.signal.aborted) cleanups.push(fn) },
    activation: {
      subscribe(fn: (action: Action) => void) {
        if (lifetime.signal.aborted) return () => {}
        listeners.add(fn)
        if (current) fn(current)
        return () => { listeners.delete(fn) }
      },
    },
  }
  // Ordinary offline slots only receive the desktop operations checked by their host.
  type Observer = (value: unknown) => void
  const observations = new Map<string, Set<Observer>>()
  function topic(name: string) {
    const group = new Set<Observer>()
    observations.set(name, group)
    const method = name + ".subscribe"
    return {
      read: () => request(name + ".read", {}),
      async subscribe(fn: Observer) {
        group.add(fn)
        try {
          const value = await request(method, {})
          if (!lifetime.signal.aborted) fn(value)
        } catch (cause) { group.delete(fn); throw cause }
        return () => {
          if (group.delete(fn) && !group.size) void request(method, { active: false }).catch(() => {})
        }
      },
    }
  }
  const slot = {
    ...ctx,
    desktop: {
      host: { describe: () => request("host.describe", {}) },
      context: topic("context"),
      surface: topic("surface"),
      session: {
        subscribe: topic("session").subscribe,
        readSummary: () => request("session.readSummary", {}),
        readMessages: (input: object = {}) => request("session.readMessages", input),
        readTool: (input: object) => request("session.readTool", input),
      },
      navigation: { revealMessage: (input: object) => request("navigation.revealMessage", input) },
      files: {
        download: (input: { filename: string; blob: Blob }) => request("files.download", input),
      },
      composer: { insert: (input: object) => request("composer.insert", input) },
      settings: {
        read: () => request("settings.read", {}),
        write: (input: object) => request("settings.write", input),
      },
      view: {
        open: (id: string) => request("view.open", { id }),
        close: () => request("view.close", {}),
      },
      state: {
        read: () => request("state.read", {}),
        write: (value: unknown) => request("state.write", { value }),
      },
    },
  }
  function exposePageAI(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    const allowed = new Set(["generate", "ask", "reset"])
    for (const [alias, methods] of Object.entries(value)) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(alias) || alias in Object.prototype || !Array.isArray(methods) || methods.length === 0 ||
          new Set(methods).size !== methods.length || methods.some(method => typeof method !== "string" || !allowed.has(method))) continue
      const service = Object.create(null)
      for (const method of methods as string[]) {
        Object.defineProperty(service, method, { enumerable: true, value: (input: object, options?: { signal?: AbortSignal }) =>
          request("ai.call", { alias, method, input }, options?.signal) })
      }
      deps[alias] = service
    }
  }
  type Connection = typeof ctx | typeof slot
  let ready!: (value: Connection) => void
  let reject!: (reason: Error) => void
  const connected = new Promise<Connection>((resolve, fail) => { ready = resolve; reject = fail })
  void connected.catch(() => {})
  const timer = setTimeout(close, 15000)
  function close() {
    if (lifetime.signal.aborted) return
    clearTimeout(timer)
    window.removeEventListener("message", receive)
    lifetime.abort()
    clear()
    listeners.clear()
    for (const group of observations.values()) group.clear()
    provided.clear()
    for (const call of calls.values()) call.abort()
    calls.clear()
    reject(error("unavailable"))
    for (const item of pending.values()) item.finish(undefined, "unavailable")
    port?.close()
    for (const fn of cleanups.reverse()) {
      try { fn() } catch { /* Finish the other disposers. */ }
    }
    cleanups.length = 0
  }
  function attach(next: MessagePort) {
    port = next
    port.addEventListener("close", close, { once: true })
    port.onmessageerror = close
    port.onmessage = ({ data }) => {
      if (data?.version !== 2 || lifetime.signal.aborted) return
      if (data.event === "connected" && !settled) {
        clearTimeout(timer)
        settled = true
        isDesktop = data.desktop === true
        exposePageAI(data.pageAI)
        ready(slot)
      } else if (data.event === "disconnect") close()
      else if (typeof data.id === "string") pending.get(data.id)?.finish(data.result, data.error)
      else if (observations.has(data.event)) {
        for (const fn of observations.get(data.event) ?? []) fn(data.value)
      }
      else if (data.event === "clear") clear()
      else if (data.event === "invoke" && settled) void invoke(data)
      else if (data.event === "cancel") {
        calls.get(data.callId)?.abort()
        calls.delete(data.callId)
      }
      else if (data.event === "activation" && settled) {
        clear()
        const { message, actionId, alias, methods } = data
        activation = new AbortController()
        const signal = activation.signal
        deps[alias] = Object.fromEntries(methods.map((method: string) => [method,
          (input: object, options?: { signal?: AbortSignal }) =>
            request("call", { message, method, input }, options?.signal ? AbortSignal.any([signal, options.signal]) : signal)]))
        actionDeps.add(alias)
        current = { actionId, message, signal }
        for (const fn of listeners) fn(current)
      }
    }
  }
  function receive(event: MessageEvent) {
    if (event.source !== window.parent || event.ports.length !== 1 ||
        event.data?.version !== 2 || event.data.type !== "vykor.plugin-view.connect" || port) return
    window.removeEventListener("message", receive)
    attach(event.ports[0]!)
  }
  // The sandbox cannot download directly. Forward only locally generated files, never fetch a remote URL.
  window.addEventListener("click", event => {
    if (!isDesktop || event.defaultPrevented || !(event.target instanceof Element)) return
    const link = event.target.closest<HTMLAnchorElement>("a[download]")
    if (!link || !["blob:", "data:"].includes(link.protocol)) return
    event.preventDefault()
    const filename = link.download || "download"
    void fetch(link.href, { signal: lifetime.signal }).then(response => response.blob())
      .then(blob => slot.desktop.files.download({ filename, blob }))
      .catch(() => { /* The user can deny the download permission or close the page. */ })
  })
  window.addEventListener("pagehide", close, { once: true })
  Object.defineProperty(window, "vykor", { value: Object.freeze({ connect: () => connected }) })
  window.addEventListener("message", receive)
  window.parent.postMessage({ type: "vykor.plugin-view.ready", version: 2 }, "*")
}
