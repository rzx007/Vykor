export type DesktopLinkOpeningMode = "ask" | "builtin" | "system"
export type DesktopNotificationMode = "never" | "when_unfocused" | "always"
export type DesktopNotificationSound = "completed" | "needs_input" | "failed"
export type DesktopNotificationSounds = Record<DesktopNotificationSound, string>

export const DESKTOP_SOUND_OPTIONS = [
  { value: "none", label: "无声音" },
  ...(
    [
      ["alert", "Alert", 10],
      ["bip-bop", "Bip-bop", 10],
      ["staplebops", "Staplebops", 7],
      ["nope", "Nope", 12],
      ["yup", "Yup", 6],
    ] as const
  ).flatMap(([prefix, label, count]) =>
    Array.from({ length: count }, (_, index) => {
      const number = String(index + 1).padStart(2, "0")
      return { value: `${prefix}-${number}`, label: `${label} ${number}` }
    })
  ),
]

const defaultNotificationSounds: DesktopNotificationSounds = {
  completed: "staplebops-01",
  needs_input: "staplebops-02",
  failed: "nope-03",
}

export function isDesktopSoundId(value: unknown): value is string {
  return typeof value === "string" && DESKTOP_SOUND_OPTIONS.some((option) => option.value === value)
}
export type DesktopAgentEnvironment = "native" | "wsl"
export type DesktopDaemonOnboardingState = "pending" | "enabled" | "dismissed"
export type DesktopInstallIdentity = "new" | "existing"

export interface DesktopDaemonAutoStartSnapshot {
  configured: boolean
  serviceState: "not-installed" | "stopped" | "running" | "unknown"
  enabled: boolean
  onboardingState: DesktopDaemonOnboardingState
  showOnboarding: boolean
}

export interface DesktopSettingsSnapshot {
  notificationMode: DesktopNotificationMode
  notificationSounds: DesktopNotificationSounds
  browserDeveloperMode: boolean
  defaultOpenerId: string | null
  defaultTerminalShellId: string | null
}

export interface UpdateDesktopNotificationModeInput {
  notificationMode: DesktopNotificationMode
}

export interface UpdateDesktopNotificationSoundsInput {
  notificationSounds: DesktopNotificationSounds
}

export function normalizeNotificationSounds(value: unknown): DesktopNotificationSounds {
  const sounds = isRecord(value) ? value : {}
  const read = (status: DesktopNotificationSound): string => {
    const sound = sounds[status]
    if (sound === false) return "none"
    return isDesktopSoundId(sound) ? sound : defaultNotificationSounds[status]
  }
  return {
    completed: read("completed"),
    needs_input: read("needs_input"),
    failed: read("failed"),
  }
}

export interface UpdateDesktopBrowserDeveloperModeInput {
  enabled: boolean
}

export interface UpdateDesktopLinkOpeningModeInput {
  linkOpeningMode: DesktopLinkOpeningMode
}

export function isDesktopLinkOpeningMode(value: unknown): value is DesktopLinkOpeningMode {
  return value === "ask" || value === "builtin" || value === "system"
}

export interface UpdateDesktopDefaultOpenerInput {
  defaultOpenerId: string
}

export interface UpdateDesktopDefaultTerminalShellInput {
  defaultTerminalShellId: string | null
}

export function normalizeDefaultOpenerId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeDefaultTerminalShellId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === "system") return null
  return trimmed
}

export function buildDesktopSettingsSnapshot(
  preferences: Partial<{
    notificationMode: unknown
    notificationSounds: unknown
    defaultOpenerId: unknown
    defaultTerminalShellId: unknown
    browserDeveloperMode: unknown
  }> = {}
): DesktopSettingsSnapshot {
  return {
    notificationMode: isDesktopNotificationMode(preferences.notificationMode)
      ? preferences.notificationMode
      : "when_unfocused",
    notificationSounds: normalizeNotificationSounds(preferences.notificationSounds),
    browserDeveloperMode: preferences.browserDeveloperMode === true,
    defaultOpenerId: normalizeDefaultOpenerId(preferences.defaultOpenerId),
    defaultTerminalShellId: normalizeDefaultTerminalShellId(preferences.defaultTerminalShellId),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function isDesktopNotificationMode(value: unknown): value is DesktopNotificationMode {
  return value === "never" || value === "when_unfocused" || value === "always"
}
