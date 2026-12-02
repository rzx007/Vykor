import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { WebContents } from "electron"

const state = vi.hoisted(() => ({
  invalidated: undefined as (() => void) | undefined,
  streams: [] as Array<{ signal: AbortSignal; finish: () => void; emit: (value: unknown) => void }>,
  write: vi.fn(),
  create: vi.fn(),
  read: vi.fn(),
  refresh: vi.fn(),
  preferences: {} as Record<string, unknown>,
}))
vi.mock("../../session/session-service", () => {
  const client = { terminal: {
    list: async () => [],
    write: state.write,
    create: state.create,
    read: state.read,
    subscribeEvents({ signal }: { signal: AbortSignal }) {
      return { [Symbol.asyncIterator]() {
        let complete = false
        let pending: ((value: IteratorResult<unknown>) => void) | undefined
        state.streams.push({ signal, finish: () => { complete = true; pending?.({ done: true, value: undefined }) }, emit: value => pending?.({ done: false, value }) })
        return { next: () => complete ? Promise.resolve({ done: true, value: undefined }) : new Promise<IteratorResult<unknown>>(resolve => { pending = resolve }) }
      } }
    },
  } }
  return { desktopSessionService: {
    onDaemonInvalidated: (callback: () => void) => { state.invalidated = callback; return () => {} },
    refreshAgentClient: () => state.refresh().then(() => { state.invalidated?.(); return client }),
    agentClient: async () => client,
  } }
})
vi.mock("../../settings/desktop-preferences", () => ({ getDesktopPreferences: () => state.preferences }))
vi.mock("../../settings/terminal-settings-service", () => ({ desktopTerminalSettingsService: { launchEnvironment: () => ({ MODE: "desktop-terminal" }) } }))
import { desktopTerminalService } from "../terminal-service"

function owner() {
  return Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: vi.fn() }) as unknown as WebContents
}
afterEach(async () => {
  await desktopTerminalService.dispose()
  for (const stream of state.streams) stream.finish()
  state.streams = []
  state.preferences = {}
  for (const mock of [state.write, state.create, state.read, state.refresh]) mock.mockReset()
})
const createInput = { scope: { kind: "session", sessionId: "session" }, runtime: "environment", cols: 80, rows: 24 } as const

it.each(["create", "write"] as const)("marks lost terminal %s responses unknown without replaying the action", async action => {
  state[action].mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({})
  const contents = owner()
  const result = action === "create" ? desktopTerminalService.create(contents, createInput)
    : desktopTerminalService.write(contents, { terminalId: "t1", data: "run once\r" })
  await expect(result).rejects.toThrow(/待核对/)
  expect(state[action]).toHaveBeenCalledOnce()
  expect(state.refresh).not.toHaveBeenCalled()
})

it("passes shell preferences without deciding which execution environment the daemon will use", async () => {
  state.preferences = {
    defaultTerminalShellId: "pwsh",
    terminal: { wslShell: "/bin/bash", wslShellArgs: ["--noprofile"] },
  }
  state.create.mockResolvedValueOnce({ id: "created" })
  await desktopTerminalService.create(owner(), createInput)
  expect(state.create).toHaveBeenCalledWith({
    ...createInput, env: { MODE: "desktop-terminal" }, shellPreferences: {
      nativeId: "pwsh", wsl: { executable: "/bin/bash", args: ["--noprofile"] },
    },
  })
})
describe("terminal events after daemon replacement", () => {
  it("reconnects concurrent failed snapshot reads once and uses the replacement stream", async () => {
    const contents = owner()
    state.refresh.mockResolvedValueOnce(undefined)
    state.read.mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValue({ data: "snapshot" })
    const input = { terminalId: "t1", after: 12 }
    await expect(Promise.all([
      desktopTerminalService.read(contents, input), desktopTerminalService.read(contents, input),
    ])).resolves.toEqual([{ data: "snapshot" }, { data: "snapshot" }])
    expect(state.read.mock.calls).toEqual([[input], [input], [input], [input]])
    expect(state.refresh).toHaveBeenCalledOnce()
    expect(state.streams.map(stream => stream.signal.aborted)).toEqual([true, false])
  })
  it("synchronously aborts the old connection and keeps the replacement subscription when the old pump finishes", async () => {
    const contents = owner()
    await desktopTerminalService.list(contents)
    await vi.waitFor(() => expect(state.streams).toHaveLength(1))
    state.invalidated?.()
    expect(state.streams[0]!.signal.aborted).toBe(true)
    await desktopTerminalService.list(contents)
    await vi.waitFor(() => expect(state.streams).toHaveLength(2))
    state.streams[0]!.finish()
    await new Promise(resolve => setTimeout(resolve, 0))
    await desktopTerminalService.list(contents)
    expect(state.streams).toHaveLength(2)
    state.streams[1]!.emit({ type: "data", terminalId: "new", data: "output" })
    await vi.waitFor(() => expect(contents.send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ data: "output" })))
    state.streams[1]!.finish()
  })
  it("allows a fresh subscription after a stream ends normally", async () => {
    const contents = owner()
    await desktopTerminalService.list(contents)
    await vi.waitFor(() => expect(state.streams).toHaveLength(1))
    state.streams[0]!.finish()
    await new Promise(resolve => setTimeout(resolve, 0))
    await desktopTerminalService.list(contents)
    await vi.waitFor(() => expect(state.streams).toHaveLength(2))
    state.streams[1]!.finish()
  })
})
