import { normalizeApprovalMode, type VykorClient } from "@rzx/client"
import type {
  CheckDesktopPermissionInput,
  DesktopIsolationSettings,
  DesktopPermissionSettingsSnapshot,
  RevokeDesktopApprovalInput,
  UpdateDesktopPermissionSettingsInput,
} from "../../../shared/permission-settings-types"
import { desktopSessionService } from "../session/session-service"
import { browserAgentService } from "../browser/browser-agent-service"
import { getDesktopPreferences } from "./desktop-preferences"

interface Dependencies {
  daemonClient(): Promise<{
    system: Pick<VykorClient["system"], "permissionSettings" | "checkPermissionSettings" | "patchSettings">
    permissions: Pick<VykorClient["permissions"], "listApprovals" | "revokeApproval">
  }>
  browser: Pick<typeof browserAgentService, "listOriginApprovals" | "revokeOriginApproval">
  getDeveloperMode(): boolean
}

export class DesktopPermissionSettingsService {
  constructor(
    private readonly deps: Dependencies = {
      daemonClient: () => desktopSessionService.agentClient(),
      browser: browserAgentService,
      getDeveloperMode: () => getDesktopPreferences().browserDeveloperMode === true,
    }
  ) {}

  async snapshot(): Promise<DesktopPermissionSettingsSnapshot> {
    const client = await this.deps.daemonClient()
    const [inspected, approvals] = await Promise.all([
      client.system.permissionSettings(),
      client.permissions.listApprovals(),
    ])
    return {
      ...inspected,
      permission: {
        ...inspected.permission,
        mode: normalizeApprovalMode(inspected.permission.mode) ?? "ask",
      },
      browserDeveloperMode: this.deps.getDeveloperMode(),
      toolApprovals: approvals.map(({ id, sessionId, toolName, updatedAt }) => ({
        id,
        sessionId,
        toolName,
        updatedAt,
      })),
      browserApprovals: this.deps.browser.listOriginApprovals(),
    }
  }

  async update(input: UpdateDesktopPermissionSettingsInput): Promise<DesktopPermissionSettingsSnapshot> {
    const { system } = await this.deps.daemonClient()
    await system.patchSettings({ permission: input.permission, expectedPermission: input.expectedPermission })
    try {
      return await this.snapshot()
    } catch {
      throw new Error("权限设置已经保存，但状态刷新失败。请重新读取后继续编辑。")
    }
  }

  async updateIsolation(input: {
    sandbox: DesktopIsolationSettings
    expectedSandbox: DesktopIsolationSettings
  }): Promise<DesktopPermissionSettingsSnapshot> {
    const { system } = await this.deps.daemonClient()
    await system.patchSettings({ sandbox: input.sandbox, expectedSandbox: input.expectedSandbox })
    try {
      return await this.snapshot()
    } catch {
      throw new Error("访问边界已经保存，但状态刷新失败。请重新读取后继续编辑。")
    }
  }

  async check(input: CheckDesktopPermissionInput) {
    const { system } = await this.deps.daemonClient()
    return system.checkPermissionSettings(input)
  }

  async revoke(input: RevokeDesktopApprovalInput): Promise<DesktopPermissionSettingsSnapshot> {
    if (
      input.kind === "browser" &&
      typeof input.sessionId === "string" &&
      typeof input.origin === "string"
    ) {
      this.deps.browser.revokeOriginApproval(input.sessionId, input.origin)
    } else if (input.kind === "tool" && typeof input.id === "string" && input.id.trim()) {
      const client = await this.deps.daemonClient()
      await client.permissions.revokeApproval(input.id)
    } else throw new Error("授权对象无效，请重新读取授权列表。")
    try {
      return await this.snapshot()
    } catch {
      throw new Error("授权已经撤销，但列表刷新失败。请重新读取。")
    }
  }
}

export const desktopPermissionSettingsService = new DesktopPermissionSettingsService()
