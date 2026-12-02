import { describe, expect, it, vi } from "vitest"

import {
  buildDesktopSettingsSnapshot,
  type DesktopLinkOpeningMode,
} from "../../../shared/settings-types"
import { browserAgentService } from "../browser/browser-agent-service"
import { DesktopSettingsService } from "./settings-service"

const defaultSnapshot = {
  notificationMode: "when_unfocused",
  notificationSounds: {
    completed: "staplebops-01",
    needs_input: "staplebops-02",
    failed: "nope-03",
  },
  browserDeveloperMode: false,
  defaultOpenerId: null,
  defaultTerminalShellId: null,
} as const

const preferences = () => ({
  notificationMode: "when_unfocused" as const,
})

describe("buildDesktopSettingsSnapshot", () => {
  it("enables all sounds by default and preserves individually disabled sounds", () => {
    expect(buildDesktopSettingsSnapshot({})).toMatchObject({
      notificationSounds: {
        completed: "staplebops-01",
        needs_input: "staplebops-02",
        failed: "nope-03",
      },
    })
    expect(
      buildDesktopSettingsSnapshot(
        {
          notificationSounds: { completed: false, needs_input: true, failed: false },
        }
      )
    ).toMatchObject({
      notificationSounds: { completed: "none", needs_input: "staplebops-02", failed: "none" },
    })
  })

  it("defaults safely", () => {
    expect(buildDesktopSettingsSnapshot({})).toEqual(defaultSnapshot)
  })

  it("preserves valid notification and desktop preference values", () => {
    expect(
      buildDesktopSettingsSnapshot(
        {
          notificationMode: "always",
          defaultOpenerId: "  vscode  ",
          defaultTerminalShellId: "  pwsh  ",
        }
      )
    ).toMatchObject({
      notificationMode: "always",
      defaultOpenerId: "vscode",
      defaultTerminalShellId: "pwsh",
    })
  })

  it("normalizes unknown or blank preference values", () => {
    expect(
      buildDesktopSettingsSnapshot(
        {
          notificationMode: "chatty",
          defaultOpenerId: "   ",
          defaultTerminalShellId: "system",
        }
      )
    ).toMatchObject({
      notificationMode: "when_unfocused",
      defaultOpenerId: null,
      defaultTerminalShellId: null,
    })
  })

  it("defaults browser developer mode to off", () => {
    expect(buildDesktopSettingsSnapshot({}).browserDeveloperMode).toBe(false)
    expect(
      buildDesktopSettingsSnapshot({ browserDeveloperMode: "yes" as never })
        .browserDeveloperMode
    ).toBe(false)
  })

  it("reads only an explicit true browser developer mode flag", () => {
    expect(
      buildDesktopSettingsSnapshot({ browserDeveloperMode: true }).browserDeveloperMode
    ).toBe(true)
  })

})

describe("DesktopSettingsService.updateLinkOpeningMode", () => {
  function fixture(savedMode?: DesktopLinkOpeningMode) {
    const patchPreferences = vi.fn((patch: { linkOpeningMode?: DesktopLinkOpeningMode }) => ({
      notificationMode: "never" as const,
      ...patch,
    }))
    return {
      patchPreferences,
      service: new DesktopSettingsService({
        getPreferences: () => ({ ...preferences(), linkOpeningMode: savedMode }),
        patchPreferences,
      }),
    }
  }

  it.each(["ask", "builtin", "system"] as const)(
    "saves %s locally even when the daemon is unavailable",
    async (mode) => {
      const { service, patchPreferences } = fixture()
      expect(await service.updateLinkOpeningMode({ linkOpeningMode: mode })).toBe(mode)
      expect(patchPreferences).toHaveBeenCalledExactlyOnceWith({ linkOpeningMode: mode })
    }
  )

  it("asks by default without contacting the daemon", () => {
    const { service } = fixture()
    expect(service.getLinkOpeningMode()).toBe("ask")
  })

  it.each(["ask", "builtin", "system", "invalid"])(
    "reads %s without contacting the daemon",
    (mode) => {
      const { service } = fixture(mode as DesktopLinkOpeningMode)
      expect(service.getLinkOpeningMode()).toBe(mode === "invalid" ? "ask" : mode)
    }
  )

  it("rejects an invalid mode before writing preferences", async () => {
    const { service, patchPreferences } = fixture()
    await expect(
      service.updateLinkOpeningMode({ linkOpeningMode: "other" as never })
    ).rejects.toThrow("请选择")
    expect(patchPreferences).not.toHaveBeenCalled()
  })
})

describe("DesktopSettingsService.updateBrowserDeveloperMode", () => {
  function serviceWith(patchPreferences: ReturnType<typeof vi.fn>): DesktopSettingsService {
    return new DesktopSettingsService({
      getPreferences: preferences,
      patchPreferences: patchPreferences as never,
    })
  }

  it("rejects a non-boolean developer mode before persisting", async () => {
    const patchPreferences = vi.fn()
    const service = serviceWith(patchPreferences)

    await expect(service.updateBrowserDeveloperMode({ enabled: "true" as never })).rejects.toThrow(
      "Developer mode must be a boolean."
    )
    expect(patchPreferences).not.toHaveBeenCalled()
  })

  it("persists the boolean and reflects it in the returned snapshot", async () => {
    const patchPreferences = vi.fn((patch: { browserDeveloperMode?: boolean }) => ({
      notificationMode: "when_unfocused" as const,
      ...patch,
    }))
    const service = serviceWith(patchPreferences)

    const result = await service.updateBrowserDeveloperMode({ enabled: true })

    expect(patchPreferences).toHaveBeenCalledWith({ browserDeveloperMode: true })
    expect(result.browserDeveloperMode).toBe(true)
  })

  it("stops an active capture immediately when developer mode is disabled", async () => {
    const patchPreferences = vi.fn((patch: { browserDeveloperMode?: boolean }) => ({
      notificationMode: "when_unfocused" as const,
      ...patch,
    }))
    const service = serviceWith(patchPreferences)
    const stop = vi.spyOn(browserAgentService, "stopDeveloperDiagnostics").mockReturnValue(true)

    try {
      await service.updateBrowserDeveloperMode({ enabled: false })
      expect(stop).toHaveBeenCalledOnce()
    } finally {
      stop.mockRestore()
    }
  })

  it("keeps an active capture when developer mode is enabled", async () => {
    const patchPreferences = vi.fn((patch: { browserDeveloperMode?: boolean }) => ({
      notificationMode: "when_unfocused" as const,
      ...patch,
    }))
    const service = serviceWith(patchPreferences)
    const stop = vi.spyOn(browserAgentService, "stopDeveloperDiagnostics").mockReturnValue(true)

    try {
      await service.updateBrowserDeveloperMode({ enabled: true })
      expect(stop).not.toHaveBeenCalled()
    } finally {
      stop.mockRestore()
    }
  })
})
