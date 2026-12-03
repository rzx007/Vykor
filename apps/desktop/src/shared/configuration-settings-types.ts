import type { PortableSettings } from "@rzx/client"

export interface ConfigurationImportFile {
  name: string
  value: unknown
}
export const ConfigurationSettingsChannels = {
  saveFile: "configuration-settings:save-file",
  readFile: "configuration-settings:read-file",
} as const
export interface ConfigurationSettingsAPI {
  saveFile(value: PortableSettings): Promise<string | null>
  readFile(): Promise<ConfigurationImportFile | null>
}
export type ConfigurationSettingsIpcMap = {
  [K in keyof typeof ConfigurationSettingsChannels as (typeof ConfigurationSettingsChannels)[K]]: {
    args: Parameters<ConfigurationSettingsAPI[K]>
    result: Awaited<ReturnType<ConfigurationSettingsAPI[K]>>
  }
}
