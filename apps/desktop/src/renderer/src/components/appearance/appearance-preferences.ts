import type { DesktopExtensionKey } from "@shared/desktop-extension-types"

export const APPEARANCE_STORAGE_KEY = "vykor-desktop-appearance-v1"

export const UI_FONT_SIZE_RANGE = { min: 12, max: 18 } as const
export const CODE_FONT_SIZE_RANGE = { min: 11, max: 18 } as const
export const GLASS_STRENGTH_RANGE = { min: 0, max: 100 } as const

export type AppearanceTheme = "system" | "light" | "dark"
export type AccentPresetId = "neutral" | "blue" | "violet" | "terracotta" | "green"
export type UiFontId = "system" | "segoe-ui" | "inter"
export type CodeFontId = "system" | "cascadia-code" | "cascadia-mono" | "geist-mono" | "consolas"
export type ReducedMotionPreference = "system" | "on" | "off"
export type AppearancePalette = {
  background: `#${string}` | null
  foreground: `#${string}` | null
}

export type ThemeSelection = null | "mist" | { personalId: string } | DesktopExtensionKey
export type PersonalTheme = {
  id: string
  name: string
  colors: Record<"light" | "dark", AppearancePalette>
  uiFont?: UiFontId
  codeFont?: CodeFontId
}

export type AppearancePreferences = {
  palettePreset: ThemeSelection
  personalThemes?: PersonalTheme[]
  version: 1
  theme: AppearanceTheme
  accent: { kind: "preset"; id: AccentPresetId } | { kind: "custom"; value: `#${string}` }
  colors: Record<"light" | "dark", AppearancePalette>
  uiFont: UiFontId
  codeFont: CodeFontId
  fontOverrides?: Partial<Record<"uiFont" | "codeFont", true>>
  uiFontSize: number
  codeFontSize: number
  reducedMotion: ReducedMotionPreference
  streamingTextAnimation: boolean
  glassStrength: number
}

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = {
  palettePreset: null,
  version: 1,
  theme: "system",
  accent: { kind: "preset", id: "neutral" },
  colors: {
    light: { background: null, foreground: null },
    dark: { background: null, foreground: null },
  },
  uiFont: "system",
  codeFont: "system",
  uiFontSize: 14,
  codeFontSize: 14,
  reducedMotion: "system",
  streamingTextAnimation: true,
  glassStrength: 35,
}

const THEMES = new Set<AppearanceTheme>(["system", "light", "dark"])
const ACCENT_PRESETS = new Set<AccentPresetId>(["neutral", "blue", "violet", "terracotta", "green"])
const UI_FONTS = new Set<UiFontId>(["system", "segoe-ui", "inter"])
const CODE_FONTS = new Set<CodeFontId>([
  "system",
  "cascadia-code",
  "cascadia-mono",
  "geist-mono",
  "consolas",
])
const REDUCED_MOTION_VALUES = new Set<ReducedMotionPreference>(["system", "on", "off"])

function createDefaultPreferences(): AppearancePreferences {
  return {
    ...DEFAULT_APPEARANCE_PREFERENCES,
    accent: { ...DEFAULT_APPEARANCE_PREFERENCES.accent },
    colors: {
      light: { ...DEFAULT_APPEARANCE_PREFERENCES.colors.light },
      dark: { ...DEFAULT_APPEARANCE_PREFERENCES.colors.dark },
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isSetMember<T extends string>(values: ReadonlySet<T>, value: unknown): value is T {
  return typeof value === "string" && values.has(value as T)
}

function normalizeIntegerPreference(
  value: unknown,
  fallback: number,
  range: { min: number; max: number }
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback
  }

  return Math.min(range.max, Math.max(range.min, Math.round(value)))
}

function parseAccent(value: unknown): AppearancePreferences["accent"] {
  if (!isRecord(value)) {
    return { ...DEFAULT_APPEARANCE_PREFERENCES.accent }
  }

  if (value.kind === "preset" && isSetMember(ACCENT_PRESETS, value.id)) {
    return { kind: "preset", id: value.id }
  }

  if (value.kind === "custom" && typeof value.value === "string") {
    const normalized = normalizeHexColor(value.value)
    if (normalized) {
      return { kind: "custom", value: normalized }
    }
  }

  return { ...DEFAULT_APPEARANCE_PREFERENCES.accent }
}

export function normalizeHexColor(value: string): `#${string}` | null {
  const candidate = value.trim().replace(/^#/, "")
  if (!/^[0-9A-Fa-f]{6}$/.test(candidate)) {
    return null
  }

  return `#${candidate.toUpperCase()}`
}

function parsePalette(value: unknown): AppearancePalette {
  const palette = isRecord(value) ? value : {}
  return {
    background:
      typeof palette.background === "string" ? normalizeHexColor(palette.background) : null,
    foreground:
      typeof palette.foreground === "string" ? normalizeHexColor(palette.foreground) : null,
  }
}

function readThemeLibrary(value: unknown): PersonalTheme[] {
  if (!Array.isArray(value)) return []
  const themes: PersonalTheme[] = []
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      !isRecord(item.colors) ||
      themes.some((theme) => theme.id === item.id)
    )
      continue
    themes.push({
      id: item.id,
      name: item.name.trim(),
      colors: { light: parsePalette(item.colors.light), dark: parsePalette(item.colors.dark) },
      ...(isSetMember(UI_FONTS, item.uiFont) ? { uiFont: item.uiFont } : {}),
      ...(isSetMember(CODE_FONTS, item.codeFont) ? { codeFont: item.codeFont } : {}),
    })
  }
  return themes
}

function parseThemeSelection(value: unknown, themes: PersonalTheme[]): ThemeSelection {
  if (value === "mist") return value
  if (isRecord(value)) {
    if (typeof value.personalId === "string" && themes.some((t) => t.id === value.personalId))
      return { personalId: value.personalId }
    const { sourceKey, pluginId, id } = value
    if (typeof sourceKey === "string" && typeof pluginId === "string" && typeof id === "string")
      return { sourceKey, pluginId, id }
  }
  return null
}

export function parseAppearancePreferences(raw: string | null): AppearancePreferences {
  if (raw === null) {
    return createDefaultPreferences()
  }

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return createDefaultPreferences()
  }

  if (!isRecord(value) || value.version !== 1) {
    return createDefaultPreferences()
  }

  const defaults = createDefaultPreferences()
  const personalThemes = readThemeLibrary(value.personalThemes)
  const palettePreset = parseThemeSelection(value.palettePreset, personalThemes)
  return {
    palettePreset,
    ...(personalThemes.length ? { personalThemes } : {}),
    version: 1,
    theme: isSetMember(THEMES, value.theme) ? value.theme : defaults.theme,
    accent: parseAccent(value.accent),
    colors: {
      light: parsePalette(isRecord(value.colors) ? value.colors.light : null),
      dark: parsePalette(isRecord(value.colors) ? value.colors.dark : null),
    },
    uiFont: isSetMember(UI_FONTS, value.uiFont) ? value.uiFont : defaults.uiFont,
    codeFont: isSetMember(CODE_FONTS, value.codeFont) ? value.codeFont : defaults.codeFont,
    ...(isRecord(value.fontOverrides) &&
    (value.fontOverrides.uiFont === true || value.fontOverrides.codeFont === true)
      ? {
          fontOverrides: {
            ...(value.fontOverrides.uiFont === true ? { uiFont: true as const } : {}),
            ...(value.fontOverrides.codeFont === true ? { codeFont: true as const } : {}),
          },
        }
      : {}),
    uiFontSize: normalizeIntegerPreference(
      value.uiFontSize,
      defaults.uiFontSize,
      UI_FONT_SIZE_RANGE
    ),
    codeFontSize: normalizeIntegerPreference(
      value.codeFontSize,
      defaults.codeFontSize,
      CODE_FONT_SIZE_RANGE
    ),
    glassStrength: normalizeIntegerPreference(
      value.glassStrength,
      defaults.glassStrength,
      GLASS_STRENGTH_RANGE
    ),
    reducedMotion: isSetMember(REDUCED_MOTION_VALUES, value.reducedMotion)
      ? value.reducedMotion
      : defaults.reducedMotion,
    streamingTextAnimation:
      typeof value.streamingTextAnimation === "boolean"
        ? value.streamingTextAnimation
        : defaults.streamingTextAnimation,
  }
}
