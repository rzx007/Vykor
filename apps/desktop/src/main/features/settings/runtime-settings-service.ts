import { desktopSessionService } from "../session/session-service"
import type { RuntimeSettingsAPI } from "../../../shared/runtime-settings-types"

export class DesktopRuntimeSettingsService implements RuntimeSettingsAPI {
  async snapshot(input: { cwd?: string } = {}) {
    return (await desktopSessionService.agentClient()).system.runtimeEnvironment(input)
  }
  async save(input: Parameters<RuntimeSettingsAPI["save"]>[0]) {
    return (await desktopSessionService.agentClient()).system.saveRuntimeEnvironment(input)
  }
  async check(input: Parameters<RuntimeSettingsAPI["check"]>[0]) {
    return (await desktopSessionService.agentClient()).system.checkRuntimeEnvironment(input)
  }
  async restart(input: { stopActive?: boolean } = {}) {
    await desktopSessionService.restartDaemon(input)
    return this.snapshot()
  }
}
export const desktopRuntimeSettingsService = new DesktopRuntimeSettingsService()
