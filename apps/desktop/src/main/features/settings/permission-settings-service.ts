import { browserAgentService } from "../browser/browser-agent-service"
import { getDesktopPreferences } from "./desktop-preferences"

export function readBrowserPermissionSettings() {
  return {
    browserDeveloperMode: getDesktopPreferences().browserDeveloperMode === true,
    browserApprovals: browserAgentService.listOriginApprovals(),
  }
}

export function revokeBrowserApproval(input: { sessionId: string; origin: string }): void {
  if (typeof input?.sessionId !== "string" || typeof input.origin !== "string")
    throw new Error("授权对象无效，请重新读取授权列表。")
  browserAgentService.revokeOriginApproval(input.sessionId, input.origin)
}
