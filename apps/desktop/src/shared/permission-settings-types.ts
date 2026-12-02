import type {
  IsolationSettings,
  PermissionSettingsRules,
  PermissionSettingsSnapshot,
  SavedApprovalSummary,
} from "@vykor/protocol"

export type DesktopPermissionRules = PermissionSettingsRules
export type DesktopIsolationSettings = IsolationSettings
export interface BrowserPermissionSettings {
  browserDeveloperMode: boolean
  browserApprovals: Array<{ sessionId: string; origin: string }>
}

export interface DesktopPermissionSettingsSnapshot extends PermissionSettingsSnapshot, BrowserPermissionSettings {
  toolApprovals: SavedApprovalSummary[]
}

export type RevokeDesktopApprovalInput =
  | { kind: "tool"; id: string }
  | { kind: "browser"; sessionId: string; origin: string }
