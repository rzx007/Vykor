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
import { RuntimeSettingsChannels, type RuntimeSettingsIpcMap } from "./runtime-settings-types"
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
import { ProviderDefaultsChannels, type ProviderDefaultsIpcMap } from "./provider-defaults-types"
import type {
  CheckDesktopPermissionInput,
  DesktopIsolationSettings,
  DesktopPermissionSettingsSnapshot,
  RevokeDesktopApprovalInput,
  UpdateDesktopPermissionSettingsInput,
} from "./permission-settings-types"
import type {
  AddAnnotationInput,
  AnnotationIdInput,
  BrowserAnnotationSnapshot,
  SetAnnotationModeInput,
} from "./browser-annotation"
import type {
  CreateDesktopSessionInput,
  CheckoutDesktopProjectBranchInput,
  CreateDesktopProjectBranchInput,
  DesktopRuntimeBootstrap,
  DesktopSessionConnection,
  DesktopSessionHostInfo,
  DesktopDaemonStatus,
  DesktopProjectDetails,
  DesktopProjectDirectory,
  DesktopCommandCatalogEntry,
  DesktopComposerCatalog,
  CompactDesktopSessionInput,
  DesktopCompactSessionResult,
  DesktopSessionRecord,
  DesktopSessionView,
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
  GetDesktopContextUsageInput,
  RenameDesktopProjectInput,
  RenameDesktopSessionInput,
  ReplyDesktopPermissionInput,
  SetDefaultDesktopProjectShellInput,
  SendDesktopPromptInput,
  SetDefaultDesktopModelInput,
  SetDefaultDesktopPermissionModeInput,
  UpdateDesktopSessionModelInput,
  UpdateDesktopSessionPermissionModeInput,
  UpdateDesktopSessionEffortInput,
  UpdateDesktopSessionPluginSelectionInput,
  GetDesktopSessionGoalInput,
  CreateDesktopSessionGoalInput,
  UpdateDesktopSessionGoalInput,
  DesktopSessionGoalActionInput,
  SessionGoal,
} from "./session-types"
import type { DesktopContextUsageSnapshot } from "./context-usage-types"
import type { DesktopActivityUpdate } from "./activity-types"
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
  DesktopPluginGitConfirmResult,
  DesktopPluginGitImportInput,
  DesktopPluginGitImportResult,
  DesktopPluginArchiveImportInput,
  DesktopPluginArchiveImportResult,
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

export const IpcChannels = {
  workflowRead: "workflow:read",
  workflowCancel: "workflow:cancel",
  pluginAppsPrepareMessage: "plugin-apps:prepareMessage",
  pluginAppsSubmitMessage: "plugin-apps:submitMessage",
  pluginAppsGetMessageSubmission: "plugin-apps:getMessageSubmission",
  pluginAppsCancelMessage: "plugin-apps:cancelMessage",
  pluginAppsUpdateModelContext: "plugin-apps:updateModelContext",
  pluginAppsCatalog: "plugin-apps:catalog",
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

  browserTabUpdate: "browser:tab:update",
  browserReadAnnotations: "browser:annotations:read",
  browserSetAnnotationMode: "browser:annotations:mode",
  browserFocusAnnotation: "browser:annotations:focus",
  browserRemoveAnnotation: "browser:annotations:remove",
  browserAddAnnotation: "browser:annotation:add",

  trayFlash: "tray:flash",
  trayStopFlash: "tray:stop-flash",
  trayNotify: "tray:notify",
  trayNotificationReady: "tray:notification-ready",

  petShow: "pet:show",
  petHide: "pet:hide",
  petToggle: "pet:toggle",
  petGetState: "pet:get-state",
  petSetAlwaysOnTop: "pet:set-always-on-top",
  petSetIgnoreMouseEvents: "pet:set-ignore-mouse-events",

  sessionBootstrap: "session:bootstrap",
  activityOpen: "activity:open",
  sessionReadAccess: "session:read-access",
  sessionHostInfo: "session:host-info",
  sessionLocalProjectAvailability: "session:local-project-availability",
  sessionLegacyRendererStorage: "session:legacy-renderer-storage",
  sessionDaemonStatus: "session:daemon-status",
  sessionChooseProject: "session:choose-project",
  sessionReadLocalProjectDirectory: "session:read-local-project-directory",
  sessionInspectProject: "session:inspect-project",
  sessionListCommands: "session:list-commands",
  sessionGetComposerCatalog: "session:get-composer-catalog",
  sessionCompact: "session:compact",
  sessionGoalGet: "session:goal:get",
  sessionMessagePartGet: "session:message-part:get",
  sessionToolImagePreview: "session:tool-image:preview",
  sessionAgentActivity: "session:agent-activity",
  sessionGoalCreate: "session:goal:create",
  sessionGoalUpdate: "session:goal:update",
  sessionGoalAction: "session:goal:action",
  projectRename: "project:rename",
  projectSetPinned: "project:set-pinned",
  projectSetDefaultShell: "project:set-default-shell",
  projectRemove: "project:remove",
  projectRebind: "project:rebind",
  projectCheckoutBranch: "project:checkout-branch",
  projectCreateBranch: "project:create-branch",
  sessionCreate: "session:create",
  sessionBindHost: "session:bind-host",
  sessionOpenTemporary: "session:open-temporary",
  sessionAuxOpen: "session:aux-open",
  sessionAuxClose: "session:aux-close",
  sessionUpdateAck: "session:update-ack",
  sessionUpdateResync: "session:update-resync",
  sessionFork: "session:fork",
  sessionUnbindHost: "session:unbind-host",
  sessionSendPrompt: "session:send-prompt",
  computerAvailability: "computer:availability",
  computerSettingsGet: "computer:settings-get",
  computerSettingsUpdate: "computer:settings-update",
  computerReply: "computer:reply",
  computerActivityGet: "computer:activity-get",
  computerShareWindow: "computer:share-window",
  computerControl: "computer:control",
  computerListAppGrants: "computer:list-app-grants",
  computerRevokeAppGrant: "computer:revoke-app-grant",
  sessionCheckPromptAccepted: "session:check-prompt-accepted",
  sessionEditLatestPrompt: "session:edit-latest-prompt",
  sessionPromoteQueuedPrompt: "session:promote-queued-prompt",
  sessionCancelQueuedPrompt: "session:cancel-queued-prompt",
  sessionInterrupt: "session:interrupt",
  sessionReplyPermission: "session:reply-permission",
  sessionSetDefaultModel: "session:set-default-model",
  sessionSetDefaultPermissionMode: "session:set-default-permission-mode",
  sessionUpdateModel: "session:update-model",
  sessionUpdatePermissionMode: "session:update-permission-mode",
  sessionUpdateEffort: "session:update-effort",
  sessionUpdatePluginSelection: "session:update-plugin-selection",
  sessionGetContextUsage: "session:get-context-usage",
  sessionRename: "session:rename",
  sessionSetPinned: "session:set-pinned",
  sessionArchive: "session:archive",
  sessionDelete: "session:delete",

  attachmentPickFiles: "attachment:pick-files",
  attachmentPickImages: "attachment:pick-images",
  attachmentStageDropped: "attachment:stage-dropped",
  attachmentUploadMemory: "attachment:upload-memory",
  attachmentStartUpload: "attachment:start-upload",
  attachmentCancelUpload: "attachment:cancel-upload",
  attachmentRetryUpload: "attachment:retry-upload",
  attachmentDiscardDraft: "attachment:discard-draft",
  attachmentDeleteUnreferenced: "attachment:delete-unreferenced",
  attachmentReadPreview: "attachment:read-preview",
  attachmentReadDocumentPreview: "attachment:read-document-preview",
  attachmentOpen: "attachment:open",
  attachmentSaveAs: "attachment:save-as",
  attachmentStorageScan: "attachment:storage-scan",
  attachmentStorageRepair: "attachment:storage-repair",
  attachmentStorageGc: "attachment:storage-gc",

  workspaceListFiles: "workspace:list-files",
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
  terminalWrite: "terminal:write",
  terminalResize: "terminal:resize",
  terminalRead: "terminal:read",
  terminalKill: "terminal:kill",
  terminalList: "terminal:list",
  terminalListShells: "terminal:list-shells",

  scheduleStatus: "schedule:status",
  scheduleList: "schedule:list",
  scheduleCreate: "schedule:create",
  scheduleUpdate: "schedule:update",
  scheduleRemove: "schedule:remove",
  scheduleRunNow: "schedule:run-now",
  scheduleListRuns: "schedule:list-runs",
  scheduleSetRunUnread: "schedule:set-run-unread",

  noteList: "note:list",
  noteOrganizationGet: "note:organization:get",
  noteOrganizationSave: "note:organization:save",
  noteCreate: "note:create",
  noteUpdate: "note:update",
  noteRemove: "note:remove",
  noteOpenDirectory: "note:directory:open",

  providerSnapshot: "provider:snapshot",
  providerConnect: "provider:connect",
  providerActivate: "provider:activate",
  providerDisconnect: "provider:disconnect",
  providerCatalogHeadersUpdate: "provider:catalog-headers-update",
  providerCustomCreate: "provider:custom-create",
  providerCustomUpdate: "provider:custom-update",
  providerCustomRemove: "provider:custom-remove",

  mcpSnapshot: "mcp:snapshot",
  mcpGetConfig: "mcp:get-config",
  mcpExportConfig: "mcp:export-config",
  mcpAdd: "mcp:add",
  mcpUpdate: "mcp:update",
  mcpRemove: "mcp:remove",
  mcpSetEnabled: "mcp:set-enabled",
  mcpLogin: "mcp:login",
  mcpLoginStatus: "mcp:login-status",
  mcpCancelLogin: "mcp:cancel-login",
  mcpLogout: "mcp:logout",

  connectionsSnapshot: "connections:snapshot",
  connectionsRuntimeStatus: "connections:runtime-status",
  connectionsFeishuConnect: "connections:feishu-connect",
  connectionsFeishuPatch: "connections:feishu-patch",
  connectionsFeishuRemove: "connections:feishu-remove",
  connectionsFeishuAllowAdd: "connections:feishu-allow-add",
  connectionsFeishuAllowRemove: "connections:feishu-allow-remove",
  connectionsFeishuRegistrationStart: "connections:feishu-registration-start",
  connectionsFeishuRegistrationStatus: "connections:feishu-registration-status",
  connectionsFeishuRegistrationCancel: "connections:feishu-registration-cancel",
  connectionsRuntimeStart: "connections:runtime-start",
  connectionsRuntimeStop: "connections:runtime-stop",

  pluginSnapshot: "plugin:snapshot",
  pluginLoadIcon: "plugin:load-icon",
  pluginEnable: "plugin:enable",
  pluginDisable: "plugin:disable",
  pluginUninstall: "plugin:uninstall",
  pluginReload: "plugin:reload",
  pluginImportArchive: "plugin:import-archive",
  pluginConfirmArchive: "plugin:confirm-archive",
  pluginCancelArchive: "plugin:cancel-archive",
  marketplaceCatalog: "plugin:marketplaceCatalog",
  marketplaceSources: "plugin:marketplaceSources",
  marketplaceAddSource: "plugin:marketplaceAddSource",
  marketplaceSetSourceEnabled: "plugin:marketplaceSetSourceEnabled",
  marketplaceRemoveSource: "plugin:marketplaceRemoveSource",
  marketplacePreview: "plugin:marketplacePreview",
  marketplaceConfirm: "plugin:marketplaceConfirm",
  marketplaceCancel: "plugin:marketplaceCancel",
  marketplaceOperation: "plugin:marketplaceOperation",
  pluginImportGit: "plugin:import-git",
  pluginConfirmGit: "plugin:confirm-git",
  pluginCancelGit: "plugin:cancel-git",

  skillSnapshot: "skill:snapshot",
  skillMarketplace: "skill:marketplace",
  skillMarketplaceInstall: "skill:marketplace-install",
  skillRemove: "skill:remove",

  settingsSnapshot: "settings:snapshot",
  permissionSettingsSnapshot: "settings:permissions:snapshot",
  permissionSettingsUpdate: "settings:permissions:update",
  permissionSettingsUpdateIsolation: "settings:permissions:update-isolation",
  permissionSettingsCheck: "settings:permissions:check",
  permissionSettingsRevoke: "settings:permissions:revoke",
  settingsUpdateCustomInstructions: "settings:update-custom-instructions",
  settingsUpdateMemorySettings: "settings:update-memory-settings",
  settingsUpdateNotificationMode: "settings:update-notification-mode",
  settingsUpdateNotificationSounds: "settings:update-notification-sounds",
  settingsUpdateAgentEnvironment: "settings:update-agent-environment",
  settingsUpdateReasoningVisibility: "settings:update-reasoning-visibility",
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
  sessionUpdated: "session:updated",
  activityUpdated: "activity:updated",
  sessionAuxUpdated: "session:aux-updated",
  sessionImageAccessRevoked: "session:image-access-revoked",
  sessionDaemonStatusChanged: "session:daemon-status-changed",
  sessionDataDirectoryChanged: "session:data-directory-changed",
  sessionDaemonRestarted: "session:daemon-restarted",
  attachmentUploadEvent: "attachment:upload-event",
  terminalData: "terminal:data",
  terminalStatus: "terminal:status",
  terminalExit: "terminal:exit",
  terminalError: "terminal:error",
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
  | (typeof RuntimeSettingsChannels)[keyof typeof RuntimeSettingsChannels]
  | (typeof NotificationSettingsChannels)[keyof typeof NotificationSettingsChannels]
  | (typeof PersonalizationManagementChannels)[keyof typeof PersonalizationManagementChannels]
  | (typeof ConfigurationSettingsChannels)[keyof typeof ConfigurationSettingsChannels]
  | (typeof ProviderDefaultsChannels)[keyof typeof ProviderDefaultsChannels]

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
  silent?: boolean
  showWhenFocused?: boolean
  sessionId?: string
  permissionId?: string
  attentionId?: string
  eventId?: string
  eventStatus?: "completed" | "failed" | "needs_input"
}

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
    RuntimeSettingsIpcMap,
    NotificationSettingsIpcMap,
    PersonalizationManagementIpcMap,
    ConfigurationSettingsIpcMap,
    ProviderDefaultsIpcMap {
  [IpcChannels.pluginAppsPrepareMessage]: { args: Parameters<DesktopPluginAppsAPI["prepareMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["prepareMessage"]>> }
  [IpcChannels.pluginAppsSubmitMessage]: { args: Parameters<DesktopPluginAppsAPI["submitMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["submitMessage"]>> }
  [IpcChannels.pluginAppsGetMessageSubmission]: { args: Parameters<DesktopPluginAppsAPI["getMessageSubmission"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["getMessageSubmission"]>> }
  [IpcChannels.pluginAppsCancelMessage]: { args: Parameters<DesktopPluginAppsAPI["cancelMessage"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["cancelMessage"]>> }
  [IpcChannels.pluginAppsUpdateModelContext]: { args: Parameters<DesktopPluginAppsAPI["updateModelContext"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["updateModelContext"]>> }
  [IpcChannels.pluginAppsCatalog]: { args: Parameters<DesktopPluginAppsAPI["catalog"]>; result: Awaited<ReturnType<DesktopPluginAppsAPI["catalog"]>> }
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
  [IpcChannels.browserTabUpdate]: {
    args: [
      input:
        | { action: "bind"; tabId: string; webContentsId: number }
        | { action: "active"; tabId: string | null }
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

  [IpcChannels.trayFlash]: { args: []; result: void }
  [IpcChannels.trayStopFlash]: { args: []; result: void }
  [IpcChannels.trayNotify]: { args: [options: TrayNotificationOptions]; result: void }
  [IpcChannels.trayNotificationReady]: { args: []; result: void }

  [IpcChannels.petShow]: { args: []; result: void }
  [IpcChannels.petHide]: { args: []; result: void }
  [IpcChannels.petToggle]: { args: []; result: PetState }
  [IpcChannels.petGetState]: { args: []; result: PetState }
  [IpcChannels.petSetAlwaysOnTop]: { args: [value: boolean]; result: PetState }
  [IpcChannels.petSetIgnoreMouseEvents]: { args: [value: boolean]; result: PetState }

  [IpcChannels.settingsSnapshot]: { args: []; result: DesktopSettingsSnapshot }
  [IpcChannels.permissionSettingsSnapshot]: { args: []; result: DesktopPermissionSettingsSnapshot }
  [IpcChannels.permissionSettingsUpdate]: {
    args: [input: UpdateDesktopPermissionSettingsInput]
    result: DesktopPermissionSettingsSnapshot
  }
  [IpcChannels.permissionSettingsUpdateIsolation]: {
    args: [input: { sandbox: DesktopIsolationSettings; expectedSandbox: DesktopIsolationSettings }]
    result: DesktopPermissionSettingsSnapshot
  }
  [IpcChannels.permissionSettingsCheck]: {
    args: [input: CheckDesktopPermissionInput]
    result: { action: "allow" | "deny" | "ask"; reason?: string }
  }
  [IpcChannels.permissionSettingsRevoke]: {
    args: [input: RevokeDesktopApprovalInput]
    result: DesktopPermissionSettingsSnapshot
  }
  [IpcChannels.settingsUpdateCustomInstructions]: {
    args: [input: UpdateDesktopCustomInstructionsInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateMemorySettings]: {
    args: [input: UpdateDesktopMemorySettingsInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateNotificationMode]: {
    args: [input: UpdateDesktopNotificationModeInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateNotificationSounds]: {
    args: [input: UpdateDesktopNotificationSoundsInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateAgentEnvironment]: {
    args: [input: UpdateDesktopAgentEnvironmentInput]
    result: DesktopSettingsSnapshot
  }
  [IpcChannels.settingsUpdateReasoningVisibility]: {
    args: [input: UpdateDesktopReasoningVisibilityInput]
    result: DesktopSettingsSnapshot
  }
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

  [IpcChannels.mcpSnapshot]: { args: []; result: DesktopMcpSnapshot }
  [IpcChannels.mcpGetConfig]: {
    args: [input: DesktopMcpGetConfigInput]
    result: Record<string, unknown>
  }
  [IpcChannels.mcpExportConfig]: { args: []; result: DesktopMcpExportResult }
  [IpcChannels.mcpAdd]: { args: [input: DesktopMcpAddInput]; result: DesktopMcpOperationResult }
  [IpcChannels.mcpUpdate]: {
    args: [input: DesktopMcpUpdateInput]
    result: DesktopMcpOperationResult
  }
  [IpcChannels.mcpRemove]: {
    args: [input: DesktopMcpRemoveInput]
    result: DesktopMcpOperationResult
  }
  [IpcChannels.mcpSetEnabled]: {
    args: [input: DesktopMcpSetEnabledInput]
    result: DesktopMcpOperationResult
  }
  [IpcChannels.mcpLogin]: { args: [input: DesktopMcpLoginInput]; result: DesktopMcpLoginState }
  [IpcChannels.mcpLoginStatus]: {
    args: [input: DesktopMcpLoginOperationInput]
    result: DesktopMcpLoginState
  }
  [IpcChannels.mcpCancelLogin]: {
    args: [input: DesktopMcpLoginOperationInput]
    result: DesktopMcpLoginState
  }
  [IpcChannels.mcpLogout]: { args: [input: DesktopMcpLogoutInput]; result: DesktopMcpSnapshot }

  [IpcChannels.connectionsSnapshot]: { args: []; result: DesktopConnectionsSnapshot }
  [IpcChannels.connectionsRuntimeStatus]: { args: []; result: DesktopRuntimeDelta }
  [IpcChannels.connectionsFeishuConnect]: {
    args: [input: DesktopFeishuConnectInput]
    result: { feishu: FeishuChannelSnapshot; runtime: ChannelRuntimeStatus }
  }
  [IpcChannels.connectionsFeishuPatch]: {
    args: [input: DesktopFeishuPatchInput]
    result: { feishu: FeishuChannelSnapshot; runtime: ChannelRuntimeStatus }
  }
  [IpcChannels.connectionsFeishuRemove]: {
    args: []
    result: { feishu: FeishuChannelSnapshot; runtime: ChannelRuntimeStatus }
  }
  [IpcChannels.connectionsFeishuAllowAdd]: {
    args: [input: DesktopFeishuAllowInput]
    result: FeishuChannelSnapshot
  }
  [IpcChannels.connectionsFeishuAllowRemove]: {
    args: [key: string]
    result: FeishuChannelSnapshot
  }
  [IpcChannels.connectionsFeishuRegistrationStart]: {
    args: [input: DesktopFeishuRegistrationStartInput]
    result: DesktopFeishuRegistrationSnapshot
  }
  [IpcChannels.connectionsFeishuRegistrationStatus]: {
    args: []
    result: DesktopFeishuRegistrationSnapshot
  }
  [IpcChannels.connectionsFeishuRegistrationCancel]: {
    args: []
    result: DesktopFeishuRegistrationSnapshot
  }
  [IpcChannels.connectionsRuntimeStart]: { args: []; result: ChannelRuntimeStatus }
  [IpcChannels.connectionsRuntimeStop]: { args: []; result: ChannelRuntimeStatus }

  [IpcChannels.sessionBootstrap]: { args: []; result: DesktopRuntimeBootstrap }
  [IpcChannels.sessionReadAccess]: { args: [renew?: boolean]; result: DesktopSessionConnection }
  [IpcChannels.sessionHostInfo]: { args: []; result: DesktopSessionHostInfo }
  [IpcChannels.sessionLocalProjectAvailability]: { args: [paths: string[]]; result: boolean[] }
  [IpcChannels.sessionLegacyRendererStorage]: { args: []; result: Record<string, string> }
  [IpcChannels.sessionDaemonStatus]: { args: []; result: DesktopDaemonStatus }
  [IpcChannels.sessionChooseProject]: { args: []; result: DesktopProjectDirectory | null }
  [IpcChannels.sessionReadLocalProjectDirectory]: { args: [path: string]; result: DesktopProjectDirectory }
  [IpcChannels.sessionInspectProject]: {
    args: [path: string]
    result: DesktopProjectDetails
  }
  [IpcChannels.sessionListCommands]: {
    args: [cwd: string]
    result: DesktopCommandCatalogEntry[]
  }
  [IpcChannels.sessionGetComposerCatalog]: {
    args: [cwd: string, sessionId?: string]
    result: DesktopComposerCatalog
  }
  [IpcChannels.sessionCompact]: {
    args: [input: CompactDesktopSessionInput]
    result: DesktopCompactSessionResult
  }
  [IpcChannels.sessionGoalGet]: {
    args: [input: GetDesktopSessionGoalInput]
    result: SessionGoal | null
  }
  [IpcChannels.workflowRead]: {
    args: [input: import("./workflow-types").DesktopWorkflowInput]
    result: import("./workflow-types").DesktopWorkflowSnapshot
  }
  [IpcChannels.workflowCancel]: {
    args: [input: import("./workflow-types").DesktopWorkflowCancelInput]
    result: void
  }
  [IpcChannels.sessionMessagePartGet]: {
    args: [input: import("./session-types").GetDesktopMessagePartInput]
    result: import("./session-types").DesktopSessionPart
  }
  [IpcChannels.sessionToolImagePreview]: {
    args: [input: import("./session-types").GetDesktopMessagePartInput]
    result: import("./attachment-types").DesktopAttachmentPreview
  }
  [IpcChannels.sessionAgentActivity]: {
    args: [input: import("./session-types").ReadDesktopAgentActivityInput]
    result: import("./session-types").DesktopAgentActivity | null
  }
  [IpcChannels.sessionGoalCreate]: {
    args: [input: CreateDesktopSessionGoalInput]
    result: SessionGoal
  }
  [IpcChannels.sessionGoalUpdate]: {
    args: [input: UpdateDesktopSessionGoalInput]
    result: SessionGoal
  }
  [IpcChannels.sessionGoalAction]: {
    args: [input: DesktopSessionGoalActionInput]
    result: SessionGoal
  }
  [IpcChannels.projectRename]: {
    args: [input: RenameDesktopProjectInput]
    result: DesktopProjectDetails["project"]
  }
  [IpcChannels.projectSetPinned]: {
    args: [input: PinDesktopProjectInput]
    result: DesktopProjectDetails["project"]
  }
  [IpcChannels.projectSetDefaultShell]: {
    args: [input: SetDefaultDesktopProjectShellInput]
    result: DesktopProjectDetails["project"]
  }
  [IpcChannels.projectRemove]: { args: [path: string]; result: void }
  [IpcChannels.projectRebind]: {
    args: [projectId: string]
    result: DesktopProjectDetails["project"] | null
  }
  [IpcChannels.projectCheckoutBranch]: {
    args: [input: CheckoutDesktopProjectBranchInput]
    result: DesktopProjectDetails
  }
  [IpcChannels.projectCreateBranch]: {
    args: [input: CreateDesktopProjectBranchInput]
    result: DesktopProjectDetails
  }
  [IpcChannels.sessionCreate]: {
    args: [input: CreateDesktopSessionInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionBindHost]: { args: [sessionId: string]; result: void }
  [IpcChannels.sessionOpenTemporary]: { args: [sessionId: string]; result: DesktopSessionView }
  [IpcChannels.activityOpen]: { args: []; result: DesktopActivityUpdate }
  [IpcChannels.sessionAuxOpen]: {
    args: [input: OpenDesktopAuxSessionInput]
    result: DesktopSessionView
  }
  [IpcChannels.sessionAuxClose]: { args: [input: CloseDesktopAuxSessionInput]; result: void }
  [IpcChannels.sessionUpdateAck]: {
    args: [ack: DesktopSessionUpdateAck]
    result: DesktopSessionUpdateAckResult
  }
  [IpcChannels.sessionUpdateResync]: {
    args: [request: DesktopSessionResyncRequest]
    result: DesktopSessionUpdateAckResult
  }
  [IpcChannels.sessionFork]: {
    args: [input: ForkDesktopSessionInput]
    result: DesktopSessionRecord
  }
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
  [IpcChannels.sessionCheckPromptAccepted]: { args: [input: { sessionId: string; inputId: string }]; result: boolean }
  [IpcChannels.sessionEditLatestPrompt]: {
    args: [input: EditLatestDesktopPromptInput]
    result: void
  }
  [IpcChannels.sessionPromoteQueuedPrompt]: {
    args: [input: PromoteDesktopQueuedPromptInput]
    result: void
  }
  [IpcChannels.sessionCancelQueuedPrompt]: {
    args: [input: CancelDesktopQueuedPromptInput]
    result: void
  }
  [IpcChannels.sessionInterrupt]: { args: [input: InterruptDesktopSessionInput]; result: void }
  [IpcChannels.sessionReplyPermission]: {
    args: [input: ReplyDesktopPermissionInput]
    result: void
  }
  [IpcChannels.sessionSetDefaultModel]: {
    args: [input: SetDefaultDesktopModelInput]
    result: DesktopRuntimeBootstrap
  }
  [IpcChannels.sessionSetDefaultPermissionMode]: {
    args: [input: SetDefaultDesktopPermissionModeInput]
    result: DesktopRuntimeBootstrap
  }
  [IpcChannels.sessionUpdateModel]: {
    args: [input: UpdateDesktopSessionModelInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionUpdatePermissionMode]: {
    args: [input: UpdateDesktopSessionPermissionModeInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionUpdateEffort]: {
    args: [input: UpdateDesktopSessionEffortInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionUpdatePluginSelection]: {
    args: [input: UpdateDesktopSessionPluginSelectionInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionGetContextUsage]: {
    args: [input: GetDesktopContextUsageInput]
    result: DesktopContextUsageSnapshot
  }
  [IpcChannels.sessionRename]: {
    args: [input: RenameDesktopSessionInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionSetPinned]: {
    args: [input: PinDesktopSessionInput]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionArchive]: {
    args: [sessionId: string]
    result: DesktopSessionRecord
  }
  [IpcChannels.sessionDelete]: {
    args: [sessionId: string]
    result: string[]
  }

  [IpcChannels.attachmentPickFiles]: { args: []; result: DesktopAttachmentCandidate[] }
  [IpcChannels.attachmentPickImages]: { args: []; result: DesktopAttachmentCandidate[] }
  [IpcChannels.attachmentStageDropped]: {
    args: [paths: string[]]
    result: DesktopAttachmentCandidate[]
  }
  [IpcChannels.attachmentUploadMemory]: {
    args: [input: UploadDesktopAttachmentMemoryInput]
    result: { taskId: string }
  }
  [IpcChannels.attachmentStartUpload]: {
    args: [input: StartDesktopAttachmentUploadInput]
    result: { taskId: string }
  }
  [IpcChannels.attachmentCancelUpload]: {
    args: [input: CancelDesktopAttachmentUploadInput]
    result: void
  }
  [IpcChannels.attachmentRetryUpload]: {
    args: [input: RetryDesktopAttachmentUploadInput]
    result: { taskId: string }
  }
  [IpcChannels.attachmentDiscardDraft]: {
    args: [input: DiscardDesktopAttachmentDraftInput]
    result: void
  }
  [IpcChannels.attachmentDeleteUnreferenced]: {
    args: [input: DesktopAttachmentAssetInput]
    result: { deleted: boolean; inUse: boolean }
  }
  [IpcChannels.attachmentReadPreview]: {
    args: [input: DesktopAttachmentAssetInput]
    result: DesktopAttachmentPreview
  }
  [IpcChannels.attachmentReadDocumentPreview]: {
    args: [input: DesktopAttachmentAssetInput]
    result: import("./document-preview").AttachmentDocumentPreview
  }
  [IpcChannels.attachmentOpen]: {
    args: [input: DesktopAttachmentAssetInput]
    result: void
  }
  [IpcChannels.attachmentSaveAs]: {
    args: [input: DesktopAttachmentAssetInput]
    result: { saved: boolean }
  }
  [IpcChannels.attachmentStorageScan]: { args: []; result: AttachmentStorageReport }
  [IpcChannels.attachmentStorageRepair]: { args: []; result: AttachmentStorageRepairResult }
  [IpcChannels.attachmentStorageGc]: { args: []; result: AttachmentStorageGcResult }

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
    args: [input: DesktopGitChangesInput]
    result: DesktopGitChangesResult
  }
  [IpcChannels.gitFileDiff]: {
    args: [input: DesktopGitFileDiffInput]
    result: DesktopGitFileDiffResult
  }
  [IpcChannels.gitIsRepository]: {
    args: [input: DesktopGitIsRepositoryInput]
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
    args: [input: DesktopTerminalCreateInput]
    result: DesktopTerminalRecord
  }
  [IpcChannels.terminalWrite]: {
    args: [input: DesktopTerminalWriteInput]
    result: void
  }
  [IpcChannels.terminalResize]: {
    args: [input: DesktopTerminalResizeInput]
    result: void
  }
  [IpcChannels.terminalRead]: {
    args: [input: DesktopTerminalReadInput]
    result: DesktopTerminalReadResult
  }
  [IpcChannels.terminalKill]: {
    args: [terminalId: string]
    result: void
  }
  [IpcChannels.terminalList]: {
    args: []
    result: DesktopTerminalRecord[]
  }
  [IpcChannels.terminalListShells]: {
    args: []
    result: DesktopDetectedTerminalShell[]
  }
  [IpcChannels.scheduleStatus]: { args: []; result: DesktopScheduledStatus }
  [IpcChannels.scheduleList]: { args: []; result: DesktopScheduledTask[] }
  [IpcChannels.scheduleCreate]: {
    args: [input: CreateDesktopScheduledTaskInput]
    result: DesktopScheduledTask
  }
  [IpcChannels.scheduleUpdate]: {
    args: [id: string, input: UpdateDesktopScheduledTaskInput]
    result: DesktopScheduledTask
  }
  [IpcChannels.scheduleRemove]: { args: [id: string]; result: void }
  [IpcChannels.scheduleRunNow]: { args: [id: string]; result: DesktopScheduledRun }
  [IpcChannels.scheduleListRuns]: {
    args: [input: ListDesktopScheduledRunsInput]
    result: DesktopScheduledRun[]
  }
  [IpcChannels.scheduleSetRunUnread]: {
    args: [id: string, unread: boolean]
    result: DesktopScheduledRun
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
  [IpcChannels.providerSnapshot]: {
    args: [input?: { refresh?: boolean }]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerConnect]: {
    args: [input: ConnectDesktopProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerActivate]: {
    args: [input: ActivateDesktopProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerDisconnect]: {
    args: [input: DisconnectDesktopProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerCatalogHeadersUpdate]: {
    args: [input: UpdateDesktopCatalogProviderHeadersInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerCustomCreate]: {
    args: [input: CreateDesktopCustomProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerCustomUpdate]: {
    args: [input: UpdateDesktopCustomProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.providerCustomRemove]: {
    args: [input: RemoveDesktopCustomProviderInput]
    result: DesktopProviderSnapshot
  }
  [IpcChannels.pluginLoadIcon]: {
    args: [input: { src: string }]
    result: string | null
  }
  [IpcChannels.pluginSnapshot]: {
    args: [input: DesktopPluginContextInput]
    result: DesktopPluginSnapshot
  }
  [IpcChannels.pluginEnable]: {
    args: [input: DesktopPluginActionInput]
    result: DesktopPluginSnapshot
  }
  [IpcChannels.pluginDisable]: {
    args: [input: DesktopPluginActionInput]
    result: DesktopPluginSnapshot
  }
  [IpcChannels.pluginUninstall]: {
    args: [input: DesktopPluginActionInput]
    result: DesktopPluginSnapshot
  }
  [IpcChannels.pluginReload]: {
    args: [input: DesktopPluginContextInput]
    result: DesktopPluginSnapshot
  }
  [IpcChannels.pluginImportArchive]: {
    args: [input: DesktopPluginArchiveImportInput]
    result: DesktopPluginArchiveImportResult
  }
  [IpcChannels.pluginConfirmArchive]: {
    args: [input: DesktopPluginArchiveConfirmInput]
    result: DesktopPluginArchiveConfirmResult
  }
  [IpcChannels.pluginCancelArchive]: {
    args: [input: DesktopPluginArchiveCancelInput]
    result: void
  }
  [IpcChannels.marketplaceCatalog]: { args: [input: { cwd: string; refresh?: boolean }]; result: import("@vykor/protocol").MarketplaceCatalog }
  [IpcChannels.marketplaceSources]: { args: [input: Record<string, never>]; result: { sources: import("@vykor/protocol").MarketplaceSource[] } }
  [IpcChannels.marketplaceAddSource]: { args: [input: { url: string }]; result: { sources: import("@vykor/protocol").MarketplaceSource[] } }
  [IpcChannels.marketplaceSetSourceEnabled]: { args: [input: { sourceId: string; enabled: boolean }]; result: { sources: import("@vykor/protocol").MarketplaceSource[] } }
  [IpcChannels.marketplaceRemoveSource]: { args: [input: { sourceId: string }]; result: { sources: import("@vykor/protocol").MarketplaceSource[] } }
  [IpcChannels.marketplacePreview]: { args: [input: import("@vykor/protocol").MarketplaceSelection]; result: import("./plugin-types").DesktopMarketplacePreview }
  [IpcChannels.marketplaceConfirm]: { args: [input: DesktopPluginArchiveConfirmInput]; result: import("@vykor/protocol").MarketplaceOperation }
  [IpcChannels.marketplaceCancel]: { args: [input: { selectionId: string }]; result: void }
  [IpcChannels.marketplaceOperation]: { args: [input: { cwd: string; operationId: string }]; result: import("@vykor/protocol").MarketplaceOperation }
  [IpcChannels.pluginImportGit]: {
    args: [input: DesktopPluginGitImportInput]
    result: DesktopPluginGitImportResult
  }
  [IpcChannels.pluginConfirmGit]: {
    args: [input: DesktopPluginArchiveConfirmInput]
    result: DesktopPluginGitConfirmResult
  }
  [IpcChannels.pluginCancelGit]: {
    args: [input: DesktopPluginArchiveCancelInput]
    result: void
  }
  [IpcChannels.skillSnapshot]: {
    args: [input: DesktopSkillSnapshotInput]
    result: DesktopSkillSnapshot
  }
  [IpcChannels.skillMarketplace]: {
    args: []
    result: DesktopSkillMarketplaceCatalog
  }
  [IpcChannels.skillMarketplaceInstall]: {
    args: [input: DesktopSkillMarketplaceInstallInput]
    result: DesktopSkillSnapshot
  }
  [IpcChannels.skillRemove]: {
    args: [input: DesktopSkillRemoveInput]
    result: DesktopSkillSnapshot
  }
}
