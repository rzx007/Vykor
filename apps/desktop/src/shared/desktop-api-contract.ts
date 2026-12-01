import type { DesktopBusinessDataApi } from "./business-data-types"
import type { DesktopTextMenuAction, DesktopTextMenuInput } from "./clipboard-types"
import type { DesktopComputerActivity, DesktopComputerActivityUpdate, DesktopComputerAppGrant, DesktopComputerAvailability, DesktopComputerControl, DesktopComputerInteractionEvent, DesktopComputerInteractionReply, DesktopComputerSettings, DesktopComputerSettingsUpdate } from "./computer-types"
import type { DesktopWindowThemeSource } from "./window-theme-types"
import type { TerminalSettingsAPI } from "./terminal-settings-types"
import type { GitSettingsAPI } from "./git-settings-types"
import type { MaintenanceSettingsAPI } from "./maintenance-settings-types"
import type { RuntimeSettingsAPI } from "./runtime-settings-types"
import type { NotificationSettingsAPI } from "./notification-settings-types"
import type { PersonalizationManagementAPI } from "./personalization-management-types"
import type { ConfigurationSettingsAPI } from "./configuration-settings-types"
import type { ProviderDefaultsAPI } from "./provider-defaults-types"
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
} from "./ipc-channels"
import { IpcChannels, type IpcInvokeMap } from "./ipc-channels"
import type { DesktopExtensionsAPI } from "./desktop-extension-types"
import type { DesktopPluginAppsAPI } from "./plugin-app-types"
import type {
  CheckoutDesktopProjectBranchInput,
  CreateDesktopSessionInput,
  CreateDesktopProjectBranchInput,
  DesktopRuntimeBootstrap,
  DesktopSessionConnection,
  DesktopSessionHostInfo,
  DesktopAuxSessionUpdate,
  DesktopCommandCatalogEntry,
  DesktopComposerCatalog,
  CompactDesktopSessionInput,
  DesktopCompactSessionResult,
  DesktopDaemonStatus,
  DesktopProjectDetails,
  DesktopProjectDirectory,
  DesktopSessionRecord,
  DesktopSessionView,
  DesktopSessionUpdate,
  DesktopSessionUpdateAck,
  DesktopSessionUpdateAckResult,
  DesktopSessionResyncRequest,
  CloseDesktopAuxSessionInput,
  EditLatestDesktopPromptInput,
  ForkDesktopSessionInput,
  InterruptDesktopSessionInput,
  PromoteDesktopQueuedPromptInput,
  CancelDesktopQueuedPromptInput,
  PinDesktopSessionInput,
  PinDesktopProjectInput,
  OpenDesktopAuxSessionInput,
  RenameDesktopProjectInput,
  RenameDesktopSessionInput,
  ReplyDesktopPermissionInput,
  SetDefaultDesktopProjectShellInput,
  SendDesktopPromptInput,
  SetDefaultDesktopModelInput,
  SetDefaultDesktopPermissionModeInput,
  GetDesktopSessionGoalInput,
  CreateDesktopSessionGoalInput,
  UpdateDesktopSessionGoalInput,
  DesktopSessionGoalActionInput,
  SessionGoal,
  UpdateDesktopSessionModelInput,
  UpdateDesktopSessionPermissionModeInput,
  UpdateDesktopSessionEffortInput,
  UpdateDesktopSessionPluginSelectionInput,
  GetDesktopContextUsageInput,
} from "./session-types"
import type { DesktopContextUsageSnapshot } from "./context-usage-types"
import type { DesktopActivityUpdate } from "./activity-types"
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
  DesktopTerminalEvent,
  DesktopTerminalReadInput,
  DesktopTerminalReadResult,
  DesktopTerminalRecord,
  DesktopTerminalResizeInput,
  DesktopTerminalWriteInput,
} from "./terminal-types"
import type {
  CreateDesktopScheduledTaskInput,
  DesktopScheduledRun,
  DesktopScheduledStatus,
  DesktopScheduledTask,
  ListDesktopScheduledRunsInput,
  UpdateDesktopScheduledTaskInput,
} from "./schedule-types"
import type {
  CreateDesktopNoteInput,
  DesktopNote,
  UpdateDesktopNoteInput,
  DesktopNoteOrganizationSnapshot,
  SaveDesktopNoteOrganizationInput,
} from "./note-types"
import type {
  ActivateDesktopProviderInput,
  ConnectDesktopProviderInput,
  DesktopProviderSnapshot,
  DisconnectDesktopProviderInput,
  CreateDesktopCustomProviderInput,
  UpdateDesktopCatalogProviderHeadersInput,
  UpdateDesktopCustomProviderInput,
  RemoveDesktopCustomProviderInput,
} from "./provider-types"
import type {
  DesktopGitChangesInput,
  DesktopGitChangesResult,
  DesktopGitFileDiffInput,
  DesktopGitFileDiffResult,
  DesktopGitIsRepositoryInput,
  DesktopGitIsRepositoryResult,
} from "./git-types"
import type {
  DesktopPluginActionInput,
  DesktopPluginArchiveCancelInput,
  DesktopPluginArchiveConfirmResult,
  DesktopPluginArchiveConfirmInput,
  DesktopPluginArchiveImportInput,
  DesktopPluginArchiveImportResult,
  DesktopPluginGitConfirmResult,
  DesktopPluginGitImportInput,
  DesktopPluginGitImportResult,
  DesktopPluginContextInput,
  DesktopPluginSnapshot,
} from "./plugin-types"
import type {
  DesktopSkillRemoveInput,
  DesktopSkillSnapshot,
  DesktopSkillSnapshotInput,
  DesktopSkillMarketplaceCatalog,
  DesktopSkillMarketplaceInstallInput,
} from "./skill-types"
import type {
  DesktopSettingsSnapshot,
  DesktopDaemonAutoStartSnapshot,
  UpdateDesktopAgentEnvironmentInput,
  UpdateDesktopBrowserDeveloperModeInput,
  UpdateDesktopLinkOpeningModeInput,
  DesktopLinkOpeningMode,
  UpdateDesktopCustomInstructionsInput,
  UpdateDesktopDefaultOpenerInput,
  UpdateDesktopDefaultTerminalShellInput,
  UpdateDesktopNotificationModeInput,
  UpdateDesktopNotificationSoundsInput,
  UpdateDesktopMemorySettingsInput,
  UpdateDesktopReasoningVisibilityInput,
} from "./settings-types"
import type {
  CancelDesktopAttachmentUploadInput,
  DesktopAttachmentAssetInput,
  DesktopAttachmentCandidate,
  DesktopAttachmentPreview,
  DesktopAttachmentUploadEvent,
  DiscardDesktopAttachmentDraftInput,
  RetryDesktopAttachmentUploadInput,
  StartDesktopAttachmentUploadInput,
  UploadDesktopAttachmentMemoryInput,
} from "./attachment-types"
import type {
  AttachmentStorageGcResult,
  AttachmentStorageRepairResult,
  AttachmentStorageReport,
} from "@shared/attachment-types"
import type { DesktopUpdateState } from "./update-types"
import type {
  DesktopMcpAddInput,
  DesktopMcpExportResult,
  DesktopMcpGetConfigInput,
  DesktopMcpLoginInput,
  DesktopMcpLoginOperationInput,
  DesktopMcpLoginState,
  DesktopMcpLogoutInput,
  DesktopMcpOperationResult,
  DesktopMcpRemoveInput,
  DesktopMcpSetEnabledInput,
  DesktopMcpSnapshot,
  DesktopMcpUpdateInput,
} from "./mcp-types"
import type { ChannelRuntimeStatus, FeishuChannelSnapshot } from "@vykor/protocol"
import type {
  DesktopConnectionsSnapshot,
  DesktopFeishuAllowInput,
  DesktopFeishuConnectInput,
  DesktopFeishuPatchInput,
  DesktopFeishuRegistrationSnapshot,
  DesktopFeishuRegistrationStartInput,
  DesktopRuntimeDelta,
} from "./channel-types"
import type {
  DesktopWindowMaterialPreference,
  DesktopWindowMaterialState,
} from "./window-material-types"

export type DesktopAPI = {
  dataRootMaintenance?: boolean
  businessData: DesktopBusinessDataApi
  workflows: import("./workflow-types").DesktopWorkflowAPI
  terminalSettings: TerminalSettingsAPI
  gitSettings: GitSettingsAPI
  maintenance: MaintenanceSettingsAPI
  runtimeSettings: RuntimeSettingsAPI
  notificationSettings: NotificationSettingsAPI
  personalizationManagement: PersonalizationManagementAPI
  configurationSettings: ConfigurationSettingsAPI
  providerDefaults: ProviderDefaultsAPI
  desktopExtensions: DesktopExtensionsAPI
  pluginApps: DesktopPluginAppsAPI
  activity: {
    open: () => Promise<DesktopActivityUpdate>
    onUpdated: (listener: (update: DesktopActivityUpdate) => void) => () => void
  }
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
  browser: {
    updateTab: (
      input: IpcInvokeMap[typeof IpcChannels.browserTabUpdate]["args"][0]
    ) => Promise<void>
    readAnnotations: (input: { tabId: string }) => Promise<BrowserAnnotationSnapshot>
    setAnnotationMode: (input: SetAnnotationModeInput) => Promise<BrowserAnnotationSnapshot>
    addAnnotation: (input: AddAnnotationInput) => Promise<BrowserAnnotationSnapshot>
    focusAnnotation: (input: AnnotationIdInput) => Promise<BrowserAnnotationSnapshot>
    removeAnnotation: (input: AnnotationIdInput) => Promise<BrowserAnnotationSnapshot>
    onOpenRequest: (listener: () => void) => () => void
  }
  tray: {
    flash: () => Promise<void>
    stopFlash: () => Promise<void>
    notify: (options: TrayNotificationOptions) => Promise<void>
    onNotificationClick: (listener: (sessionId: string) => void) => () => void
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
  }
  git: {
    changes: (input: DesktopGitChangesInput) => Promise<DesktopGitChangesResult>
    fileDiff: (input: DesktopGitFileDiffInput) => Promise<DesktopGitFileDiffResult>
    isRepository: (input: DesktopGitIsRepositoryInput) => Promise<DesktopGitIsRepositoryResult>
  }
  clipboard: {
    readText: () => Promise<string>
    writeText: (text: string) => Promise<void>
    showTextMenu: (input: DesktopTextMenuInput) => Promise<DesktopTextMenuAction>
  }
  attachments: {
    pickFiles: () => Promise<DesktopAttachmentCandidate[]>
    pickImages: () => Promise<DesktopAttachmentCandidate[]>
    stageDroppedFiles: (files: readonly File[]) => Promise<DesktopAttachmentCandidate[]>
    uploadClipboardImage: (input: UploadDesktopAttachmentMemoryInput) => Promise<{ taskId: string }>
    startUpload: (input: StartDesktopAttachmentUploadInput) => Promise<{ taskId: string }>
    cancelUpload: (input: CancelDesktopAttachmentUploadInput) => Promise<void>
    retryUpload: (input: RetryDesktopAttachmentUploadInput) => Promise<{ taskId: string }>
    discardDraft: (input: DiscardDesktopAttachmentDraftInput) => Promise<void>
    deleteUnreferenced: (
      input: DesktopAttachmentAssetInput
    ) => Promise<{ deleted: boolean; inUse: boolean }>
    readPreview: (input: DesktopAttachmentAssetInput) => Promise<DesktopAttachmentPreview>
    readDocumentPreview: (input: DesktopAttachmentAssetInput) => Promise<import("./document-preview").AttachmentDocumentPreview>
    open: (input: DesktopAttachmentAssetInput) => Promise<void>
    saveAs: (input: DesktopAttachmentAssetInput) => Promise<{ saved: boolean }>
    scanStorage: () => Promise<AttachmentStorageReport>
    repairStorage: () => Promise<AttachmentStorageRepairResult>
    gcStorage: () => Promise<AttachmentStorageGcResult>
    onUploadEvent: (listener: (event: DesktopAttachmentUploadEvent) => void) => () => void
  }
  terminal: {
    create: (input: DesktopTerminalCreateInput) => Promise<DesktopTerminalRecord>
    write: (input: DesktopTerminalWriteInput) => Promise<void>
    resize: (input: DesktopTerminalResizeInput) => Promise<void>
    read: (input: DesktopTerminalReadInput) => Promise<DesktopTerminalReadResult>
    kill: (terminalId: string) => Promise<void>
    list: () => Promise<DesktopTerminalRecord[]>
    listShells: () => Promise<DesktopDetectedTerminalShell[]>
    onEvent: (listener: (event: DesktopTerminalEvent) => void) => () => void
  }
  schedules: {
    status: () => Promise<DesktopScheduledStatus>
    list: () => Promise<DesktopScheduledTask[]>
    create: (input: CreateDesktopScheduledTaskInput) => Promise<DesktopScheduledTask>
    update: (id: string, input: UpdateDesktopScheduledTaskInput) => Promise<DesktopScheduledTask>
    remove: (id: string) => Promise<void>
    runNow: (id: string) => Promise<DesktopScheduledRun>
    listRuns: (input: ListDesktopScheduledRunsInput) => Promise<DesktopScheduledRun[]>
    setRunUnread: (id: string, unread: boolean) => Promise<DesktopScheduledRun>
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
  providers: {
    snapshot: (input?: { refresh?: boolean }) => Promise<DesktopProviderSnapshot>
    connect: (input: ConnectDesktopProviderInput) => Promise<DesktopProviderSnapshot>
    activate: (input: ActivateDesktopProviderInput) => Promise<DesktopProviderSnapshot>
    disconnect: (input: DisconnectDesktopProviderInput) => Promise<DesktopProviderSnapshot>
    updateCatalogHeaders: (
      input: UpdateDesktopCatalogProviderHeadersInput
    ) => Promise<DesktopProviderSnapshot>
    createCustom: (input: CreateDesktopCustomProviderInput) => Promise<DesktopProviderSnapshot>
    updateCustom: (input: UpdateDesktopCustomProviderInput) => Promise<DesktopProviderSnapshot>
    removeCustom: (input: RemoveDesktopCustomProviderInput) => Promise<DesktopProviderSnapshot>
  }
  mcp: {
    snapshot: () => Promise<DesktopMcpSnapshot>
    getConfig: (input: DesktopMcpGetConfigInput) => Promise<Record<string, unknown>>
    exportConfig: () => Promise<DesktopMcpExportResult>
    add: (input: DesktopMcpAddInput) => Promise<DesktopMcpOperationResult>
    update: (input: DesktopMcpUpdateInput) => Promise<DesktopMcpOperationResult>
    remove: (input: DesktopMcpRemoveInput) => Promise<DesktopMcpOperationResult>
    setEnabled: (input: DesktopMcpSetEnabledInput) => Promise<DesktopMcpOperationResult>
    login: (input: DesktopMcpLoginInput) => Promise<DesktopMcpLoginState>
    loginStatus: (input: DesktopMcpLoginOperationInput) => Promise<DesktopMcpLoginState>
    cancelLogin: (input: DesktopMcpLoginOperationInput) => Promise<DesktopMcpLoginState>
    logout: (input: DesktopMcpLogoutInput) => Promise<DesktopMcpSnapshot>
  }
  connections: {
    snapshot: () => Promise<DesktopConnectionsSnapshot>
    runtimeStatus: () => Promise<DesktopRuntimeDelta>
    connect: (
      input: DesktopFeishuConnectInput
    ) => Promise<{ feishu: FeishuChannelSnapshot; runtime: ChannelRuntimeStatus }>
    patch: (
      input: DesktopFeishuPatchInput
    ) => Promise<{ feishu: FeishuChannelSnapshot; runtime: ChannelRuntimeStatus }>
    remove: () => Promise<{
      feishu: FeishuChannelSnapshot
      runtime: ChannelRuntimeStatus
    }>
    allowAdd: (input: DesktopFeishuAllowInput) => Promise<FeishuChannelSnapshot>
    allowRemove: (key: string) => Promise<FeishuChannelSnapshot>
    startRegistration: (
      input: DesktopFeishuRegistrationStartInput
    ) => Promise<DesktopFeishuRegistrationSnapshot>
    registrationStatus: () => Promise<DesktopFeishuRegistrationSnapshot>
    cancelRegistration: () => Promise<DesktopFeishuRegistrationSnapshot>
    startRuntime: () => Promise<ChannelRuntimeStatus>
    stopRuntime: () => Promise<ChannelRuntimeStatus>
  }
  settings: {
    snapshot: () => Promise<DesktopSettingsSnapshot>
    updateCustomInstructions: (
      input: UpdateDesktopCustomInstructionsInput
    ) => Promise<DesktopSettingsSnapshot>
    updateMemorySettings: (
      input: UpdateDesktopMemorySettingsInput
    ) => Promise<DesktopSettingsSnapshot>
    updateNotificationMode: (
      input: UpdateDesktopNotificationModeInput
    ) => Promise<DesktopSettingsSnapshot>
    updateNotificationSounds: (
      input: UpdateDesktopNotificationSoundsInput
    ) => Promise<DesktopSettingsSnapshot>
    updateAgentEnvironment: (
      input: UpdateDesktopAgentEnvironmentInput
    ) => Promise<DesktopSettingsSnapshot>
    updateReasoningVisibility: (
      input: UpdateDesktopReasoningVisibilityInput
    ) => Promise<DesktopSettingsSnapshot>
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
    snapshot: () => Promise<IpcInvokeMap[typeof IpcChannels.permissionSettingsSnapshot]["result"]>
    update: (
      input: IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdate]["args"][0]
    ) => Promise<IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdate]["result"]>
    updateIsolation: (
      input: IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdateIsolation]["args"][0]
    ) => Promise<IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdateIsolation]["result"]>
    check: (
      input: IpcInvokeMap[typeof IpcChannels.permissionSettingsCheck]["args"][0]
    ) => Promise<IpcInvokeMap[typeof IpcChannels.permissionSettingsCheck]["result"]>
    revoke: (
      input: IpcInvokeMap[typeof IpcChannels.permissionSettingsRevoke]["args"][0]
    ) => Promise<IpcInvokeMap[typeof IpcChannels.permissionSettingsRevoke]["result"]>
  }
  daemonAutoStart: {
    snapshot: () => Promise<DesktopDaemonAutoStartSnapshot>
    enable: () => Promise<DesktopDaemonAutoStartSnapshot>
    disable: () => Promise<DesktopDaemonAutoStartSnapshot>
    dismissOnboarding: () => Promise<DesktopDaemonAutoStartSnapshot>
  }
  plugins: {
    loadIcon: (input: { src: string }) => Promise<string | null>
    snapshot: (input: DesktopPluginContextInput) => Promise<DesktopPluginSnapshot>
    enable: (input: DesktopPluginActionInput) => Promise<DesktopPluginSnapshot>
    disable: (input: DesktopPluginActionInput) => Promise<DesktopPluginSnapshot>
    uninstall: (input: DesktopPluginActionInput) => Promise<DesktopPluginSnapshot>
    reload: (input: DesktopPluginContextInput) => Promise<DesktopPluginSnapshot>
    importArchive: (
      input: DesktopPluginArchiveImportInput
    ) => Promise<DesktopPluginArchiveImportResult>
    confirmArchive: (
      input: DesktopPluginArchiveConfirmInput
    ) => Promise<DesktopPluginArchiveConfirmResult>
    cancelArchive: (input: DesktopPluginArchiveCancelInput) => Promise<void>
    importGit: (input: DesktopPluginGitImportInput) => Promise<DesktopPluginGitImportResult>
    confirmGit: (input: DesktopPluginArchiveConfirmInput) => Promise<DesktopPluginGitConfirmResult>
    marketplaceCatalog: (input: IpcInvokeMap[typeof IpcChannels.marketplaceCatalog]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceCatalog]["result"]>
    marketplaceSources: (input: IpcInvokeMap[typeof IpcChannels.marketplaceSources]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceSources]["result"]>
    marketplaceAddSource: (input: IpcInvokeMap[typeof IpcChannels.marketplaceAddSource]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceAddSource]["result"]>
    marketplaceSetSourceEnabled: (input: IpcInvokeMap[typeof IpcChannels.marketplaceSetSourceEnabled]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceSetSourceEnabled]["result"]>
    marketplaceRemoveSource: (input: IpcInvokeMap[typeof IpcChannels.marketplaceRemoveSource]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceRemoveSource]["result"]>
    marketplacePreview: (input: IpcInvokeMap[typeof IpcChannels.marketplacePreview]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplacePreview]["result"]>
    marketplaceConfirm: (input: IpcInvokeMap[typeof IpcChannels.marketplaceConfirm]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceConfirm]["result"]>
    marketplaceCancel: (input: IpcInvokeMap[typeof IpcChannels.marketplaceCancel]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceCancel]["result"]>
    marketplaceOperation: (input: IpcInvokeMap[typeof IpcChannels.marketplaceOperation]["args"][0]) => Promise<IpcInvokeMap[typeof IpcChannels.marketplaceOperation]["result"]>
    cancelGit: (input: DesktopPluginArchiveCancelInput) => Promise<void>
  }
  skills: {
    snapshot: (input: DesktopSkillSnapshotInput) => Promise<DesktopSkillSnapshot>
    remove: (input: DesktopSkillRemoveInput) => Promise<DesktopSkillSnapshot>
    marketplace: () => Promise<DesktopSkillMarketplaceCatalog>
    installMarketplace: (input: DesktopSkillMarketplaceInstallInput) => Promise<DesktopSkillSnapshot>
  }
  computer: {
    isAvailable: () => Promise<boolean>
    getAvailability: () => Promise<DesktopComputerAvailability>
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
    readAgentActivity: (input: import("./session-types").ReadDesktopAgentActivityInput) => Promise<import("./session-types").DesktopAgentActivity | null>
    bootstrap: () => Promise<DesktopRuntimeBootstrap>
    readAccess: (renew?: boolean) => Promise<DesktopSessionConnection>
    hostInfo: () => Promise<DesktopSessionHostInfo>
    localProjectAvailability: (paths: string[]) => Promise<boolean[]>
    legacyRendererStorage: () => Promise<Record<string, string>>
    daemonStatus: () => Promise<DesktopDaemonStatus>
    chooseProject: () => Promise<DesktopProjectDirectory | null>
    readLocalProjectDirectory: (path: string) => Promise<DesktopProjectDirectory>
    inspectProject: (path: string) => Promise<DesktopProjectDetails>
    listCommands: (cwd: string) => Promise<DesktopCommandCatalogEntry[]>
    getComposerCatalog: (cwd: string, sessionId?: string) => Promise<DesktopComposerCatalog>
    compact: (input: CompactDesktopSessionInput) => Promise<DesktopCompactSessionResult>
    getGoal: (input: GetDesktopSessionGoalInput) => Promise<SessionGoal | null>
    getMessagePart: (
      input: import("./session-types").GetDesktopMessagePartInput
    ) => Promise<import("./session-types").DesktopSessionPart>
    readToolImagePreview: (
      input: import("./session-types").GetDesktopMessagePartInput
    ) => Promise<import("./attachment-types").DesktopAttachmentPreview>
    createGoal: (input: CreateDesktopSessionGoalInput) => Promise<SessionGoal>
    updateGoal: (input: UpdateDesktopSessionGoalInput) => Promise<SessionGoal>
    goalAction: (input: DesktopSessionGoalActionInput) => Promise<SessionGoal>
    renameProject: (input: RenameDesktopProjectInput) => Promise<DesktopProjectDetails["project"]>
    setProjectPinned: (input: PinDesktopProjectInput) => Promise<DesktopProjectDetails["project"]>
    setProjectDefaultShell: (
      input: SetDefaultDesktopProjectShellInput
    ) => Promise<DesktopProjectDetails["project"]>
    removeProject: (path: string) => Promise<void>
    rebindProject: (projectId: string) => Promise<DesktopProjectDetails["project"] | null>
    checkoutBranch: (input: CheckoutDesktopProjectBranchInput) => Promise<DesktopProjectDetails>
    createBranch: (input: CreateDesktopProjectBranchInput) => Promise<DesktopProjectDetails>
    create: (input: CreateDesktopSessionInput) => Promise<DesktopSessionRecord>
    bindHostSession: (sessionId: string) => Promise<void>
    openTemporary: (sessionId: string) => Promise<DesktopSessionView>
    openAux: (input: OpenDesktopAuxSessionInput) => Promise<DesktopSessionView>
    closeAux: (input: CloseDesktopAuxSessionInput) => Promise<void>
    acknowledgeUpdate: (ack: DesktopSessionUpdateAck) => Promise<DesktopSessionUpdateAckResult>
    requestUpdateResync: (
      request: DesktopSessionResyncRequest
    ) => Promise<DesktopSessionUpdateAckResult>
    fork: (input: ForkDesktopSessionInput) => Promise<DesktopSessionRecord>
    unbindHostSession: () => Promise<void>
    sendPrompt: (input: SendDesktopPromptInput) => Promise<void>
    checkPromptAccepted: (input: { sessionId: string; inputId: string }) => Promise<boolean>
    editLatestPrompt: (input: EditLatestDesktopPromptInput) => Promise<void>
    promoteQueuedPrompt: (input: PromoteDesktopQueuedPromptInput) => Promise<void>
    cancelQueuedPrompt: (input: CancelDesktopQueuedPromptInput) => Promise<void>
    interrupt: (input: InterruptDesktopSessionInput) => Promise<void>
    replyPermission: (input: ReplyDesktopPermissionInput) => Promise<void>
    setDefaultModel: (input: SetDefaultDesktopModelInput) => Promise<DesktopRuntimeBootstrap>
    setDefaultPermissionMode: (
      input: SetDefaultDesktopPermissionModeInput
    ) => Promise<DesktopRuntimeBootstrap>
    updateModel: (input: UpdateDesktopSessionModelInput) => Promise<DesktopSessionRecord>
    updatePermissionMode: (
      input: UpdateDesktopSessionPermissionModeInput
    ) => Promise<DesktopSessionRecord>
    updateEffort: (input: UpdateDesktopSessionEffortInput) => Promise<DesktopSessionRecord>
    updatePluginSelection: (
      input: UpdateDesktopSessionPluginSelectionInput
    ) => Promise<DesktopSessionRecord>
    getContextUsage: (input: GetDesktopContextUsageInput) => Promise<DesktopContextUsageSnapshot>
    rename: (input: RenameDesktopSessionInput) => Promise<DesktopSessionRecord>
    setPinned: (input: PinDesktopSessionInput) => Promise<DesktopSessionRecord>
    archive: (sessionId: string) => Promise<DesktopSessionRecord>
    delete: (sessionId: string) => Promise<string[]>
    onDaemonStatusChanged: (listener: (value: DesktopDaemonStatus) => void) => () => void
    onDataDirectoryChanged: (listener: () => void) => () => void
    onDaemonRestarted: (listener: () => void) => () => void
    onUpdated: (listener: (value: DesktopSessionUpdate) => void) => () => void
    onAuxUpdated: (listener: (value: DesktopAuxSessionUpdate) => void) => () => void
    onImageAccessRevoked: (listener: (sessionId: string) => void) => () => void
  }
}
