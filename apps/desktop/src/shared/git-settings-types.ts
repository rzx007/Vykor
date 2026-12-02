import type { DesktopGitDiffScope } from "./git-types"
import type { GitDetection, GitIdentity, GitIdentityEdit, ProjectGitSettings } from "@vykor/protocol"
export type { GitDetection, GitIdentity } from "@vykor/protocol"

export const GitSettingsChannels = {
  local: "git-settings:local",
  preferences: "git-settings:preferences",
  localIdentity: "git-settings:local-identity",
  readPreferences: "git-settings:read-preferences",
} as const
export interface GitPreferences {
  defaultScope: DesktopGitDiffScope
  viewMode: "unified" | "split"
  ignoreWhitespace: boolean
  branchPrefix: string
  defaultTaskLocation: "current" | "worktree"
  readonly worktreeRoot: string | null
  autoCleanup: boolean
}
export const defaultGitPreferences: GitPreferences = {
  defaultScope: "uncommitted",
  viewMode: "unified",
  ignoreWhitespace: false,
  branchPrefix: "vykor/",
  defaultTaskLocation: "current",
  worktreeRoot: null,
  autoCleanup: false,
}
export interface LocalGitSettings {
  preferences: GitPreferences
  desktopGit: GitDetection
  globalIdentity: GitIdentity | null
  errors: string[]
}
export type GitSettingsSnapshot = LocalGitSettings & Omit<ProjectGitSettings, "target"> & { target?: string }
export interface UpdateGitPreferencesInput {
  preferences: GitPreferences
  expected: GitPreferences
}
export interface GitSettingsAPI {
  readPreferences(): Promise<GitPreferences>
  readLocal(): Promise<LocalGitSettings>
  updatePreferences(input: UpdateGitPreferencesInput): Promise<GitPreferences>
  updateLocalIdentity(input: GitIdentityEdit): Promise<LocalGitSettings>
}
export interface GitSettingsIpcMap {
  [GitSettingsChannels.readPreferences]: { args: []; result: GitPreferences }
  [GitSettingsChannels.local]: { args: []; result: LocalGitSettings }
  [GitSettingsChannels.preferences]: {
    args: [input: UpdateGitPreferencesInput]
    result: GitPreferences
  }
  [GitSettingsChannels.localIdentity]: {
    args: [input: GitIdentityEdit]
    result: LocalGitSettings
  }
}
