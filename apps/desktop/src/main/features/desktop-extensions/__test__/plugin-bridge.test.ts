// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { installPluginBridge } from "../plugin-bridge"

const ports: MessagePort[] = []

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"))
  for (const port of ports.splice(0)) port.close()
  vi.unstubAllGlobals()
})

function makeDocument(pageAI?: Record<string, string[]>) {
  const frame = new EventTarget()
  vi.stubGlobal("window", frame)
  vi.stubGlobal("location", { origin: "https://plugin.test" })
  Object.assign(frame, { parent: frame, postMessage: vi.fn() })
  installPluginBridge()
  const channel = new MessageChannel()
  ports.push(channel.port1, channel.port2)
  frame.dispatchEvent(Object.assign(new Event("message"), {
    source: frame,
    origin: "https://plugin.test",
    data: { type: "vykor.plugin-view.connect", version: 2 },
    ports: [channel.port2],
  }))
  channel.port1.postMessage({ version: 2, event: "connected", desktop: true, ...(pageAI && { pageAI }) })
  return { frame: frame as EventTarget & { vykor: { connect(): Promise<any> } }, port: channel.port1 }
}

it("routes every typed desktop operation through the shared v2 connection", async () => {
  const { frame, port } = makeDocument()
  const requests: Array<{ method: string; params: unknown }> = []
  port.onmessage = ({ data }) => {
    if (data.event === "connected") return
    requests.push({ method: data.method, params: data.params })
    port.postMessage({ version: 2, id: data.id, result: data.method })
  }

  const connection = await frame.vykor.connect()
  expect(connection.desktop).toBeDefined()
  const desktop = connection.desktop
  await desktop.host.describe()
  await desktop.context.read()
  await desktop.surface.read()
  await desktop.session.readSummary()
  await desktop.session.readMessages({ cursor: "1" })
  await desktop.session.readTool({ messageId: "m", partId: "p" })
  await desktop.navigation.revealMessage({ messageId: "m" })
  await desktop.composer.insert({ text: "draft" })
  await desktop.settings.read()
  await desktop.settings.write({ id: "layout", value: "compact" })
  await desktop.view.open("dashboard")
  await desktop.view.close()
  await desktop.state.read()
  await desktop.state.write({ saved: true })

  expect(requests.map(item => item.method)).toEqual([
    "host.describe", "context.read", "surface.read",
    "session.readSummary", "session.readMessages", "session.readTool", "navigation.revealMessage",
    "composer.insert", "settings.read", "settings.write", "view.open", "view.close", "state.read", "state.write",
  ])
  expect(requests[4]!.params).toEqual({ cursor: "1" })
})

it("exposes only granted model and assistant dependencies and connects lazily", async () => {
  const { frame, port } = makeDocument({ model: ["generate"], assistant: ["ask", "reset"] })
  const calls: Array<{ method: string; params: any }> = []
  port.onmessage = ({ data }) => {
    if (data.event === "connected") return
    calls.push({ method: data.method, params: data.params })
    const result = data.params.method === "reset" ? true : "fixture result"
    port.postMessage({ version: 2, id: data.id, result })
  }

  const connection = await frame.vykor.connect()
  expect(connection.deps.model).toBeDefined()
  expect(connection.deps.assistant).toBeDefined()
  expect(calls).toEqual([])
  await expect(connection.deps.model.generate({ instruction: "summarize", input: "hello" })).resolves.toBe("fixture result")
  await expect(connection.deps.assistant.ask({ thread: "thread-1", context: "context", input: "hello" })).resolves.toBe("fixture result")
  await expect(connection.deps.assistant.reset({ thread: "thread-1" })).resolves.toBe(true)
  expect(calls).toEqual([
    { method: "ai.call", params: { alias: "model", method: "generate", input: { instruction: "summarize", input: "hello" } } },
    { method: "ai.call", params: { alias: "assistant", method: "ask", input: { thread: "thread-1", context: "context", input: "hello" } } },
    { method: "ai.call", params: { alias: "assistant", method: "reset", input: { thread: "thread-1" } } },
  ])
})

it("cancels the same host request when a model reply times out", async () => {
  const { frame, port } = makeDocument({ polish: ["generate"] })
  const calls: { id: string; method: string }[] = []
  port.onmessage = ({ data }) => calls.push(data)
  const { deps } = await frame.vykor.connect()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const pending = expect(deps.polish.generate({ instruction: "", input: "draft" })).rejects.toMatchObject({ code: "timeout" })
    vi.advanceTimersByTime(120_000)
    await pending
  } finally { vi.useRealTimers() }
  await vi.waitFor(() => expect(calls.map(c => c.method)).toEqual(["ai.call", "cancel"]))
  expect(calls[0]!.id).toBe(calls[1]!.id)
})

it("ignores unsupported or unapproved AI names and methods from the host handshake", async () => {
  const { frame, port } = makeDocument({ model: ["generate", "complete"], assistant: ["ask"], other: ["run"] })
  const requests: string[] = []
  port.onmessage = ({ data }) => { if (data.event !== "connected") requests.push(data.method) }
  const connection = await frame.vykor.connect()
  expect(connection.deps.model).toBeUndefined()
  expect(connection.deps.assistant).toBeDefined()
  expect(connection.deps.other).toBeUndefined()
  expect(requests).toEqual([])
})

it("preserves plugin-defined aliases while limiting methods to platform AI contracts", async () => {
  const { frame, port } = makeDocument({ polish: ["generate"], __proto__: ["ask"] } as Record<string, string[]>)
  port.onmessage = ({ data }) => {
    if (data.event === "connected") return
    port.postMessage({ version: 2, id: data.id, result: "polished" })
  }
  const connection = await frame.vykor.connect()
  expect(connection.deps.polish).toBeDefined()
  await expect(connection.deps.polish.generate({ instruction: "rewrite", input: "text" })).resolves.toBe("polished")
})
