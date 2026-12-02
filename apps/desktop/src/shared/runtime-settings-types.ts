import type {
  CheckRuntimeEnvironmentInput,
  RuntimeEnvironmentCheck,
  RuntimeEnvironmentSettingsSnapshot,
  SaveRuntimeEnvironmentInput,
} from "@vykor/protocol"

export type { RuntimeEnvironmentConfig } from "@vykor/protocol"
export type RuntimeSettingsSnapshot = RuntimeEnvironmentSettingsSnapshot
export const RuntimeSettingsChannels = { snapshot: "runtime-settings:snapshot", save: "runtime-settings:save", check: "runtime-settings:check", restart: "runtime-settings:restart" } as const
export interface RuntimeSettingsAPI {
  snapshot(input?: { cwd?: string }): Promise<RuntimeSettingsSnapshot>
  save(input: SaveRuntimeEnvironmentInput): Promise<RuntimeSettingsSnapshot>
  check(input: CheckRuntimeEnvironmentInput): Promise<RuntimeEnvironmentCheck[]>
  restart(input?: { stopActive?: boolean }): Promise<RuntimeSettingsSnapshot>
}
export type RuntimeSettingsIpcMap = {
  [K in keyof typeof RuntimeSettingsChannels as (typeof RuntimeSettingsChannels)[K]]: {
    args: Parameters<RuntimeSettingsAPI[K]>; result: Awaited<ReturnType<RuntimeSettingsAPI[K]>>
  }
}
