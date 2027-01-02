import type { DesktopBusinessDataApi } from "./business-data-types"
import type { DesktopTextMenuAction, DesktopTextMenuInput } from "./clipboard-types"
import type { DesktopComputerActivity, DesktopComputerActivityUpdate, DesktopComputerAppGrant, DesktopComputerControl, DesktopComputerInteractionEvent, DesktopComputerInteractionReply, DesktopComputerSettings, DesktopComputerSettingsUpdate } from "./computer-types"
import type { DesktopWindowThemeSource } from "./window-theme-types"
import type { TerminalSettingsAPI } from "./terminal-settings-types"
import type { GitSettingsAPI } from "./git-settings-types"
import type { MaintenanceSettingsAPI } from "./maintenance-settings-types"
import type { NotificationSettingsAPI } from "./notification-settings-types"
import type { PersonalizationManagementAPI } from "./personalization-management-types"
import type { ConfigurationSettingsAPI } from "./configuration-settings-types"
import type {
  AddAnnotationInput,
  AnnotationIdInput,
  BrowserAnnotationSnapshot,
  SetAnnotationModeInput,
} from "./browser-annotation"
import type {
  DesktopAppInfo,
  PetState,
  PlatformInfo,
  TrayNotificationOptions,
  TrayNotificationResult,
} from "./ipc-channels"
import { IpcChannels, type IpcInvokeMap } from "./ipc-channels"
import type { DesktopExtensionsAPI } from "./desktop-extension-types"
import type { DesktopPluginAppsAPI } from "./plugin-app-types"
import type {
  DesktopSessionConnectResult,
  DesktopSessionHostInfo,
  DesktopDaemonStatus,
  DesktopProjectDirectory,
  BindDesktopAgentSessionInput,
  ReplyDesktopComputerPermissionInput,
  SendDesktopPromptInput,
} from "./session-types"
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
import type { DesktopAttachmentAssetInput } from "./attachment-types"
import type { DesktopUpdateState } from "./update-types"
import type {
  DesktopWindowMaterialPreference,
  DesktopWindowMaterialState,
} from "./window-material-types"

export type DesktopAPI = {
  dataRootMaintenance?: boolean
  businessData: DesktopBusinessDataApi
  terminalSettings: TerminalSettingsAPI
  gitSettings: GitSettingsAPI
  maintenance: MaintenanceSettingsAPI
  notificationSettings: NotificationSettingsAPI
  personalizationManagement: PersonalizationManagementAPI
  configurationSettings: ConfigurationSettingsAPI
  readonly startupAppearanceSourceKey?: string
  desktopExtensions: DesktopExtensionsAPI
  pluginApps: DesktopPluginAppsAPI
  app: {
    getInfo: () => Promise<DesktopAppInfo>
    getPlatform: () => Promise<PlatformInfo>
    quit: () => Promise<void>
  }
  updates: {
    getState: () => Promise<DesktopUpdateState>
    download: () => Promise<void>
    install: () => Promise<void>
    onStateChanged: (listener: (state: DesktopUpdateState) => void) => () => void
  }
  window: {
    /** 主窗口建窗时由主进程通过 additionalArguments 注入的同步快照；宠物窗口等无参数入口为 null。 */
    material: DesktopWindowMaterialState | null
    showMain: () => Promise<void>
    minimize: () => Promise<void>
    close: () => Promise<void>
    toggleMaximize: () => Promise<void>
    isMaximized: () => Promise<boolean>
    getZoomLevel: () => Promise<number>
    setZoomLevel: (level: number) => Promise<number>
    openExternal: (url: string) => Promise<void>
    /** 读取主进程当前的权威材质状态；renderer 重载后用它和主进程对账（argv 快照会过期）。 */
    getMaterial: () => Promise<DesktopWindowMaterialState>
    /** Windows 原生材质和菜单使用应用的主题偏好，system 表示解除覆盖。 */
    setThemeSource: (source: DesktopWindowThemeSource) => Promise<void>
    /** 切换窗口材质；返回主进程算出的权威状态（偏好 / 生效 / 降级原因 / 外壳模式）。 */
    setMaterial: (
      preference: DesktopWindowMaterialPreference
    ) => Promise<DesktopWindowMaterialState>
    onMaximizedChanged: (listener: (value: boolean) => void) => () => void
    onMaterialChanged: (listener: (state: DesktopWindowMaterialState) => void) => () => void
  }
  downloads: import("./downloads").Downloads
  browser: {
    updateTab: (
      input: IpcInvokeMap[typeof IpcChannels.browserTabUpdate]["args"][0]
    ) => Promise<void>
    readAnnotations: (input: { tabId: string }) => Promise<BrowserAnnotationSnapshot>
    setAnnotationMode: (input: SetAnnotationModeInput) => Promise<BrowserAnnotationSnapshot>
    addAnnotation: (input: AddAnnotationInput) => Promise<BrowserAnnotationSnapshot>
    focusAnnotation: (input: AnnotationIdInput) => Promise<BrowserAnnotationSnapshot>
    removeAnnotation: (input: AnnotationIdInput) => Promise<BrowserAnnotationSnapshot>
    onOpenRequest: (listener: (sessionId: string) => void) => () => void
  }
  tray: {
    notify: (options: TrayNotificationOptions) => Promise<TrayNotificationResult>
    onNotificationClick: (listener: (sessionId: string, libraryID: string) => void) => () => void
  }
  pet: {
    show: () => Promise<void>
    hide: () => Promise<void>
    toggle: () => Promise<PetState>
    getState: () => Promise<PetState>
    setAlwaysOnTop: (value: boolean) => Promise<PetState>
    setIgnoreMouseEvents: (value: boolean) => Promise<PetState>
    onClicked: (listener: () => void) => () => void
  }
  workspace: {
    listFiles: (input: WorkspaceListFilesInput) => Promise<WorkspaceListFilesResult>
    readFile: (input: WorkspaceReadFileInput) => Promise<WorkspaceReadFileResult>
    writeFile: (input: WorkspaceWriteFileInput) => Promise<WorkspaceReadFileResult>
    revealPath: (input: WorkspaceRevealPathInput) => Promise<void>
    copyPath: (input: WorkspaceCopyPathInput) => Promise<string>
    listOpeners: () => Promise<WorkspaceOpener[]>
    openWith: (input: WorkspaceOpenWithInput) => Promise<void>
    openAttachment: (input: DesktopAttachmentAssetInput) => Promise<void>
  }
  git: {
    changes: (input: Omit<DesktopGitChangesInput, "sessionId">) => Promise<DesktopGitChangesResult>
    fileDiff: (input: Omit<DesktopGitFileDiffInput, "sessionId">) => Promise<DesktopGitFileDiffResult>
    isRepository: (input: Omit<DesktopGitIsRepositoryInput, "sessionId">) => Promise<DesktopGitIsRepositoryResult>
  }
  clipboard: {
    readText: () => Promise<string>
    writeText: (text: string) => Promise<void>
    showTextMenu: (input: DesktopTextMenuInput) => Promise<DesktopTextMenuAction>
  }
  terminal: {
    create: (input: DesktopTerminalCreateInput, libraryID: string, connectionId: string) => Promise<DesktopTerminalRecord>
    listShells: () => Promise<DesktopDetectedTerminalShell[]>
  }
  notes: {
    organization: () => Promise<DesktopNoteOrganizationSnapshot>
    saveOrganization: (
      input: SaveDesktopNoteOrganizationInput
    ) => Promise<DesktopNoteOrganizationSnapshot>
    list: () => Promise<DesktopNote[]>
    create: (input: CreateDesktopNoteInput) => Promise<DesktopNote>
    update: (id: string, input: UpdateDesktopNoteInput) => Promise<DesktopNote>
    remove: (id: string) => Promise<void>
    openDirectory: () => Promise<void>
  }
  settings: {
    snapshot: () => Promise<DesktopSettingsSnapshot>
    updateNotificationMode: (
      input: UpdateDesktopNotificationModeInput
    ) => Promise<DesktopSettingsSnapshot>
    updateNotificationSounds: (
      input: UpdateDesktopNotificationSoundsInput
    ) => Promise<DesktopSettingsSnapshot>
    clearBrowserData: () => Promise<void>
    updateBrowserDeveloperMode: (
      input: UpdateDesktopBrowserDeveloperModeInput
    ) => Promise<DesktopSettingsSnapshot>
    getLinkOpeningMode: () => Promise<DesktopLinkOpeningMode>
    getInteractiveUiEnabled: () => Promise<boolean>
    updateInteractiveUiEnabled: (enabled: boolean) => Promise<boolean>
    onInteractiveUiEnabledChanged: (listener: (enabled: boolean) => void) => () => void
    updateLinkOpeningMode: (
      input: UpdateDesktopLinkOpeningModeInput
    ) => Promise<DesktopLinkOpeningMode>
    updateDefaultOpener: (
      input: UpdateDesktopDefaultOpenerInput
    ) => Promise<DesktopSettingsSnapshot>
    updateDefaultTerminalShell: (
      input: UpdateDesktopDefaultTerminalShellInput
    ) => Promise<DesktopSettingsSnapshot>
  }
  permissionSettings: {
    browserSnapshot: () => Promise<IpcInvokeMap[typeof IpcChannels.browserPermissionSettings]["result"]>
    revokeBrowser: (input: IpcInvokeMap[typeof IpcChannels.browserRevokeApproval]["args"][0]) => Promise<void>
  }
  daemonAutoStart: {
    snapshot: () => Promise<DesktopDaemonAutoStartSnapshot>
    enable: () => Promise<DesktopDaemonAutoStartSnapshot>
    disable: () => Promise<DesktopDaemonAutoStartSnapshot>
    dismissOnboarding: () => Promise<DesktopDaemonAutoStartSnapshot>
  }
  plugins: {
    loadIcon: (input: { src: string }) => Promise<string | null>
  }
  computer: {
    isAvailable: () => Promise<boolean>
    getSettings: () => Promise<DesktopComputerSettings>
    updateSettings: (update: DesktopComputerSettingsUpdate) => Promise<DesktopComputerSettings>
    onInteraction: (handler: (event: DesktopComputerInteractionEvent) => void) => () => void
    reply: (input: DesktopComputerInteractionReply) => Promise<boolean>
    getActivity: (sessionId: string) => Promise<DesktopComputerActivity | null>
    shareWindow: () => Promise<{ bytes: Uint8Array } | null>
    onActivity: (handler: (event: DesktopComputerActivityUpdate) => void) => () => void
    control: (input: DesktopComputerControl) => Promise<boolean>
    listAppGrants: () => Promise<DesktopComputerAppGrant[]>
    revokeAppGrant: (id: string) => Promise<DesktopComputerAppGrant[]>
  }
  sessions: {
    connect: () => Promise<DesktopSessionConnectResult>
    hostInfo: () => Promise<DesktopSessionHostInfo>
    localProjectAvailability: (paths: string[]) => Promise<boolean[]>
    daemonStatus: () => Promise<DesktopDaemonStatus>
    chooseProject: () => Promise<DesktopProjectDirectory | null>
    readLocalProjectDirectory: (path: string) => Promise<DesktopProjectDirectory>
    bindHostSession: (sessionId: string) => Promise<void>
    bindHostAgent: (input: BindDesktopAgentSessionInput) => Promise<void>
    unbindHostAgent: (bindingId: string) => Promise<void>
    unbindHostSession: () => Promise<void>
    sendPrompt: (input: SendDesktopPromptInput) => Promise<void>
    cancelPendingComputerPrompt: (sessionId: string) => Promise<void>
    replyComputerPermission: (input: ReplyDesktopComputerPermissionInput) => Promise<void>
    onDaemonStatusChanged: (listener: (value: DesktopDaemonStatus) => void) => () => void
    onDataDirectoryChanged: (listener: () => void) => () => void
    onConnectionClosed: (listener: (connectionId: string) => void) => () => void
  }
}
