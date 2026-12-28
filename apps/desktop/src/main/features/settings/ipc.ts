import { BrowserWindow } from "electron"
import { clearBrowserData } from "../browser/browser-data"
import { IpcChannels, IpcEvents } from "../../../shared/ipc-channels"
import type {
  UpdateDesktopBrowserDeveloperModeInput,
  UpdateDesktopLinkOpeningModeInput,
  UpdateDesktopDefaultOpenerInput,
  UpdateDesktopDefaultTerminalShellInput,
  UpdateDesktopNotificationModeInput,
  UpdateDesktopNotificationSoundsInput,
} from "../../../shared/settings-types"
import type { IpcContribution } from "../../core/ipc/types"
import { desktopSettingsService } from "./settings-service"
import { readBrowserPermissionSettings, revokeBrowserApproval } from "./permission-settings-service"

export const settingsIpcContribution: IpcContribution = {
  id: "settings",
  register() {
    return [
      { channel: IpcChannels.settingsClearBrowserData, handler: () => clearBrowserData() },
      { channel: IpcChannels.browserPermissionSettings, handler: () => readBrowserPermissionSettings() },
      {
        channel: IpcChannels.browserRevokeApproval,
        handler: (_event, input) => revokeBrowserApproval(input as Parameters<typeof revokeBrowserApproval>[0]),
      },
      {
        channel: IpcChannels.settingsSnapshot,
        handler: () => desktopSettingsService.snapshot(),
      },
      {
        channel: IpcChannels.settingsUpdateNotificationMode,
        handler: (_event, input) =>
          desktopSettingsService.updateNotificationMode(
            input as UpdateDesktopNotificationModeInput
          ),
      },
      {
        channel: IpcChannels.settingsUpdateNotificationSounds,
        handler: (_event, input) =>
          desktopSettingsService.updateNotificationSounds(
            input as UpdateDesktopNotificationSoundsInput
          ),
      },
      {
        channel: IpcChannels.settingsUpdateBrowserDeveloperMode,
        handler: (_event, input) =>
          desktopSettingsService.updateBrowserDeveloperMode(
            input as UpdateDesktopBrowserDeveloperModeInput
          ),
      },
      {
        channel: IpcChannels.settingsUpdateLinkOpeningMode,
        handler: (_event, input) =>
          desktopSettingsService.updateLinkOpeningMode(input as UpdateDesktopLinkOpeningModeInput),
      },
      {
        channel: IpcChannels.settingsGetLinkOpeningMode,
        handler: () => desktopSettingsService.getLinkOpeningMode(),
      },
      {
        channel: IpcChannels.settingsGetInteractiveUiEnabled,
        handler: () => desktopSettingsService.getInteractiveUiEnabled(),
      },
      {
        channel: IpcChannels.settingsUpdateInteractiveUiEnabled,
        handler: (_event, input) => {
          const enabled = desktopSettingsService.updateInteractiveUiEnabled(input)
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed())
              window.webContents.send(IpcEvents.interactiveUiEnabledChanged, enabled)
          }
          return enabled
        },
      },
      {
        channel: IpcChannels.settingsUpdateDefaultOpener,
        handler: (_event, input) =>
          desktopSettingsService.updateDefaultOpener(input as UpdateDesktopDefaultOpenerInput),
      },
      {
        channel: IpcChannels.settingsUpdateDefaultTerminalShell,
        handler: (_event, input) =>
          desktopSettingsService.updateDefaultTerminalShell(
            input as UpdateDesktopDefaultTerminalShellInput
          ),
      },
    ]
  },
}
