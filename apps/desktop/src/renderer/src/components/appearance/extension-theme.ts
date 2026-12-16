import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import {
  normalizeHexColor,
  type PersonalTheme,
  type AppearancePreferences,
  type AppearancePalette,
} from "./appearance-preferences"
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from "./appearance-fonts"

export const MIST_COLORS = {
  light: { background: "#E8F2F2", foreground: "#1E353A" },
  dark: { background: "#192A30", foreground: "#DCEDEC" },
} as const

type ThemeBase = Pick<PersonalTheme, "uiFont" | "codeFont"> & {
  colors?: DesktopExtensionEntry["colors"] | PersonalTheme["colors"]
}

export type AppearanceThemeEntry = Pick<
  DesktopExtensionEntry,
  "sourceKey" | "pluginId" | "id" | "placement" | "colors" | "uiFont" | "codeFont"
>

export function appearanceThemeBase(
  preferences: AppearancePreferences,
  entry: AppearanceThemeEntry | null
): ThemeBase | undefined {
  const selection = preferences.palettePreset
  if (selection === "mist") return { colors: MIST_COLORS }
  if (selection && "personalId" in selection)
    return preferences.personalThemes?.find((t) => t.id === selection.personalId)
  if (!entry || entry.placement !== "appearance.theme" || !selection) return undefined
  if (
    selection.pluginId !== entry.pluginId ||
    selection.sourceKey !== entry.sourceKey ||
    selection.id !== entry.id
  )
    return undefined
  return entry
}

export function applyExtensionTheme(
  personal: AppearancePreferences,
  entry: AppearanceThemeEntry | null
): AppearancePreferences {
  const theme = appearanceThemeBase(personal, entry)
  if (!theme) return personal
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
