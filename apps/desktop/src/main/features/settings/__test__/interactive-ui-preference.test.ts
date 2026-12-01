import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { IpcChannels } from "@shared/ipc-channels"
import { getDesktopPreferences } from "../desktop-preferences"
import { settingsIpcContribution } from "../ipc"

const { getPath } = vi.hoisted(() => ({ getPath: vi.fn() }))
vi.mock("electron", () => ({ app: { getPath }, BrowserWindow: { getAllWindows: () => [] } }))

it("persists the interactive UI switch through the settings IPC", () => {
  const userData = join(process.env.VYKOR_CONFIG_DIR!, "user-data")
  mkdirSync(userData)
  getPath.mockReturnValue(userData)
  const handlers = settingsIpcContribution.register({} as never)
  const invoke = (channel: typeof IpcChannels[keyof typeof IpcChannels], ...args: unknown[]) =>
    handlers.find((entry) => entry.channel === channel)!.handler({} as never, ...args)

  expect(invoke(IpcChannels.settingsGetInteractiveUiEnabled)).toBe(false)
  expect(invoke(IpcChannels.settingsUpdateInteractiveUiEnabled, true)).toBe(true)
  expect(invoke(IpcChannels.settingsGetInteractiveUiEnabled)).toBe(true)
  expect(getDesktopPreferences()).toMatchObject({ interactiveUiEnabled: true })
  expect(invoke(IpcChannels.settingsUpdateInteractiveUiEnabled, false)).toBe(false)
  expect(invoke(IpcChannels.settingsGetInteractiveUiEnabled)).toBe(false)
  expect(getDesktopPreferences()).not.toHaveProperty("interactiveUiEnabled")
})
