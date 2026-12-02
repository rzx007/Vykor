import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let directory = ""
const { shown, mode } = vi.hoisted(() => ({ shown: vi.fn(), mode: { value: "show" } }))
vi.mock("node:child_process", () => ({ execFile: (_command: unknown, _args: unknown, _options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => callback(null, "Enabled REG_DWORD 0x1", "") }))
vi.mock("electron", () => ({
  app: { getPath: () => directory, isPackaged: false }, shell: { openExternal: vi.fn(async () => {}) },
  Notification: class {
    static isSupported() { return true }
    listeners = new Map<string, () => void>()
    once(name: string, callback: () => void) { this.listeners.set(name, callback) }
    removeAllListeners() { this.listeners.clear() }
    show() { shown(); this.listeners.get(mode.value)?.() }
  },
}))

describe("notification settings", () => {
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "vykor-notifications-")); mode.value = "show"; shown.mockClear() })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); vi.resetModules() })

  it("persists each event switch without changing sounds and rejects stale writes", async () => {
    const { desktopNotificationSettingsService: service } = await import("./notification-settings-service")
    const { patchDesktopPreferences, getDesktopPreferences } = await import("./desktop-preferences")
    patchDesktopPreferences({ notificationSounds: { completed: "none", failed: "nope-03", needs_input: "none" } })
    const initial = await service.snapshot()
    await service.updateEvents({ events: { completed: false, failed: true, needs_input: false }, expectedEvents: initial.events })
    expect((await service.snapshot()).events).toEqual({ completed: false, failed: true, needs_input: false })
    expect(getDesktopPreferences().notificationSounds).toEqual({ completed: "none", failed: "nope-03", needs_input: "none" })
    await expect(service.updateEvents({ events: initial.events, expectedEvents: initial.events })).rejects.toThrow("其他窗口")
  })

  it("reports the native notification's show and failure events rather than claiming success on submission", async () => {
    const { desktopNotificationSettingsService: service } = await import("./notification-settings-service")
    expect(await service.test()).toMatchObject({ status: "shown" })
    mode.value = "failed"
    expect(await service.test()).toMatchObject({ status: "failed" })
    expect(shown).toHaveBeenCalledTimes(2)
  })

})
