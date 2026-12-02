export type { PersonalizationMemoryPreferences, PersonalizationManagementSnapshot } from "@vykor/protocol"
export interface PersonalizationManagementAPI {
  openRule(input: { projectId: string; path: string }): Promise<void>
  openDirectory(input: { projectId: string }): Promise<void>
}
export const PersonalizationManagementChannels = {
  openRule: "personalization-management:open-rule",
  openDirectory: "personalization-management:open-directory",
} as const
export type PersonalizationManagementIpcMap = {
  [
    K in keyof typeof PersonalizationManagementChannels as (typeof PersonalizationManagementChannels)[K]
  ]: {
    args: Parameters<PersonalizationManagementAPI[K]>
    result: Awaited<ReturnType<PersonalizationManagementAPI[K]>>
  }
}
