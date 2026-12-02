import { businessDataIpcContribution } from "./business-data/ipc"
import type { IpcContribution } from "../core/ipc/types"
import { browserIpcContribution } from "./browser/ipc"
import { clipboardIpcContribution } from "./clipboard/ipc"
import { computerIpcContribution } from "./computer/ipc"
import { daemonAutoStartIpcContribution } from "./daemon-autostart/ipc"
import { petIpcContribution } from "./pet/ipc"
import { pluginAppsIpcContribution } from "./plugin-apps/ipc"
import { sessionIpcContribution } from "./session/ipc"
import { noteIpcContribution } from "./notes/ipc"
import { settingsIpcContribution } from "./settings/ipc"
import { terminalSettingsIpcContribution } from "./settings/terminal-settings-ipc"
import { gitSettingsIpcContribution } from "./settings/git-settings-ipc"
import { maintenanceSettingsIpcContribution } from "./settings/maintenance-settings-ipc"
import { notificationSettingsIpcContribution } from "./settings/notification-settings-ipc"
import { personalizationManagementIpcContribution } from "./settings/personalization-management-ipc"
import { configurationSettingsIpcContribution } from "./settings/configuration-settings-ipc"
import { terminalIpcContribution } from "./terminal/ipc"
import { trayIpcContribution } from "./tray/ipc"
import { windowControlsIpcContribution } from "./window-controls/ipc"
import { workspaceIpcContribution } from "./workspace/ipc"

export const allIpcContributions: IpcContribution[] = [
  businessDataIpcContribution,
  daemonAutoStartIpcContribution,
  browserIpcContribution,
  windowControlsIpcContribution,
  trayIpcContribution,
  petIpcContribution,
  pluginAppsIpcContribution,
  clipboardIpcContribution,
  computerIpcContribution,
  sessionIpcContribution,
  noteIpcContribution,
  settingsIpcContribution,
  terminalSettingsIpcContribution,
  gitSettingsIpcContribution,
  maintenanceSettingsIpcContribution,
  notificationSettingsIpcContribution,
  personalizationManagementIpcContribution,
  configurationSettingsIpcContribution,
  terminalIpcContribution,
  workspaceIpcContribution,
]
