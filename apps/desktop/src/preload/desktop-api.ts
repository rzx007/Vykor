import { BusinessDataChannels, type BusinessDataKey } from "../shared/business-data-types"
import { ipcRenderer } from "electron"
import type { DesktopWindowThemeSource } from "../shared/window-theme-types"
import type {
  DesktopComputerActivityUpdate,
  DesktopComputerControl,
  DesktopComputerInteractionEvent,
  DesktopComputerInteractionReply,
} from "../shared/computer-types"
import {
  TerminalSettingsChannels,
  TerminalSettingsEvents,
  type TerminalSettingsSnapshot,
} from "../shared/terminal-settings-types"
import { GitSettingsChannels } from "../shared/git-settings-types"
import { MaintenanceSettingsChannels } from "../shared/maintenance-settings-types"
import { NotificationSettingsChannels } from "../shared/notification-settings-types"
import { PersonalizationManagementChannels } from "../shared/personalization-management-types"
import { ConfigurationSettingsChannels } from "../shared/configuration-settings-types"

import {
  IpcChannels,
  IpcEvents,
  type IpcChannel,
  type IpcInvokeMap,
  type TrayNotificationOptions,
} from "../shared/ipc-channels"
import type {
  DesktopDaemonStatus,
} from "../shared/session-types"
import type { DesktopAPI } from "../shared/desktop-api-contract"
import {
  DesktopExtensionChannels as ext,
  DesktopExtensionEvents,
  STARTUP_APPEARANCE_SOURCE_ARGUMENT,
  type DesktopExtensionHostSnapshot,
  type DesktopExtensionsAPI,
} from "../shared/desktop-extension-types"
import type { DesktopUpdateState } from "../shared/update-types"
import {
  parseWindowMaterialArguments,
  type DesktopWindowMaterialPreference,
  type DesktopWindowMaterialState,
} from "../shared/window-material-types"

const invoke = <C extends IpcChannel>(
  channel: C,
  ...args: IpcInvokeMap[C]["args"]
): Promise<IpcInvokeMap[C]["result"]> => ipcRenderer.invoke(channel, ...args)

export const classifyLegacySessions = (ids: string[]) =>
  invoke(BusinessDataChannels.classifySessions, ids)

export const desktopAPI = {
  businessData: {
    recordDesktopScan: (sources: Record<string, string>) =>
      invoke(BusinessDataChannels.recordDesktopScan, sources),
    read: (key: BusinessDataKey) => invoke(BusinessDataChannels.read, key),
    write: (key: BusinessDataKey, value: unknown, revision: number | null) =>
      invoke(BusinessDataChannels.write, key, value, revision),
    importLegacy: (
      key: BusinessDataKey,
      value: unknown,
      digest: string,
      unresolvedSessionIds?: string[]
    ) => invoke(BusinessDataChannels.importLegacy, key, value, digest, unresolvedSessionIds),
    acknowledgeUnresolvedComposer: (digest: string) =>
      invoke(BusinessDataChannels.acknowledgeUnresolved, digest),
    flush: () => invoke(BusinessDataChannels.flush),
    onFlushRequested: (
      listener: (freeze?: boolean) => Promise<void>,
      onExportResumed?: () => void
    ) => {
      const wrapped = (_event: Electron.IpcRendererEvent, requestId: string, freeze?: boolean) => {
        void Promise.resolve()
          .then(() => listener(freeze === true))
          .then(
            () => invoke(BusinessDataChannels.flushAck, requestId, true),
            () => invoke(BusinessDataChannels.flushAck, requestId, false)
          )
      }
      const resumed = () => onExportResumed?.()
      ipcRenderer.on("business-data:export-resumed", resumed)
      ipcRenderer.on("business-data:flush-request", wrapped)
      void invoke(BusinessDataChannels.consumerReady)
      return () => {
        ipcRenderer.removeListener("business-data:flush-request", wrapped)
        ipcRenderer.removeListener("business-data:export-resumed", resumed)
      }
    },
  },
  startupAppearanceSourceKey: process.argv
    .find((arg) => arg.startsWith(STARTUP_APPEARANCE_SOURCE_ARGUMENT))
    ?.slice(STARTUP_APPEARANCE_SOURCE_ARGUMENT.length),
  desktopExtensions: {
    selectMessage: input => invoke(ext.selectMessage, input),
    pluginAI: input => invoke(ext.pluginAI, input),
    onPageEvent(listener) {
      const handle = (_event: Electron.IpcRendererEvent, event: { bindingId: string; data: object }) => listener(event)
      ipcRenderer.on(DesktopExtensionEvents.page, handle)
      return () => { ipcRenderer.removeListener(DesktopExtensionEvents.page, handle) }
    },
    snapshot: () => invoke(ext.snapshot),
    savePreference: (input) => invoke(ext.savePreference, input),
    importStartVisual: (input) => invoke(ext.importStartVisual, input),
    image: (input) => invoke(ext.image, input),
    localImage: (input) => invoke(ext.localImage, input),
    setSessionRoute: (input) => invoke(ext.setSessionRoute, input),
    setFrameVisible: (input) => invoke(ext.setFrameVisible, input),
    actionTarget: (input) => invoke(ext.actionTarget, input),
    confirmSessionAction: (input) => invoke(ext.confirmSessionAction, input),
    discardSessionAction: (input) => invoke(ext.discardSessionAction, input),
    onSessionChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, data: { bindingId: string }) =>
        listener(data)
      ipcRenderer.on(DesktopExtensionEvents.sessionChanged, handle)
      return () => {
        ipcRenderer.removeListener(DesktopExtensionEvents.sessionChanged, handle)
      }
    },
    mount: (input) => invoke(ext.mount, input),
    handshake: (input) => invoke(ext.handshake, input),
    request: (input) => invoke(ext.request, input),
    release: (input) => invoke(ext.release, input),
    onChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, snapshot: DesktopExtensionHostSnapshot) =>
        listener(snapshot)
      ipcRenderer.on(DesktopExtensionEvents.changed, handle)
      return () => {
        ipcRenderer.removeListener(DesktopExtensionEvents.changed, handle)
      }
    },
    onRevoked: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, data: { bindingId: string }) =>
        listener(data)
      ipcRenderer.on(DesktopExtensionEvents.revoked, handle)
      return () => {
        ipcRenderer.removeListener(DesktopExtensionEvents.revoked, handle)
      }
    },
  } satisfies DesktopExtensionsAPI,
  pluginApps: {
    openToolResult: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsOpenToolResult]["args"][0]) =>
      invoke(IpcChannels.pluginAppsOpenToolResult, input),
    onResourcesChanged: (listener: (input: { mountId: string }) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, input: { mountId: string }) =>
        listener(input)
      ipcRenderer.on("plugin-apps:resources-changed", wrapped)
      return () => {
        ipcRenderer.removeListener("plugin-apps:resources-changed", wrapped)
      }
    },
    prepareMessage: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsPrepareMessage]["args"][0]) =>
      invoke(IpcChannels.pluginAppsPrepareMessage, input),
    submitMessage: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsSubmitMessage]["args"][0]) =>
      invoke(IpcChannels.pluginAppsSubmitMessage, input),
    getMessageSubmission: (
      input: IpcInvokeMap[typeof IpcChannels.pluginAppsGetMessageSubmission]["args"][0]
    ) => invoke(IpcChannels.pluginAppsGetMessageSubmission, input),
    cancelMessage: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsCancelMessage]["args"][0]) =>
      invoke(IpcChannels.pluginAppsCancelMessage, input),
    updateModelContext: (
      input: IpcInvokeMap[typeof IpcChannels.pluginAppsUpdateModelContext]["args"][0]
    ) => invoke(IpcChannels.pluginAppsUpdateModelContext, input),
    preparePromptContexts: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsPreparePromptContexts]["args"][0]) =>
      invoke(IpcChannels.pluginAppsPreparePromptContexts, input),

    open: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsOpen]["args"][0]) =>
      invoke(IpcChannels.pluginAppsOpen, input),
    mount: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsMount]["args"][0]) =>
      invoke(IpcChannels.pluginAppsMount, input),
    refresh: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsRefresh]["args"][0]) =>
      invoke(IpcChannels.pluginAppsRefresh, input),
    prepareTool: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsPrepareTool]["args"][0]) =>
      invoke(IpcChannels.pluginAppsPrepareTool, input),
    invokeTool: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsInvokeTool]["args"][0]) =>
      invoke(IpcChannels.pluginAppsInvokeTool, input),
    getAction: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsGetAction]["args"][0]) =>
      invoke(IpcChannels.pluginAppsGetAction, input),
    cancelTool: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsCancelTool]["args"][0]) =>
      invoke(IpcChannels.pluginAppsCancelTool, input),
    readResource: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsReadResource]["args"][0]) =>
      invoke(IpcChannels.pluginAppsReadResource, input),
    listResources: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsListResources]["args"][0]) =>
      invoke(IpcChannels.pluginAppsListResources, input),
    listResourceTemplates: (
      input: IpcInvokeMap[typeof IpcChannels.pluginAppsListResourceTemplates]["args"][0]
    ) => invoke(IpcChannels.pluginAppsListResourceTemplates, input),
    close: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsClose]["args"][0]) =>
      invoke(IpcChannels.pluginAppsClose, input),
    rejectMenuOpen: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsRejectMenuOpen]["args"][0]) =>
      invoke(IpcChannels.pluginAppsRejectMenuOpen, input),
    release: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsRelease]["args"][0]) =>
      invoke(IpcChannels.pluginAppsRelease, input),
    onRevoked: (listener: (input: { mountId: string }) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: { mountId: string }) =>
        listener(value)
      ipcRenderer.on("plugin-apps:revoked", wrapped)
      return () => {
        ipcRenderer.removeListener("plugin-apps:revoked", wrapped)
      }
    },
  },
  app: {
    getInfo: () => invoke(IpcChannels.appGetInfo),
    getPlatform: () => invoke(IpcChannels.appGetPlatform),
    quit: () => invoke(IpcChannels.appQuit),
  },
  updates: {
    getState: () => invoke(IpcChannels.updateGetState),
    download: () => invoke(IpcChannels.updateDownload),
    install: () => invoke(IpcChannels.updateInstall),
    onStateChanged: (listener: (state: DesktopUpdateState) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState): void =>
        listener(state)
      ipcRenderer.on(IpcEvents.updateStateChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.updateStateChanged, wrapped)
    },
  },
  window: {
    showMain: () => invoke(IpcChannels.windowShowMain),
    minimize: () => invoke(IpcChannels.windowMinimize),
    close: () => invoke(IpcChannels.windowClose),
    toggleMaximize: () => invoke(IpcChannels.windowToggleMaximize),
    isMaximized: () => invoke(IpcChannels.windowIsMaximized),
    getZoomLevel: () => invoke(IpcChannels.windowGetZoomLevel),
    setZoomLevel: (level: number) => invoke(IpcChannels.windowSetZoomLevel, level),
    openExternal: (url: string) => invoke(IpcChannels.windowOpenExternal, url),
    // 建窗时主进程把材质结论塞进 additionalArguments，这里同步读出来。
    // 走 argv 而不是 IPC：renderer 首帧就要知道玻璃是否生效，异步 IPC 会先出一帧错误底色。
    // 没有参数（宠物窗口等）就是 null——不要在这里伪造 fallback 状态（D5）。
    material: parseWindowMaterialArguments(process.argv),
    getMaterial: () => invoke(IpcChannels.windowGetMaterial),
    setThemeSource: (source: DesktopWindowThemeSource) =>
      invoke(IpcChannels.windowSetThemeSource, source),
    setMaterial: (preference: DesktopWindowMaterialPreference) =>
      invoke(IpcChannels.windowSetMaterial, preference),
    onMaterialChanged: (listener: (state: DesktopWindowMaterialState) => void): (() => void) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        state: DesktopWindowMaterialState
      ): void => listener(state)
      ipcRenderer.on(IpcEvents.windowMaterialChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.windowMaterialChanged, wrapped)
    },
    onMaximizedChanged: (listener: (value: boolean) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: boolean): void => listener(value)
      ipcRenderer.on(IpcEvents.windowMaximizedChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.windowMaximizedChanged, wrapped)
    },
  },
  downloads: {
    list: () => invoke(IpcChannels.downloadList),
    action: input => invoke(IpcChannels.downloadAction, input),
    onChanged(listener) {
      const changed = () => listener()
      ipcRenderer.on(IpcEvents.downloadsChanged, changed)
      return () => { ipcRenderer.removeListener(IpcEvents.downloadsChanged, changed) }
    },
  },
  browser: {
    updateTab: (input: IpcInvokeMap[typeof IpcChannels.browserTabUpdate]["args"][0]) =>
      invoke(IpcChannels.browserTabUpdate, input),
    readAnnotations: (input: IpcInvokeMap[typeof IpcChannels.browserReadAnnotations]["args"][0]) =>
      invoke(IpcChannels.browserReadAnnotations, input),
    setAnnotationMode: (
      input: IpcInvokeMap[typeof IpcChannels.browserSetAnnotationMode]["args"][0]
    ) => invoke(IpcChannels.browserSetAnnotationMode, input),
    focusAnnotation: (input: IpcInvokeMap[typeof IpcChannels.browserFocusAnnotation]["args"][0]) =>
      invoke(IpcChannels.browserFocusAnnotation, input),
    removeAnnotation: (
      input: IpcInvokeMap[typeof IpcChannels.browserRemoveAnnotation]["args"][0]
    ) => invoke(IpcChannels.browserRemoveAnnotation, input),
    addAnnotation: (input: IpcInvokeMap[typeof IpcChannels.browserAddAnnotation]["args"][0]) =>
      invoke(IpcChannels.browserAddAnnotation, input),
    onOpenRequest: (listener: (sessionId: string) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, sessionId: string): void => listener(sessionId)
      ipcRenderer.on(IpcEvents.browserOpenRequest, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.browserOpenRequest, wrapped)
    },
  },
  tray: {
    notify: (options: TrayNotificationOptions) => invoke(IpcChannels.trayNotify, options),
    onNotificationClick: (listener: (sessionId: string, libraryID: string) => void): (() => void) => {
      let active = true
      const wrapped = (_event: Electron.IpcRendererEvent, sessionId: unknown, libraryID: unknown): void => {
        if (active && typeof sessionId === "string" && sessionId.trim() &&
          typeof libraryID === "string" && libraryID.trim()) listener(sessionId, libraryID)
      }
      ipcRenderer.on(IpcEvents.trayNotificationClicked, wrapped)
      void invoke(IpcChannels.trayNotificationReady).catch(() => undefined)
      return () => {
        active = false
        ipcRenderer.removeListener(IpcEvents.trayNotificationClicked, wrapped)
      }
    },
  },
  pet: {
    show: () => invoke(IpcChannels.petShow),
    hide: () => invoke(IpcChannels.petHide),
    toggle: () => invoke(IpcChannels.petToggle),
    getState: () => invoke(IpcChannels.petGetState),
    setAlwaysOnTop: (value: boolean) => invoke(IpcChannels.petSetAlwaysOnTop, value),
    setIgnoreMouseEvents: (value: boolean) => invoke(IpcChannels.petSetIgnoreMouseEvents, value),
    onClicked: (listener: () => void): (() => void) => {
      const wrapped = (): void => listener()
      ipcRenderer.on(IpcEvents.petClicked, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.petClicked, wrapped)
    },
  },
  workspace: {
    listFiles: (input: IpcInvokeMap[typeof IpcChannels.workspaceListFiles]["args"][0]) =>
      invoke(IpcChannels.workspaceListFiles, input),
    readFile: (input: IpcInvokeMap[typeof IpcChannels.workspaceReadFile]["args"][0]) =>
      invoke(IpcChannels.workspaceReadFile, input),
    writeFile: (input: IpcInvokeMap[typeof IpcChannels.workspaceWriteFile]["args"][0]) =>
      invoke(IpcChannels.workspaceWriteFile, input),
    revealPath: (input: IpcInvokeMap[typeof IpcChannels.workspaceRevealPath]["args"][0]) =>
      invoke(IpcChannels.workspaceRevealPath, input),
    copyPath: (input: IpcInvokeMap[typeof IpcChannels.workspaceCopyPath]["args"][0]) =>
      invoke(IpcChannels.workspaceCopyPath, input),
    listOpeners: () => invoke(IpcChannels.workspaceListOpeners),
    openWith: (input: IpcInvokeMap[typeof IpcChannels.workspaceOpenWith]["args"][0]) =>
      invoke(IpcChannels.workspaceOpenWith, input),
    openAttachment: (input: IpcInvokeMap[typeof IpcChannels.workspaceOpenAttachment]["args"][0]) =>
      invoke(IpcChannels.workspaceOpenAttachment, input),
  },
  git: {
    changes: (input: IpcInvokeMap[typeof IpcChannels.gitChanges]["args"][0]) =>
      invoke(IpcChannels.gitChanges, input),
    fileDiff: (input: IpcInvokeMap[typeof IpcChannels.gitFileDiff]["args"][0]) =>
      invoke(IpcChannels.gitFileDiff, input),
    isRepository: (input: IpcInvokeMap[typeof IpcChannels.gitIsRepository]["args"][0]) =>
      invoke(IpcChannels.gitIsRepository, input),
  },
  clipboard: {
    readText: () => invoke(IpcChannels.clipboardReadText),
    writeText: (text: string) => invoke(IpcChannels.clipboardWriteText, text),
    showTextMenu: (input: IpcInvokeMap[typeof IpcChannels.clipboardShowTextMenu]["args"][0]) =>
      invoke(IpcChannels.clipboardShowTextMenu, input),
  },
  terminal: {
    create: (input: IpcInvokeMap[typeof IpcChannels.terminalCreate]["args"][0], libraryID: string, connectionId: string) =>
      invoke(IpcChannels.terminalCreate, input, libraryID, connectionId),
    listShells: () => invoke(IpcChannels.terminalListShells),
  },
  notes: {
    organization: () => invoke(IpcChannels.noteOrganizationGet),
    saveOrganization: (input: IpcInvokeMap[typeof IpcChannels.noteOrganizationSave]["args"][0]) =>
      invoke(IpcChannels.noteOrganizationSave, input),
    list: () => invoke(IpcChannels.noteList),
    create: (input: IpcInvokeMap[typeof IpcChannels.noteCreate]["args"][0]) =>
      invoke(IpcChannels.noteCreate, input),
    update: (id: string, input: IpcInvokeMap[typeof IpcChannels.noteUpdate]["args"][1]) =>
      invoke(IpcChannels.noteUpdate, id, input),
    remove: (id: string) => invoke(IpcChannels.noteRemove, id),
    openDirectory: () => invoke(IpcChannels.noteOpenDirectory),
  },
  settings: {
    snapshot: () => invoke(IpcChannels.settingsSnapshot),
    updateNotificationMode: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateNotificationMode]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateNotificationMode, input),
    updateNotificationSounds: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateNotificationSounds]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateNotificationSounds, input),
    clearBrowserData: () => invoke(IpcChannels.settingsClearBrowserData),
    updateBrowserDeveloperMode: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateBrowserDeveloperMode]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateBrowserDeveloperMode, input),
    getLinkOpeningMode: () => invoke(IpcChannels.settingsGetLinkOpeningMode),
    getInteractiveUiEnabled: () => invoke(IpcChannels.settingsGetInteractiveUiEnabled),
    updateInteractiveUiEnabled: (enabled: boolean) =>
      invoke(IpcChannels.settingsUpdateInteractiveUiEnabled, enabled),
    onInteractiveUiEnabledChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, enabled: boolean) => listener(enabled)
      ipcRenderer.on(IpcEvents.interactiveUiEnabledChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.interactiveUiEnabledChanged, wrapped)
    },
    updateLinkOpeningMode: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateLinkOpeningMode]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateLinkOpeningMode, input),
    updateDefaultOpener: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateDefaultOpener]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateDefaultOpener, input),
    updateDefaultTerminalShell: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateDefaultTerminalShell]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateDefaultTerminalShell, input),
  },
  terminalSettings: {
    snapshot: () => invoke(TerminalSettingsChannels.terminalSettingsSnapshot),
    update: (input) => invoke(TerminalSettingsChannels.terminalSettingsUpdate, input),
    chooseShell: () => invoke(TerminalSettingsChannels.terminalSettingsChooseShell),
    onChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: TerminalSettingsSnapshot) =>
        listener(value)
      ipcRenderer.on(TerminalSettingsEvents.changed, wrapped)
      return () => ipcRenderer.removeListener(TerminalSettingsEvents.changed, wrapped)
    },
  },
  gitSettings: {
    readLocal: () => invoke(GitSettingsChannels.local),
    readPreferences: () => invoke(GitSettingsChannels.readPreferences),
    updatePreferences: (input) => invoke(GitSettingsChannels.preferences, input),
    updateLocalIdentity: (input) => invoke(GitSettingsChannels.localIdentity, input),
  },
  notificationSettings: {
    snapshot: () => invoke(NotificationSettingsChannels.snapshot),
    updateMode: (input) => invoke(NotificationSettingsChannels.updateMode, input),
    updateEvents: (input) => invoke(NotificationSettingsChannels.updateEvents, input),
    test: () => invoke(NotificationSettingsChannels.test),
    openSystemSettings: () => invoke(NotificationSettingsChannels.openSystemSettings),
  },
  personalizationManagement: {
    openRule: (input) => invoke(PersonalizationManagementChannels.openRule, input),
    openDirectory: (input) => invoke(PersonalizationManagementChannels.openDirectory, input),
  },
  configurationSettings: {
    saveFile: (value) => invoke(ConfigurationSettingsChannels.saveFile, value),
    readFile: () => invoke(ConfigurationSettingsChannels.readFile),
  },
  maintenance: {
    dataRootInfo: () => invoke(MaintenanceSettingsChannels.dataRootInfo),
    inspectDataRoot: (target) => invoke(MaintenanceSettingsChannels.inspectDataRoot, target),
    migrateDataRoot: (target) => invoke(MaintenanceSettingsChannels.migrateDataRoot, target),
    recoverDataRoot: (journal) => invoke(MaintenanceSettingsChannels.recoverDataRoot, journal),
    exportUsage: (input) => invoke(MaintenanceSettingsChannels.exportUsage, input),
    openDirectory: () => invoke(MaintenanceSettingsChannels.openDirectory),
    chooseDirectory: () => invoke(MaintenanceSettingsChannels.chooseDirectory),
    backup: (input, connectionId) => invoke(MaintenanceSettingsChannels.backup, input, connectionId),
    verifyBackup: (source, connectionId) => invoke(MaintenanceSettingsChannels.verifyBackup, source, connectionId),
    restore: (input, connectionId) => invoke(MaintenanceSettingsChannels.restore, input, connectionId),
    diagnosticHost: () => invoke(MaintenanceSettingsChannels.diagnosticHost),
    exportDiagnostics: (input) => invoke(MaintenanceSettingsChannels.exportDiagnostics, input),
    reconnect: () => invoke(MaintenanceSettingsChannels.reconnect),
    restart: (connectionId) => invoke(MaintenanceSettingsChannels.restart, connectionId),
  },
  permissionSettings: {
    browserSnapshot: () => invoke(IpcChannels.browserPermissionSettings),
    revokeBrowser: (input) => invoke(IpcChannels.browserRevokeApproval, input),
  },
  daemonAutoStart: {
    snapshot: () => invoke(IpcChannels.daemonAutoStartSnapshot),
    enable: () => invoke(IpcChannels.daemonAutoStartEnable),
    disable: () => invoke(IpcChannels.daemonAutoStartDisable),
    dismissOnboarding: () => invoke(IpcChannels.daemonAutoStartDismissOnboarding),
  },
  plugins: {
    loadIcon: (input: IpcInvokeMap[typeof IpcChannels.pluginLoadIcon]["args"][0]) =>
      invoke(IpcChannels.pluginLoadIcon, input),
  },
  computer: {
    isAvailable: async () => (await invoke(IpcChannels.computerAvailability)) === "ready",
    getSettings: () => invoke(IpcChannels.computerSettingsGet),
    updateSettings: (update) => invoke(IpcChannels.computerSettingsUpdate, update),
    onInteraction: (handler: (event: DesktopComputerInteractionEvent) => void) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        update: DesktopComputerInteractionEvent
      ) => handler(update)
      ipcRenderer.on(IpcEvents.computerInteraction, receive)
      return () => {
        ipcRenderer.removeListener(IpcEvents.computerInteraction, receive)
      }
    },
    reply: (input: DesktopComputerInteractionReply) => invoke(IpcChannels.computerReply, input),
    getActivity: (sessionId: string) => invoke(IpcChannels.computerActivityGet, sessionId),
    shareWindow: () => invoke(IpcChannels.computerShareWindow),
    onActivity: (handler: (update: DesktopComputerActivityUpdate) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, update: DesktopComputerActivityUpdate) =>
        handler(update)
      ipcRenderer.on(IpcEvents.computerActivity, receive)
      return () => {
        ipcRenderer.removeListener(IpcEvents.computerActivity, receive)
      }
    },
    control: (input: DesktopComputerControl) => invoke(IpcChannels.computerControl, input),
    listAppGrants: () => invoke(IpcChannels.computerListAppGrants),
    revokeAppGrant: (id: string) => invoke(IpcChannels.computerRevokeAppGrant, id),
  },
  sessions: {
    connect: () => invoke(IpcChannels.sessionConnect),
    hostInfo: () => invoke(IpcChannels.sessionHostInfo),
    localProjectAvailability: (paths: string[]) => invoke(IpcChannels.sessionLocalProjectAvailability, paths),
    daemonStatus: () => invoke(IpcChannels.sessionDaemonStatus),
    chooseProject: () => invoke(IpcChannels.sessionChooseProject),
    readLocalProjectDirectory: (path: string) =>
      invoke(IpcChannels.sessionReadLocalProjectDirectory, path),
    bindHostSession: (sessionId: string) => invoke(IpcChannels.sessionBindHost, sessionId),
    bindHostAgent: (input: IpcInvokeMap[typeof IpcChannels.sessionBindHostAgent]["args"][0]) =>
      invoke(IpcChannels.sessionBindHostAgent, input),
    unbindHostAgent: (bindingId: string) => invoke(IpcChannels.sessionUnbindHostAgent, bindingId),
    unbindHostSession: () => invoke(IpcChannels.sessionUnbindHost),
    sendPrompt: (input: IpcInvokeMap[typeof IpcChannels.sessionSendPrompt]["args"][0]) =>
      invoke(IpcChannels.sessionSendPrompt, input),
    cancelPendingComputerPrompt: (sessionId: string) => invoke(IpcChannels.sessionCancelPendingComputerPrompt, sessionId),
    replyComputerPermission: (input: IpcInvokeMap[typeof IpcChannels.sessionReplyComputerPermission]["args"][0]) =>
      invoke(IpcChannels.sessionReplyComputerPermission, input),
    onDaemonStatusChanged: (listener: (value: DesktopDaemonStatus) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: DesktopDaemonStatus): void =>
        listener(value)
      ipcRenderer.on(IpcEvents.sessionDaemonStatusChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionDaemonStatusChanged, wrapped)
    },
    onDataDirectoryChanged: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on(IpcEvents.sessionDataDirectoryChanged, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionDataDirectoryChanged, wrapped)
    },
    onConnectionClosed: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, connectionId: string) => listener(connectionId)
      ipcRenderer.on(IpcEvents.sessionConnectionClosed, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionConnectionClosed, wrapped)
    },
  },
} satisfies DesktopAPI
