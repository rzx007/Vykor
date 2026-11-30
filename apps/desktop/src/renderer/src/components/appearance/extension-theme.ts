import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import {
  normalizeHexColor,
  type AppearancePreferences,
  type AppearancePalette,
} from "./appearance-preferences"
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from "./appearance-fonts"

export function applyExtensionTheme(
  personal: AppearancePreferences,
  theme: DesktopExtensionEntry | null
): AppearancePreferences {
  if (!theme || theme.placement !== "appearance.theme") return personal
  const palette = (mode: "light" | "dark"): AppearancePalette => {
    const source = theme.colors?.[mode]
    return {
      background: personal.colors[mode].background ?? normalizeHexColor(source?.background ?? ""),
      foreground: personal.colors[mode].foreground ?? normalizeHexColor(source?.foreground ?? ""),
    }
  }
  return {
    ...personal,
    colors: { light: palette("light"), dark: palette("dark") },
    uiFont:
      personal.uiFont === "system" && !personal.fontOverrides?.uiFont
        ? (UI_FONT_OPTIONS.find((option) => option.id === theme.uiFont)?.id ?? personal.uiFont)
        : personal.uiFont,
    codeFont:
      personal.codeFont === "system" && !personal.fontOverrides?.codeFont
        ? (CODE_FONT_OPTIONS.find((option) => option.id === theme.codeFont)?.id ??
          personal.codeFont)
        : personal.codeFont,
  }
}
