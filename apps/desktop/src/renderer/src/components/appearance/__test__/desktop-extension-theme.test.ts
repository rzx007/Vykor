import { expect, it } from "vitest"
import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { applyExtensionTheme } from "../extension-theme"
import { parseAppearancePreferences } from "../appearance-preferences"

it("overlays verified theme settings below the user's colors and fonts, including an explicit default font", () => {
  const theme: DesktopExtensionEntry = {
    sourceKey: "source",
    pluginId: "test",
    id: "paper",
    title: "纸张",
    scope: "user",
    version: "1.0",
    packageDigest: "digest",
    requiredCapabilities: ["desktop:render"],
    approvedCapabilities: ["desktop:render"],
    placement: "appearance.theme",
    uiFont: "inter",
    codeFont: "consolas",
    colors: { light: { background: "#aaccee", foreground: "#aabbcc" } },
  }
  const personal = parseAppearancePreferences(
    JSON.stringify({
      version: 1,
      palettePreset: { sourceKey: "source", pluginId: "test", id: "paper" },
      colors: { light: { foreground: "#fefefe" } },
      fontOverrides: { uiFont: true },
    })
  )
  const effective = applyExtensionTheme(personal, theme)
  expect(effective).toMatchObject({
    colors: { light: { background: "#AACCEE", foreground: "#FEFEFE" } },
    uiFont: "system",
    codeFont: "consolas",
  })
  expect(applyExtensionTheme(personal, null)).toBe(personal)
  expect(applyExtensionTheme(personal, { ...theme, sourceKey: "other" })).toBe(personal)
  expect(personal.colors.light.background).toBeNull()
})
