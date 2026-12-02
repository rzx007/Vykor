import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import {
  normalizeNotificationEvents,
  type DesktopNotificationEvents,
} from "../../../shared/notification-settings-types"
import { join } from "node:path"
import {
  validateTerminalSettings,
  type TerminalSettings,
} from "../../../shared/terminal-settings-types"
import type { DesktopComputerAppGrant } from "../../../shared/computer-types"

import {
  isDesktopNotificationMode,
  isDesktopLinkOpeningMode,
  normalizeNotificationSounds,
  normalizeDefaultOpenerId,
  normalizeDefaultTerminalShellId,
  type DesktopDaemonOnboardingState,
  type DesktopInstallIdentity,
  type DesktopNotificationMode,
  type DesktopLinkOpeningMode,
  type DesktopNotificationSounds,
} from "../../../shared/settings-types"

export interface DesktopNotificationTarget {
  id: string
  sessionId: string
  libraryID?: string
  permissionId?: string
  goalId?: string
  objectiveVersion?: number
  questionId?: string
  kind: "reply" | "approval" | "question" | "goal" | "open"
  resolved?: boolean
  reply?: { id: string; text: string; recovery?: string; expectedRevision?: number }
}

export interface DesktopPreferences {
  notificationMode: DesktopNotificationMode
  notificationSounds?: DesktopNotificationSounds
  notificationEvents?: DesktopNotificationEvents
  notifiedEventIds?: string[]
  notificationTargets?: DesktopNotificationTarget[]
  browserDeveloperMode?: boolean
  interactiveUiEnabled?: boolean
  computerEnabled?: boolean
  computerAlwaysForeground?: boolean
  computerAppGrants?: DesktopComputerAppGrant[]
  linkOpeningMode?: DesktopLinkOpeningMode
  noteQuickShortcut?: string
  noteWindowAlwaysOnTop?: boolean
  defaultOpenerId?: string
  defaultTerminalShellId?: string
  terminal?: TerminalSettings
  installIdentity?: DesktopInstallIdentity
  daemonOnboardingState?: DesktopDaemonOnboardingState
}

export type DesktopPreferencesPatch = Omit<
  Partial<DesktopPreferences>,
  "defaultTerminalShellId"
> & {
  defaultTerminalShellId?: string | null
}

const defaults: DesktopPreferences = { notificationMode: "when_unfocused" }

export function resolveDesktopPreferencesPath(userDataDir: string): string {
  return join(userDataDir, "desktop-preferences.json")
}

export function getDesktopPreferencesAt(userDataDir: string): DesktopPreferences {
  const filePath = resolveDesktopPreferencesPath(userDataDir)
  if (!existsSync(filePath)) return defaults
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<DesktopPreferences>
    const defaultOpenerId = normalizeDefaultOpenerId(raw.defaultOpenerId)
    const defaultTerminalShellId = normalizeDefaultTerminalShellId(raw.defaultTerminalShellId)
    return {
      notificationMode: isDesktopNotificationMode(raw.notificationMode)
        ? raw.notificationMode
        : defaults.notificationMode,
      ...(raw.notificationSounds !== undefined
        ? { notificationSounds: normalizeNotificationSounds(raw.notificationSounds) }
        : {}),
      ...(raw.notificationEvents
        ? { notificationEvents: normalizeNotificationEvents(raw.notificationEvents) }
        : {}),
      ...(Array.isArray(raw.notifiedEventIds)
        ? {
            notifiedEventIds: raw.notifiedEventIds
              .filter((value): value is string => typeof value === "string")
              .slice(-1000),
          }
        : {}),
      ...(raw.notificationTargets
        ? { notificationTargets: normalizeNotificationTargets(raw.notificationTargets) }
        : {}),
      ...(raw.browserDeveloperMode === true ? { browserDeveloperMode: true } : {}),
      ...(raw.interactiveUiEnabled === true ? { interactiveUiEnabled: true } : {}),
      ...(typeof raw.computerEnabled === "boolean" ? { computerEnabled: raw.computerEnabled } : {}),
      ...(typeof raw.computerAlwaysForeground === "boolean"
        ? { computerAlwaysForeground: raw.computerAlwaysForeground }
        : {}),
      ...(raw.computerAppGrants
        ? { computerAppGrants: normalizeComputerAppGrants(raw.computerAppGrants) }
        : {}),
      ...(isDesktopLinkOpeningMode(raw.linkOpeningMode)
        ? { linkOpeningMode: raw.linkOpeningMode }
        : {}),
      ...(typeof raw.noteQuickShortcut === "string"
        ? { noteQuickShortcut: raw.noteQuickShortcut }
        : {}),
      ...(typeof raw.noteWindowAlwaysOnTop === "boolean"
        ? { noteWindowAlwaysOnTop: raw.noteWindowAlwaysOnTop }
        : {}),
      ...(defaultOpenerId ? { defaultOpenerId } : {}),
      ...(defaultTerminalShellId ? { defaultTerminalShellId } : {}),
      ...(raw.terminal ? { terminal: validateTerminalSettings(raw.terminal) } : {}),
      ...(isInstallIdentity(raw.installIdentity) ? { installIdentity: raw.installIdentity } : {}),
      ...(isOnboardingState(raw.daemonOnboardingState)
        ? { daemonOnboardingState: raw.daemonOnboardingState }
        : {}),
    }
  } catch {
    return defaults
  }
}

export function patchDesktopPreferencesAt(
  userDataDir: string,
  patch: DesktopPreferencesPatch
): DesktopPreferences {
  const next = { ...getDesktopPreferencesAt(userDataDir), ...patch }
  const defaultOpenerId = normalizeDefaultOpenerId(next.defaultOpenerId)
  const defaultTerminalShellId = normalizeDefaultTerminalShellId(next.defaultTerminalShellId)
  const persisted: DesktopPreferences = {
    notificationMode: next.notificationMode,
    ...(next.notificationSounds !== undefined
      ? { notificationSounds: normalizeNotificationSounds(next.notificationSounds) }
      : {}),
    ...(next.notificationEvents
      ? { notificationEvents: normalizeNotificationEvents(next.notificationEvents) }
      : {}),
    ...(Array.isArray(next.notifiedEventIds)
      ? {
          notifiedEventIds: next.notifiedEventIds
            .filter((value): value is string => typeof value === "string")
            .slice(-1000),
        }
      : {}),
    ...(next.notificationTargets
      ? { notificationTargets: normalizeNotificationTargets(next.notificationTargets) }
      : {}),
    ...(next.browserDeveloperMode === true ? { browserDeveloperMode: true } : {}),
    ...(next.interactiveUiEnabled === true ? { interactiveUiEnabled: true } : {}),
    ...(typeof next.computerEnabled === "boolean" ? { computerEnabled: next.computerEnabled } : {}),
    ...(typeof next.computerAlwaysForeground === "boolean"
      ? { computerAlwaysForeground: next.computerAlwaysForeground }
      : {}),
    ...(next.computerAppGrants
      ? { computerAppGrants: normalizeComputerAppGrants(next.computerAppGrants) }
      : {}),
    ...(isDesktopLinkOpeningMode(next.linkOpeningMode)
      ? { linkOpeningMode: next.linkOpeningMode }
      : {}),
    ...(typeof next.noteQuickShortcut === "string"
      ? { noteQuickShortcut: next.noteQuickShortcut }
      : {}),
    ...(typeof next.noteWindowAlwaysOnTop === "boolean"
      ? { noteWindowAlwaysOnTop: next.noteWindowAlwaysOnTop }
      : {}),
    ...(defaultOpenerId ? { defaultOpenerId } : {}),
    ...(defaultTerminalShellId ? { defaultTerminalShellId } : {}),
    ...(next.terminal ? { terminal: validateTerminalSettings(next.terminal) } : {}),
    ...(isInstallIdentity(next.installIdentity) ? { installIdentity: next.installIdentity } : {}),
    ...(isOnboardingState(next.daemonOnboardingState)
      ? { daemonOnboardingState: next.daemonOnboardingState }
      : {}),
  }
  const target = resolveDesktopPreferencesPath(userDataDir)
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(persisted, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(temporary, target)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return persisted
}

function isInstallIdentity(value: unknown): value is DesktopInstallIdentity {
  return value === "new" || value === "existing"
}

function normalizeComputerAppGrants(value: unknown): DesktopComputerAppGrant[] {
  if (!Array.isArray(value)) return []
  const grants = new Map<string, DesktopComputerAppGrant>()
  for (const item of value) {
    if (
      item &&
      typeof item.id === "string" &&
      item.id.trim() &&
      item.id.length <= 1024 &&
      typeof item.name === "string" &&
      item.name.trim() &&
      item.name.length <= 256
    ) {
      grants.set(item.id, { id: item.id, name: item.name })
    }
  }
  return [...grants.values()]
}

function normalizeNotificationTargets(value: unknown): DesktopNotificationTarget[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (item): item is DesktopNotificationTarget =>
        item &&
        typeof item === "object" &&
        /^[a-f0-9]{16}$/.test(item.id) &&
        typeof item.sessionId === "string" &&
        item.sessionId.length > 0 &&
        (item.libraryID === undefined ||
          (typeof item.libraryID === "string" && item.libraryID.length > 0)) &&
        ["reply", "approval", "question", "goal", "open"].includes(item.kind) &&
        (item.permissionId === undefined || typeof item.permissionId === "string") &&
        (item.kind !== "goal" ||
          (typeof item.goalId === "string" &&
            item.goalId.length > 0 &&
            Number.isSafeInteger(item.objectiveVersion) &&
            item.objectiveVersion > 0 &&
            typeof item.questionId === "string" &&
            item.questionId.length > 0)) &&
        (item.resolved === undefined || typeof item.resolved === "boolean") &&
        (item.reply === undefined ||
          (typeof item.reply?.id === "string" &&
            typeof item.reply?.text === "string" &&
            (item.reply.recovery === undefined ||
              (typeof item.reply.recovery === "string" && item.reply.recovery.length > 0)) &&
            (item.reply.expectedRevision === undefined ||
              (Number.isSafeInteger(item.reply.expectedRevision) &&
                item.reply.expectedRevision >= 0))))
    )
    .slice(-1000)
}

function isOnboardingState(value: unknown): value is DesktopDaemonOnboardingState {
  return value === "pending" || value === "enabled" || value === "dismissed"
}
