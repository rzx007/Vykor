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
  UpdateDesktopDefaultOpenerInput,
  UpdateDesktopDefaultTerminalShellInput,
  UpdateDesktopNotificationModeInput,
  UpdateDesktopNotificationSoundsInput,
} from "../../../shared/settings-types"
import { browserAgentService } from "../browser/browser-agent-service"
import {
  getDesktopPreferences,
  patchDesktopPreferences,
} from "./desktop-preferences"

export interface DesktopSettingsServiceDependencies {
  getPreferences: typeof getDesktopPreferences
  patchPreferences: typeof patchDesktopPreferences
}

const defaultDependencies: DesktopSettingsServiceDependencies = {
  getPreferences: getDesktopPreferences,
  patchPreferences: patchDesktopPreferences,
}

export class DesktopSettingsService {
  constructor(
    private readonly dependencies: DesktopSettingsServiceDependencies = defaultDependencies
  ) {}

  snapshot(): DesktopSettingsSnapshot {
    return buildDesktopSettingsSnapshot(this.dependencies.getPreferences())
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
    return buildDesktopSettingsSnapshot(preferences)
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
    return buildDesktopSettingsSnapshot(preferences)
  }

  async updateDefaultOpener(
    input: UpdateDesktopDefaultOpenerInput
  ): Promise<DesktopSettingsSnapshot> {
    const defaultOpenerId = normalizeDefaultOpenerId(input.defaultOpenerId)
    if (!defaultOpenerId) throw new Error("打开方式不能为空。")
    const preferences = this.dependencies.patchPreferences({ defaultOpenerId })
    return buildDesktopSettingsSnapshot(preferences)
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
    return buildDesktopSettingsSnapshot(preferences)
  }

  async updateDefaultTerminalShell(
    input: UpdateDesktopDefaultTerminalShellInput
  ): Promise<DesktopSettingsSnapshot> {
    const defaultTerminalShellId = normalizeDefaultTerminalShellId(input.defaultTerminalShellId)
    const preferences = this.dependencies.patchPreferences({ defaultTerminalShellId })
    return buildDesktopSettingsSnapshot(preferences)
  }
}

export const desktopSettingsService = new DesktopSettingsService()
