import { afterEach, expect, it, vi } from "vitest"
import { IpcChannels } from "../../../../shared/ipc-channels"

const state = vi.hoisted(() => ({
  create: vi.fn(),
  library: vi.fn(async () => "original-library"),
  claim: vi.fn(),
  launchEnvironment: vi.fn(() => ({ MODE: "desktop-terminal" })),
  preferences: {} as Record<string, unknown>,
}))
vi.mock("electron", () => ({ net: {}, protocol: {} }))
vi.mock("@vykor/server", () => ({ listDetectedTerminalShells: vi.fn(), toPublicTerminalShells: vi.fn() }))
vi.mock("../../session/renderer-session-access", () => ({ desktopRendererSessionAccess: () => state.claim }))
vi.mock("../../settings/desktop-preferences", () => ({ getDesktopPreferences: () => state.preferences }))
vi.mock("../../settings/terminal-settings-service", () => ({
  desktopTerminalSettingsService: { launchEnvironment: state.launchEnvironment },
}))
import { createDesktopTerminal } from "../terminal-service"
import { terminalIpcContribution } from "../ipc"

afterEach(() => {
  state.create.mockReset()
  state.library.mockClear()
  state.claim.mockReset()
  state.launchEnvironment.mockClear()
  state.preferences = {}
})
const input = { scope: { kind: "session", sessionId: "session" }, runtime: "environment", cols: 80, rows: 24 } as const
const signal = new AbortController().signal
const client = { terminal: { create: state.create }, session: { library: state.library } } as unknown as Parameters<typeof createDesktopTerminal>[0]

it("marks a lost create response unknown without replaying it", async () => {
  state.create.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  await expect(createDesktopTerminal(client, input, "original-library", signal)).rejects.toThrow(/待核对/)
  expect(state.create).toHaveBeenCalledOnce()
})

it("injects native preferences and environment only into the daemon request", async () => {
  state.preferences = {
    defaultTerminalShellId: "pwsh",
    terminal: { wslShell: "/bin/bash", wslShellArgs: ["--noprofile"] },
  }
  state.create.mockResolvedValueOnce({ id: "created" })
  await expect(createDesktopTerminal(client, input, "original-library", signal)).resolves.toEqual({ id: "created" })
  expect(state.create).toHaveBeenCalledWith({
    ...input, env: { MODE: "desktop-terminal" }, shellPreferences: {
      nativeId: "pwsh", wsl: { executable: "/bin/bash", args: ["--noprofile"] },
    },
  }, { signal })
})

it("rejects a replacement library before decrypting device preferences or dispatching", async () => {
  await expect(createDesktopTerminal(client, input, "replacement-library", signal)).rejects.toThrow("终端连接已变化")
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()
})

it("rejects a replaced renderer connection in the same library before starting a terminal", async () => {
  const url = "http://127.0.0.1:5173/index.html"
  const frame = { url }
  const sender = { mainFrame: frame }
  const ctx = { paths: { rendererUrl: url }, windowManager: { getMain: () => ({ webContents: sender }) } } as never
  const event = { sender, senderFrame: frame } as never
  const { handler } = terminalIpcContribution.register(ctx).find(({ channel }) => channel === IpcChannels.terminalCreate)!
  const unscopedCreate = vi.fn()
  state.claim.mockResolvedValue({ scopedClient: client, client: { terminal: { create: unscopedCreate } }, signal, connection: { connectionId: "current" } })
  state.create.mockResolvedValue({ id: "created" })

  await expect(handler(event, input, "original-library", "previous")).rejects.toThrow("终端连接已变化")
  expect(state.library).not.toHaveBeenCalled()
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()

  await expect(handler(event, input, "original-library", "current")).resolves.toEqual({ id: "created" })
  expect(state.library).toHaveBeenCalledOnce()
  expect(state.launchEnvironment).toHaveBeenCalledOnce()
  expect(state.create).toHaveBeenCalledOnce()
  expect(unscopedCreate).not.toHaveBeenCalled()
})

it("stops before decrypting or dispatching if the document is invalidated during library confirmation", async () => {
  const controller = new AbortController()
  state.library.mockImplementationOnce(async () => {
    controller.abort()
    return "original-library"
  })
  await expect(createDesktopTerminal(client, input, "original-library", controller.signal)).rejects.toMatchObject({ name: "AbortError" })
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()
})
