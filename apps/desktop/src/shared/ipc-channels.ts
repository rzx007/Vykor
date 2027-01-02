import { DesktopExtensionChannels, type DesktopExtensionIpcMap } from "./desktop-extension-types"
import { BusinessDataChannels, type BusinessDataIpcMap } from "./business-data-types"
import type { DesktopTextMenuAction, DesktopTextMenuInput } from "./clipboard-types"
import type { DesktopComputerActivity, DesktopComputerAppGrant, DesktopComputerAvailability, DesktopComputerControl, DesktopComputerInteractionReply, DesktopComputerSettings, DesktopComputerSettingsUpdate } from "./computer-types"
import type { DesktopWindowThemeSource } from "./window-theme-types"
import { TerminalSettingsChannels, type TerminalSettingsIpcMap } from "./terminal-settings-types"
import { GitSettingsChannels, type GitSettingsIpcMap } from "./git-settings-types"
import {
  MaintenanceSettingsChannels,
  type MaintenanceSettingsIpcMap,
} from "./maintenance-settings-types"
import {
  NotificationSettingsChannels,
  type NotificationSettingsIpcMap,
} from "./notification-settings-types"
import {
  PersonalizationManagementChannels,
  type PersonalizationManagementIpcMap,
} from "./personalization-management-types"
import {
  ConfigurationSettingsChannels,
  type ConfigurationSettingsIpcMap,
} from "./configuration-settings-types"
import type { BrowserPermissionSettings } from "./permission-settings-types"
import type {
  AddAnnotationInput,
  AnnotationIdInput,
  BrowserAnnotationSnapshot,
  SetAnnotationModeInput,
} from "./browser-annotation"
import type {
  DesktopSessionConnectResult,
  DesktopSessionHostInfo,
  DesktopDaemonStatus,
  DesktopProjectDirectory,
  BindDesktopAgentSessionInput,
  ReplyDesktopComputerPermissionInput,
  SendDesktopPromptInput,
} from "./session-types"
import type { DesktopPluginAppsAPI } from "./plugin-app-types"
import type {
  WorkspaceListFilesInput,
  WorkspaceListFilesResult,
  WorkspaceCopyPathInput,
  WorkspaceReadFileInput,
  WorkspaceWriteFileInput,
  WorkspaceReadFileResult,
  WorkspaceRevealPathInput,
  WorkspaceOpenWithInput,
  WorkspaceOpener,
} from "./workspace-types"
import type {
  DesktopDetectedTerminalShell,
  DesktopTerminalCreateInput,
  DesktopTerminalRecord,
} from "./terminal-types"
import type {
  CreateDesktopNoteInput,
  DesktopNote,
  UpdateDesktopNoteInput,
  DesktopNoteOrganizationSnapshot,
  SaveDesktopNoteOrganizationInput,
} from "./note-types"
import type {
  DesktopGitChangesInput,
  DesktopGitChangesResult,
  DesktopGitFileDiffInput,
  DesktopGitFileDiffResult,
  DesktopGitIsRepositoryInput,
  DesktopGitIsRepositoryResult,
} from "./git-types"
import type {
  DesktopSettingsSnapshot,
  DesktopDaemonAutoStartSnapshot,
  UpdateDesktopBrowserDeveloperModeInput,
  UpdateDesktopLinkOpeningModeInput,
  DesktopLinkOpeningMode,
  UpdateDesktopDefaultOpenerInput,
  UpdateDesktopDefaultTerminalShellInput,
  UpdateDesktopNotificationModeInput,
  UpdateDesktopNotificationSoundsInput,
} from "./settings-types"
import type {
  DesktopAttachmentAssetInput,
} from "./attachment-types"
import type { DesktopUpdateState } from "./update-types"
import type {
  DesktopWindowMaterialPreference,
  DesktopWindowMaterialState,
} from "./window-material-types"

export const IpcChannels = {
  pluginAppsPrepareMessage: "plugin-apps:prepareMessage",
  pluginAppsSubmitMessage: "plugin-apps:submitMessage",
  pluginAppsGetMessageSubmission: "plugin-apps:getMessageSubmission",
  pluginAppsCancelMessage: "plugin-apps:cancelMessage",
  pluginAppsUpdateModelContext: "plugin-apps:updateModelContext",
  pluginAppsPreparePromptContexts: "plugin-apps:preparePromptContexts",
  pluginAppsOpen: "plugin-apps:open",
  pluginAppsOpenToolResult: "plugin-apps:openToolResult",
  pluginAppsMount: "plugin-apps:mount",
  pluginAppsRefresh: "plugin-apps:refresh",
  pluginAppsPrepareTool: "plugin-apps:prepareTool",
  pluginAppsInvokeTool: "plugin-apps:invokeTool",
  pluginAppsGetAction: "plugin-apps:getAction",
  pluginAppsCancelTool: "plugin-apps:cancelTool",
  pluginAppsReadResource: "plugin-apps:readResource",
  pluginAppsListResources: "plugin-apps:listResources",
  pluginAppsListResourceTemplates: "plugin-apps:listResourceTemplates",
  pluginAppsClose: "plugin-apps:close",
  pluginAppsRejectMenuOpen: "plugin-apps:rejectMenuOpen",
  pluginAppsRelease: "plugin-apps:release",
  appGetInfo: "app:get-info",
  appGetPlatform: "app:get-platform",
  appQuit: "app:quit",

  updateGetState: "update:get-state",
  updateDownload: "update:download",
  updateInstall: "update:install",

  windowShowMain: "window:show-main",
  windowMinimize: "window:minimize",
  windowClose: "window:close",
  windowToggleMaximize: "window:toggle-maximize",
  windowIsMaximized: "window:is-maximized",
  windowGetZoomLevel: "window:get-zoom-level",
  windowSetZoomLevel: "window:set-zoom-level",
  windowOpenExternal: "window:open-external",
  windowGetMaterial: "window:get-material",
  windowSetMaterial: "window:set-material",
  windowSetThemeSource: "window:set-theme-source",

  downloadList: "downloads:list",
  downloadAction: "downloads:action",
  browserTabUpdate: "browser:tab:update",
  browserReadAnnotations: "browser:annotations:read",
  browserSetAnnotationMode: "browser:annotations:mode",
  browserFocusAnnotation: "browser:annotations:focus",
  browserRemoveAnnotation: "browser:annotations:remove",
  browserAddAnnotation: "browser:annotation:add",

  trayNotify: "tray:notify",
  trayNotificationReady: "tray:notification-ready",

  petShow: "pet:show",
  petHide: "pet:hide",
  petToggle: "pet:toggle",
  petGetState: "pet:get-state",
  petSetAlwaysOnTop: "pet:set-always-on-top",
  petSetIgnoreMouseEvents: "pet:set-ignore-mouse-events",

  sessionConnect: "session:connect",
  sessionHostInfo: "session:host-info",
  sessionLocalProjectAvailability: "session:local-project-availability",
  sessionDaemonStatus: "session:daemon-status",
  sessionChooseProject: "session:choose-project",
  sessionReadLocalProjectDirectory: "session:read-local-project-directory",
  sessionBindHost: "session:bind-host",
  sessionBindHostAgent: "session:bind-host-agent",
  sessionUnbindHostAgent: "session:unbind-host-agent",
  sessionUnbindHost: "session:unbind-host",
  sessionSendPrompt: "computer:submit-prompt",
  computerAvailability: "computer:availability",
  computerSettingsGet: "computer:settings-get",
  computerSettingsUpdate: "computer:settings-update",
  computerReply: "computer:reply",
  computerActivityGet: "computer:activity-get",
  computerShareWindow: "computer:share-window",
  computerControl: "computer:control",
  computerListAppGrants: "computer:list-app-grants",
  computerRevokeAppGrant: "computer:revoke-app-grant",
  sessionCancelPendingComputerPrompt: "session:cancel-pending-computer-prompt",
  sessionReplyComputerPermission: "computer:reply-permission",

  workspaceListFiles: "workspace:list-files",
  workspaceOpenAttachment: "workspace:open-attachment",
  workspaceReadFile: "workspace:read-file",
  workspaceWriteFile: "workspace:write-file",
  workspaceRevealPath: "workspace:reveal-path",
  workspaceCopyPath: "workspace:copy-path",
  workspaceListOpeners: "workspace:list-openers",
  workspaceOpenWith: "workspace:open-with",

  gitChanges: "git:changes",
  gitFileDiff: "git:file-diff",
  gitIsRepository: "git:is-repository",

  clipboardReadText: "clipboard:read-text",
  clipboardWriteText: "clipboard:write-text",
  clipboardShowTextMenu: "clipboard:show-text-menu",

  terminalCreate: "terminal:create",
  terminalListShells: "terminal:list-shells",


  noteList: "note:list",
  noteOrganizationGet: "note:organization:get",
  noteOrganizationSave: "note:organization:save",
  noteCreate: "note:create",
  noteUpdate: "note:update",
  noteRemove: "note:remove",
  noteOpenDirectory: "note:directory:open",



  pluginLoadIcon: "plugin:load-icon",


  settingsSnapshot: "settings:snapshot",
  browserPermissionSettings: "settings:browser-permissions:snapshot",
  browserRevokeApproval: "settings:browser-permissions:revoke",
  settingsUpdateNotificationMode: "settings:update-notification-mode",
  settingsUpdateNotificationSounds: "settings:update-notification-sounds",
  settingsClearBrowserData: "settings:clear-browser-data",
  settingsUpdateBrowserDeveloperMode: "settings:update-browser-developer-mode",
  settingsGetLinkOpeningMode: "settings:get-link-opening-mode",
  settingsUpdateLinkOpeningMode: "settings:update-link-opening-mode",
  settingsGetInteractiveUiEnabled: "settings:get-interactive-ui-enabled",
  settingsUpdateInteractiveUiEnabled: "settings:update-interactive-ui-enabled",
  settingsUpdateDefaultOpener: "settings:update-default-opener",
  settingsUpdateDefaultTerminalShell: "settings:update-default-terminal-shell",
  daemonAutoStartSnapshot: "daemon-autostart:snapshot",
  daemonAutoStartEnable: "daemon-autostart:enable",
  daemonAutoStartDisable: "daemon-autostart:disable",
  daemonAutoStartDismissOnboarding: "daemon-autostart:dismiss-onboarding",
} as const

export const IpcEvents = {
  interactiveUiEnabledChanged: "settings:interactive-ui-enabled-changed",
  trayNotificationClicked: "tray:notification-clicked",
  updateStateChanged: "update:state-changed",
  windowMaximizedChanged: "window:maximized-changed",
  windowMaterialChanged: "window:material-changed",
  petClicked: "pet:clicked",
  sessionDaemonStatusChanged: "session:daemon-status-changed",
  sessionDataDirectoryChanged: "session:data-directory-changed",
  sessionConnectionClosed: "session:connection-closed",
  downloadsChanged: "downloads:changed",
  browserOpenRequest: "browser:open-request",
  computerInteraction: "computer:interaction",
  computerActivity: "computer:activity",
} as const

export type IpcChannel =
  | (typeof DesktopExtensionChannels)[keyof typeof DesktopExtensionChannels]
  | (typeof BusinessDataChannels)[keyof typeof BusinessDataChannels]
  | (typeof IpcChannels)[keyof typeof IpcChannels]
  | (typeof TerminalSettingsChannels)[keyof typeof TerminalSettingsChannels]
  | (typeof GitSettingsChannels)[keyof typeof GitSettingsChannels]
  | (typeof MaintenanceSettingsChannels)[keyof typeof MaintenanceSettingsChannels]
  | (typeof NotificationSettingsChannels)[keyof typeof NotificationSettingsChannels]
  | (typeof PersonalizationManagementChannels)[keyof typeof PersonalizationManagementChannels]
  | (typeof ConfigurationSettingsChannels)[keyof typeof ConfigurationSettingsChannels]

export interface DesktopAppInfo {
  name: string
  version: string
  isPackaged: boolean
}

export interface PlatformInfo {
  platform: string
  isMac: boolean
  isWindows: boolean
  isLinux: boolean
}

export interface TrayNotificationOptions {
  title: string
  body: string
  libraryID?: string
  source?: "scoped-session" | "scheduled"
  silent?: boolean
  showWhenFocused?: boolean
  sessionId?: string
  permissionId?: string
  attentionId?: string
  eventId?: string
  eventStatus?: "completed" | "failed" | "needs_input"
}

export type TrayNotificationResult = "shown" | "suppressed" | "skipped" | "failed" | "unconfirmed"

export interface PetPosition {
  x: number
  y: number
}

export interface PetState {
  visible: boolean
  alwaysOnTop: boolean
  ignoreMouseEvents: boolean
  position: PetPosition | null
}

export interface IpcInvokeMap
  extends
    DesktopExtensionIpcMap,
    BusinessDataIpcMap,
    TerminalSettingsIpcMap,
    GitSettingsIpcMap,
    MaintenanceSettingsIpcMap,
    NotificationSettingsIpcMap,
    PersonalizationManagementIpcMap,
    ConfigurationSettingsIpcMap {
  [IpcChannels.pluginAppsPrepareMessage]: { args: Parameters<DesktopPluginAppsAPI["prepareMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["prepareMessage"]>> }
  [IpcChannels.pluginAppsSubmitMessage]: { args: Parameters<DesktopPluginAppsAPI["submitMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["submitMessage"]>> }
  [IpcChannels.pluginAppsGetMessageSubmission]: { args: Parameters<DesktopPluginAppsAPI["getMessageSubmission"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["getMessageSubmission"]>> }
  [IpcChannels.pluginAppsCancelMessage]: { args: Parameters<DesktopPluginAppsAPI["cancelMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["cancelMessage"]>> }
  [IpcChannels.pluginAppsUpdateModelContext]: { args: Parameters<DesktopPluginAppsAPI["updateModelContext"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["updateModelContext"]>> }
  [IpcChannels.pluginAppsPreparePromptContexts]: { args: Parameters<DesktopPluginAppsAPI["preparePromptContexts"]>; result: string }
  [IpcChannels.pluginAppsOpen]: { args: Parameters<DesktopPluginAppsAPI["open"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["open"]>> }
  [IpcChannels.pluginAppsOpenToolResult]: { args: Parameters<NonNullable<DesktopPluginAppsAPI["openToolResult"]>>; result: Awaited<ReturnType<NonNullable<DesktopPluginAppsAPI["openToolResult"]>>> }
  [IpcChannels.pluginAppsMount]: { args: Parameters<DesktopPluginAppsAPI["mount"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["mount"]>> }
  [IpcChannels.pluginAppsRefresh]: { args: Parameters<DesktopPluginAppsAPI["refresh"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["refresh"]>> }
  [IpcChannels.pluginAppsPrepareTool]: { args: Parameters<DesktopPluginAppsAPI["prepareTool"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["prepareTool"]>> }
  [IpcChannels.pluginAppsInvokeTool]: { args: Parameters<DesktopPluginAppsAPI["invokeTool"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["invokeTool"]>> }
  [IpcChannels.pluginAppsGetAction]: { args: Parameters<DesktopPluginAppsAPI["getAction"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["getAction"]>> }
  [IpcChannels.pluginAppsCancelTool]: { args: Parameters<DesktopPluginAppsAPI["cancelTool"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["cancelTool"]>> }
  [IpcChannels.pluginAppsReadResource]: { args: Parameters<DesktopPluginAppsAPI["readResource"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["readResource"]>> }
  [IpcChannels.pluginAppsListResources]: { args: Parameters<DesktopPluginAppsAPI["listResources"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["listResources"]>> }
  [IpcChannels.pluginAppsListResourceTemplates]: { args: Parameters<DesktopPluginAppsAPI["listResourceTemplates"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["listResourceTemplates"]>> }
  [IpcChannels.pluginAppsClose]: { args: Parameters<DesktopPluginAppsAPI["close"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["close"]>> }
  [IpcChannels.pluginAppsRejectMenuOpen]: { args: Parameters<DesktopPluginAppsAPI["rejectMenuOpen"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["rejectMenuOpen"]>> }
  [IpcChannels.pluginAppsRelease]: { args: Parameters<DesktopPluginAppsAPI["release"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["release"]>> }
  [IpcChannels.appGetInfo]: { args: []; result: DesktopAppInfo }
  [IpcChannels.appGetPlatform]: { args: []; result: PlatformInfo }
  [IpcChannels.appQuit]: { args: []; result: void }

  [IpcChannels.updateGetState]: { args: []; result: DesktopUpdateState }
  [IpcChannels.updateDownload]: { args: []; result: void }
  [IpcChannels.updateInstall]: { args: []; result: void }

  [IpcChannels.windowShowMain]: { args: []; result: void }
  [IpcChannels.windowMinimize]: { args: []; result: void }
  [IpcChannels.windowClose]: { args: []; result: void }
  [IpcChannels.windowToggleMaximize]: { args: []; result: void }
  [IpcChannels.windowIsMaximized]: { args: []; result: boolean }
  [IpcChannels.windowGetZoomLevel]: { args: []; result: number }
  [IpcChannels.windowSetZoomLevel]: { args: [level: number]; result: number }
  [IpcChannels.windowOpenExternal]: { args: [url: string]; result: void }
  [IpcChannels.windowGetMaterial]: { args: []; result: DesktopWindowMaterialState }
  [IpcChannels.windowSetThemeSource]: { args: [source: DesktopWindowThemeSource]; result: void }
  [IpcChannels.windowSetMaterial]: {
    args: [preference: DesktopWindowMaterialPreference]
    result: DesktopWindowMaterialState
  }
  [IpcChannels.downloadList]: { args: []; result: import("./downloads").DownloadRecord[] }
  [IpcChannels.downloadAction]: { args: [action: import("./downloads").DownloadAction]; result: boolean }
  [IpcChannels.browserTabUpdate]: {
    args: [
      input:
        | { action: "bind"; tabId: string; webContentsId: number; sessionId?: string }
        | { action: "active"; tabId: string | null }
        | { action: "release"; sessionId: string }
        | { action: "unbind"; tabId: string },
    ]
    result: void
  }
  [IpcChannels.browserReadAnnotations]: {
    args: [input: { tabId: string }]
    result: BrowserAnnotationSnapshot
  }
  [IpcChannels.browserSetAnnotationMode]: {
    args: [input: SetAnnotationModeInput]
    result: BrowserAnnotationSnapshot
  }
  [IpcChannels.browserFocusAnnotation]: {
    args: [input: AnnotationIdInput]
    result: BrowserAnnotationSnapshot
  }
  [IpcChannels.browserRemoveAnnotation]: {
    args: [input: AnnotationIdInput]
    result: BrowserAnnotationSnapshot
  }
  [IpcChannels.browserAddAnnotation]: {
    args: [input: AddAnnotationInput]
    result: BrowserAnnotationSnapshot
  }

  [IpcChannels.trayNotify]: { args: [options: TrayNotificationOptions]; result: TrayNotificationResult }
  [IpcChannels.trayNotificationReady]: { args: []; result: void }

  [IpcChannels.petShow]: { args: []; result: void }
  [IpcChannels.petHide]: { args: []; result: void }
  [IpcChannels.petToggle]: { args: []; result: PetState }
  [IpcChannels.petGetState]: { args: []; result: PetState }
  [IpcChannels.petSetAlwaysOnTop]: { args: [value: boolean]; result: PetState }
  [IpcChannels.petSetIgnoreMouseEvents]: { args: [value: boolean]; result: PetState }

  [IpcChannels.settingsSnapshot]: { args: []; result: DesktopSettingsSnapshot }
  [IpcChannels.browserPermissionSettings]: { args: []; result: BrowserPermissionSettings }
  [IpcChannels.browserRevokeApproval]: { args: [input: { sessionId: string; origin: string }]; result: void }
  [IpcChannels.settingsUpdateNotificationMode]: {
    args: [input: UpdateDesktopNotificationModeInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateNotificationSounds]: {
    args: [input: UpdateDesktopNotificationSoundsInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsClearBrowserData]: { args: []; result: void }
  [IpcChannels.settingsUpdateBrowserDeveloperMode]: {
    args: [input: UpdateDesktopBrowserDeveloperModeInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateLinkOpeningMode]: {
    args: [input: UpdateDesktopLinkOpeningModeInput]
    result: DesktopLinkOpeningMode
  }
  [IpcChannels.settingsGetLinkOpeningMode]: {
    args: []
    result: DesktopLinkOpeningMode
  }
  [IpcChannels.settingsGetInteractiveUiEnabled]: { args: []; result: boolean }
  [IpcChannels.settingsUpdateInteractiveUiEnabled]: { args: [enabled: boolean]; result: boolean }
  [IpcChannels.settingsUpdateDefaultOpener]: {
    args: [input: UpdateDesktopDefaultOpenerInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateDefaultTerminalShell]: {
    args: [input: UpdateDesktopDefaultTerminalShellInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.daemonAutoStartSnapshot]: { args: []; result: DesktopDaemonAutoStartSnapshot }
  [IpcChannels.daemonAutoStartEnable]: { args: []; result: DesktopDaemonAutoStartSnapshot }
  [IpcChannels.daemonAutoStartDisable]: { args: []; result: DesktopDaemonAutoStartSnapshot }
  [IpcChannels.daemonAutoStartDismissOnboarding]: {
    args: []
    result: DesktopDaemonAutoStartSnapshot
  }



  [IpcChannels.sessionConnect]: { args: []; result: DesktopSessionConnectResult }
  [IpcChannels.sessionHostInfo]: { args: []; result: DesktopSessionHostInfo }
  [IpcChannels.sessionLocalProjectAvailability]: { args: [paths: string[]]; result: boolean[] }
  [IpcChannels.sessionDaemonStatus]: { args: []; result: DesktopDaemonStatus }
  [IpcChannels.sessionChooseProject]: { args: []; result: DesktopProjectDirectory | null }
  [IpcChannels.sessionReadLocalProjectDirectory]: { args: [path: string]; result: DesktopProjectDirectory }
  [IpcChannels.sessionBindHost]: { args: [sessionId: string]; result: void }
  [IpcChannels.sessionBindHostAgent]: { args: [input: BindDesktopAgentSessionInput]; result: void }
  [IpcChannels.sessionUnbindHostAgent]: { args: [bindingId: string]; result: void }
  [IpcChannels.sessionUnbindHost]: { args: []; result: void }
  [IpcChannels.sessionSendPrompt]: { args: [input: SendDesktopPromptInput]; result: void }
  [IpcChannels.computerAvailability]: { args: []; result: DesktopComputerAvailability }
  [IpcChannels.computerSettingsGet]: { args: []; result: DesktopComputerSettings }
  [IpcChannels.computerSettingsUpdate]: { args: [update: DesktopComputerSettingsUpdate]; result: DesktopComputerSettings }
  [IpcChannels.computerReply]: { args: [reply: DesktopComputerInteractionReply]; result: boolean }
  [IpcChannels.computerActivityGet]: { args: [sessionId: string]; result: DesktopComputerActivity | null }
  [IpcChannels.computerShareWindow]: { args: []; result: { bytes: Uint8Array } | null }
  [IpcChannels.computerControl]: { args: [input: DesktopComputerControl]; result: boolean }
  [IpcChannels.computerListAppGrants]: { args: []; result: DesktopComputerAppGrant[] }
  [IpcChannels.computerRevokeAppGrant]: { args: [id: string]; result: DesktopComputerAppGrant[] }
  [IpcChannels.sessionCancelPendingComputerPrompt]: { args: [sessionId: string]; result: void }
  [IpcChannels.sessionReplyComputerPermission]: {
    args: [input: ReplyDesktopComputerPermissionInput]
    result: void
  }

  [IpcChannels.workspaceOpenAttachment]: {
    args: [input: DesktopAttachmentAssetInput]
    result: void
  }

  [IpcChannels.workspaceListFiles]: {
    args: [input: WorkspaceListFilesInput]
    result: WorkspaceListFilesResult
  }
  [IpcChannels.workspaceReadFile]: {
    args: [input: WorkspaceReadFileInput]
    result: WorkspaceReadFileResult
  }
  [IpcChannels.workspaceWriteFile]: {
    args: [input: WorkspaceWriteFileInput]
    result: WorkspaceReadFileResult
  }
  [IpcChannels.workspaceRevealPath]: {
    args: [input: WorkspaceRevealPathInput]
    result: void
  }
  [IpcChannels.workspaceCopyPath]: {
    args: [input: WorkspaceCopyPathInput]
    result: string
  }
  [IpcChannels.workspaceListOpeners]: {
    args: []
    result: WorkspaceOpener[]
  }
  [IpcChannels.workspaceOpenWith]: {
    args: [input: WorkspaceOpenWithInput]
    result: void
  }

  [IpcChannels.gitChanges]: {
    args: [input: Omit<DesktopGitChangesInput, "sessionId">]
    result: DesktopGitChangesResult
  }
  [IpcChannels.gitFileDiff]: {
    args: [input: Omit<DesktopGitFileDiffInput, "sessionId">]
    result: DesktopGitFileDiffResult
  }
  [IpcChannels.gitIsRepository]: {
    args: [input: Omit<DesktopGitIsRepositoryInput, "sessionId">]
    result: DesktopGitIsRepositoryResult
  }

  [IpcChannels.clipboardReadText]: {
    args: []
    result: string
  }
  [IpcChannels.clipboardWriteText]: {
    args: [text: string]
    result: void
  }
  [IpcChannels.clipboardShowTextMenu]: {
    args: [input: DesktopTextMenuInput]
    result: DesktopTextMenuAction
  }

  [IpcChannels.terminalCreate]: {
    args: [input: DesktopTerminalCreateInput, libraryID: string, connectionId: string]
    result: DesktopTerminalRecord
  }
  [IpcChannels.terminalListShells]: {
    args: []
    result: DesktopDetectedTerminalShell[]
  }
  [IpcChannels.noteList]: { args: []; result: DesktopNote[] }
  [IpcChannels.noteOrganizationGet]: { args: []; result: DesktopNoteOrganizationSnapshot }
  [IpcChannels.noteOrganizationSave]: {
    args: [input: SaveDesktopNoteOrganizationInput]
    result: DesktopNoteOrganizationSnapshot
  }
  [IpcChannels.noteCreate]: {
    args: [input: CreateDesktopNoteInput]
    result: DesktopNote
  }
  [IpcChannels.noteUpdate]: {
    args: [id: string, input: UpdateDesktopNoteInput]
    result: DesktopNote
  }
  [IpcChannels.noteRemove]: { args: [id: string]; result: void }
  [IpcChannels.noteOpenDirectory]: { args: []; result: void }
  [IpcChannels.pluginLoadIcon]: {
    args: [input: { src: string }]
    result: string | null
  }
}
