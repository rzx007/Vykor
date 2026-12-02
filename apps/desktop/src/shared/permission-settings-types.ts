import type {
  CheckPermissionSettingsInput,
  IsolationSettings,
  PermissionSettingsRules,
  PermissionSettingsSnapshot,
} from "@vykor/protocol"

export type DesktopPermissionRules = PermissionSettingsRules
export type DesktopIsolationSettings = IsolationSettings
export type CheckDesktopPermissionInput = CheckPermissionSettingsInput

export interface DesktopPermissionSettingsSnapshot extends PermissionSettingsSnapshot {
  browserDeveloperMode: boolean
  toolApprovals: Array<{ id: string; sessionId: string; toolName: string; updatedAt: number }>
  browserApprovals: Array<{ sessionId: string; origin: string }>
}

export interface UpdateDesktopPermissionSettingsInput {
  permission: DesktopPermissionRules
  expectedPermission: DesktopPermissionRules
}

export interface RevokeDesktopApprovalInput {
  kind: "tool" | "browser"
  id?: string
  sessionId?: string
  origin?: string
}
