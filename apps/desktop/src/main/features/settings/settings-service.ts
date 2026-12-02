import type { ProtocolClient, VykorClient } from "@rzx/client"

import {
  buildDesktopSettingsSnapshot,
  isDesktopNotificationMode,
  isDesktopLinkOpeningMode,
  isDesktopSoundId,
  normalizeDefaultOpenerId,
  normalizeDefaultTerminalShellId,
} from "../../../shared/settings-types"
import type {
  DesktopSettingsSnapshot,
  DesktopLinkOpeningMode,
  UpdateDesktopBrowserDeveloperModeInput,
  UpdateDesktopLinkOpeningModeInput,
  UpdateDesktopCustomInstructionsInput,
  UpdateDesktopDefaultOpenerInput,
  UpdateDesktopDefaultTerminalShellInput,
  UpdateDesktopNotificationModeInput,
  UpdateDesktopNotificationSoundsInput,
  UpdateDesktopReasoningVisibilityInput,
} from "../../../shared/settings-types"
import { desktopSessionService } from "../session/session-service"
import { browserAgentService } from "../browser/browser-agent-service"
import {
  getDesktopPreferences,
  patchDesktopPreferences,
  type DesktopPreferences,
} from "./desktop-preferences"

interface SettingsClient {
  protocol: Pick<ProtocolClient, "capabilities">
  system: Pick<VykorClient["system"], "getSettings" | "patchSettings">
}

export interface DesktopSettingsServiceDependencies {
  daemonClient(): Promise<SettingsClient>
  refreshDaemonClient(): Promise<SettingsClient>
  getPreferences: typeof getDesktopPreferences
  patchPreferences: typeof patchDesktopPreferences
}

const defaultDependencies: DesktopSettingsServiceDependencies = {
  daemonClient: () => desktopSessionService.agentClient(),
  refreshDaemonClient: () => desktopSessionService.refreshAgentClient(),
  getPreferences: getDesktopPreferences,
  patchPreferences: patchDesktopPreferences,
}

export class DesktopSettingsService {
  constructor(
    private readonly dependencies: DesktopSettingsServiceDependencies = defaultDependencies
  ) {}

  snapshot(): Promise<DesktopSettingsSnapshot> {
    return this.snapshotWithPreferences(this.dependencies.getPreferences())
  }

  async updateCustomInstructions(
    input: UpdateDesktopCustomInstructionsInput
  ): Promise<DesktopSettingsSnapshot> {
    if (typeof input.content !== "string") throw new Error("自定义指令必须是文本。")
    const { system } = await this.dependencies.daemonClient()
    const settings = await system.patchSettings({ systemPrompt: input.content })
    return buildDesktopSettingsSnapshot(settings, this.dependencies.getPreferences())
  }

  async updateReasoningVisibility(
    input: UpdateDesktopReasoningVisibilityInput
  ): Promise<DesktopSettingsSnapshot> {
    if (typeof input.showReasoning !== "boolean") {
      throw new Error("思考过程展示开关必须是布尔值。")
    }
    const { system } = await this.dependencies.daemonClient()
    const settings = await system.patchSettings({ showReasoning: input.showReasoning })
    return buildDesktopSettingsSnapshot(settings, this.dependencies.getPreferences())
  }

  async updateBrowserDeveloperMode(
    input: UpdateDesktopBrowserDeveloperModeInput
  ): Promise<DesktopSettingsSnapshot> {
    if (typeof input.enabled !== "boolean") {
      throw new Error("Developer mode must be a boolean.")
    }
    const preferences = this.dependencies.patchPreferences({
      browserDeveloperMode: input.enabled,
    })
    // Turning the switch off must immediately tear down any active capture,
    // not just block the next tool call.
    if (!input.enabled) browserAgentService.stopDeveloperDiagnostics()
    return this.snapshotWithPreferences(preferences)
  }

  async updateNotificationMode(
    input: UpdateDesktopNotificationModeInput
  ): Promise<DesktopSettingsSnapshot> {
    if (!isDesktopNotificationMode(input.notificationMode)) {
      throw new Error("未知的通知设置，请选择从不、仅失去焦点时或始终。")
    }
    const preferences = this.dependencies.patchPreferences({
      notificationMode: input.notificationMode,
    })
    return this.snapshotWithPreferences(preferences)
  }

  async updateDefaultOpener(
    input: UpdateDesktopDefaultOpenerInput
  ): Promise<DesktopSettingsSnapshot> {
    const defaultOpenerId = normalizeDefaultOpenerId(input.defaultOpenerId)
    if (!defaultOpenerId) throw new Error("打开方式不能为空。")
    const preferences = this.dependencies.patchPreferences({ defaultOpenerId })
    return this.snapshotWithPreferences(preferences)
  }

  getLinkOpeningMode(): DesktopLinkOpeningMode {
    const mode = this.dependencies.getPreferences().linkOpeningMode
    return isDesktopLinkOpeningMode(mode) ? mode : "ask"
  }

  getInteractiveUiEnabled(): boolean {
    return this.dependencies.getPreferences().interactiveUiEnabled === true
  }

  updateInteractiveUiEnabled(enabled: unknown): boolean {
    if (typeof enabled !== "boolean") throw new Error("生成交互界面的设置必须是开关值。")
    return (
      this.dependencies.patchPreferences({ interactiveUiEnabled: enabled }).interactiveUiEnabled ===
      true
    )
  }

  async updateLinkOpeningMode(
    input: UpdateDesktopLinkOpeningModeInput
  ): Promise<DesktopLinkOpeningMode> {
    if (!isDesktopLinkOpeningMode(input?.linkOpeningMode)) {
      throw new Error("请选择每次询问、Vykor 内置浏览器或系统默认浏览器。")
    }
    this.dependencies.patchPreferences({ linkOpeningMode: input.linkOpeningMode })
    return input.linkOpeningMode
  }

  async updateNotificationSounds(
    input: UpdateDesktopNotificationSoundsInput
  ): Promise<DesktopSettingsSnapshot> {
    const sounds = input?.notificationSounds
    if (
      !sounds ||
      !isDesktopSoundId(sounds.completed) ||
      !isDesktopSoundId(sounds.needs_input) ||
      !isDesktopSoundId(sounds.failed)
    ) {
      throw new Error("请选择列表中的音效，或选择无声音。")
    }
    const preferences = this.dependencies.patchPreferences({ notificationSounds: sounds })
    return this.snapshotWithPreferences(preferences)
  }

  async updateDefaultTerminalShell(
    input: UpdateDesktopDefaultTerminalShellInput
  ): Promise<DesktopSettingsSnapshot> {
    const defaultTerminalShellId = normalizeDefaultTerminalShellId(input.defaultTerminalShellId)
    const preferences = this.dependencies.patchPreferences({ defaultTerminalShellId })
    return this.snapshotWithPreferences(preferences)
  }

  private async snapshotWithPreferences(
    preferences: DesktopPreferences
  ): Promise<DesktopSettingsSnapshot> {
    try {
      return await this.withDaemonRetry(async (client) => {
        const [settings, capabilities] = await Promise.all([
          client.system.getSettings(),
          client.protocol.capabilities(),
        ])
        return buildDesktopSettingsSnapshot(settings, preferences, {
          wslSupported: capabilities.agentEnvironments?.wsl ?? false,
        })
      })
    } catch {
      return buildDesktopSettingsSnapshot({}, preferences, {
        wslSupported: false,
      })
    }
  }

  private async withDaemonRetry<T>(operation: (client: SettingsClient) => Promise<T>): Promise<T> {
    try {
      return await operation(await this.dependencies.daemonClient())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (
        !message.includes("Failed to fetch") &&
        !message.includes("ECONNREFUSED") &&
        !message.includes("ECONNRESET")
      ) {
        throw error
      }
      return await operation(await this.dependencies.refreshDaemonClient())
    }
  }
}

export const desktopSettingsService = new DesktopSettingsService()
