import { isOptionalDesktopPermission } from "@vykor/protocol"
import type { PluginInfo } from "@vykor/protocol"

export type DesktopPluginInfo = PluginInfo

/** The approved selection can only narrow capabilities found in the original install preview. */
export function selectedPluginPermissions(requested: string[], optional: unknown): string[] {
  return requested.filter(permission => !isOptionalDesktopPermission(permission) ||
    (Array.isArray(optional) && optional.includes(permission)))
}

export interface DesktopPluginArchiveFailureDetail {
  code: string
  path?: string
}

export interface DesktopPluginArchiveFailedResult {
  status: "failed"
  message: string
  details: DesktopPluginArchiveFailureDetail[]
}

export interface DesktopPluginArchiveInstalledResult {
  status: "installed"
  snapshot?: DesktopPluginSnapshot
  pluginName: string
  refreshPending?: true
}

export interface DesktopPluginArchiveUnknownResult {
  status: "unknown"
  pluginName: string
  message: "安装结果暂时无法确认，请刷新插件列表。"
  details?: DesktopPluginArchiveFailureDetail[]
}

export type DesktopPluginArchiveConfirmResult =
  | DesktopPluginArchiveInstalledResult
  | DesktopPluginArchiveUnknownResult
  | DesktopPluginArchiveFailedResult


export interface DesktopPluginSnapshot {
  cwd: string
  plugins: DesktopPluginInfo[]
  warnings: string[]
}
