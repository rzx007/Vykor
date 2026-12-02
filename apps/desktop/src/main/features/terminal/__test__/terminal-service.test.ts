import { afterEach, expect, it, vi } from "vitest"
import { IpcChannels } from "../../../../shared/ipc-channels"

const state = vi.hoisted(() => ({
  create: vi.fn(),
  library: vi.fn(async () => "original-library"),
  projectList: vi.fn(),
  sessionState: vi.fn(),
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
  state.projectList.mockReset()
  state.sessionState.mockReset()
  state.claim.mockReset()
  state.launchEnvironment.mockClear()
  state.preferences = {}
})
const input = { scope: { kind: "session", sessionId: "session" }, runtime: "environment", cols: 80, rows: 24 } as const
const signal = new AbortController().signal
const client = { terminal: { create: state.create }, session: { library: state.library } } as unknown as Parameters<typeof createDesktopTerminal>[0]
const scoped = {
  session: { projects: state.projectList }, sessions: { getState: state.sessionState },
} as unknown as NonNullable<Parameters<typeof createDesktopTerminal>[4]>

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
  state.claim.mockResolvedValue({ client, signal, connection: { connectionId: "current" } })
  state.create.mockResolvedValue({ id: "created" })

  await expect(handler(event, input, "original-library", "previous")).rejects.toThrow("终端连接已变化")
  expect(state.library).not.toHaveBeenCalled()
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()

  await expect(handler(event, input, "original-library", "current")).resolves.toEqual({ id: "created" })
  expect(state.library).toHaveBeenCalledOnce()
  expect(state.launchEnvironment).toHaveBeenCalledOnce()
  expect(state.create).toHaveBeenCalledOnce()
})

it("starts a session terminal only after checking the window's scoped session and project", async () => {
  state.sessionState.mockResolvedValue({ session: { projectId: "admitted" } })
  state.projectList.mockResolvedValue([{ id: "admitted" }])
  state.create.mockResolvedValue({ id: "created" })
  await expect(createDesktopTerminal(client, input, "original-library", signal, scoped)).resolves.toEqual({ id: "created" })
  expect(state.sessionState).toHaveBeenCalledExactlyOnceWith("session", { signal, partView: "summary" })
  expect(state.projectList).toHaveBeenCalledExactlyOnceWith({ signal })
  expect(state.create).toHaveBeenCalledOnce()
})

it("rejects a foreign project and a session whose owning project cannot be established", async () => {
  const foreign = { ...input, scope: { kind: "project", projectId: "foreign" } } as const
  state.projectList.mockResolvedValue([{ id: "admitted" }])
  await expect(createDesktopTerminal(client, foreign, "original-library", signal, scoped)).rejects.toThrow("未获准")
  state.sessionState.mockResolvedValue({ session: {} })
  await expect(createDesktopTerminal(client, input, "original-library", signal, scoped)).rejects.toThrow("未获准")
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()
})

it("stops before decrypting or dispatching if the document is invalidated during scope confirmation", async () => {
  const controller = new AbortController()
  const owned = { ...input, scope: { kind: "project", projectId: "admitted" } } as const
  state.projectList.mockImplementation(async () => {
    controller.abort()
    return [{ id: "admitted" }]
  })
  await expect(createDesktopTerminal(client, owned, "original-library", controller.signal, scoped)).rejects.toMatchObject({ name: "AbortError" })
  expect(state.launchEnvironment).not.toHaveBeenCalled()
  expect(state.create).not.toHaveBeenCalled()
})
