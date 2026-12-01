import { BusinessDataChannels, type BusinessDataKey } from "../shared/business-data-types"
import { ipcRenderer, webUtils } from "electron"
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
import { RuntimeSettingsChannels } from "../shared/runtime-settings-types"
import { NotificationSettingsChannels } from "../shared/notification-settings-types"
import { PersonalizationManagementChannels } from "../shared/personalization-management-types"
import { ConfigurationSettingsChannels } from "../shared/configuration-settings-types"
import { ProviderDefaultsChannels } from "../shared/provider-defaults-types"

import {
  IpcChannels,
  IpcEvents,
  type IpcChannel,
  type IpcInvokeMap,
  type TrayNotificationOptions,
} from "../shared/ipc-channels"
import type { DesktopTerminalEvent } from "../shared/terminal-types"
import type {
  DesktopAuxSessionUpdate,
  DesktopDaemonStatus,
  DesktopSessionUpdate,
} from "../shared/session-types"
import type { DesktopAPI } from "../shared/desktop-api-contract"
import {
  DesktopExtensionChannels as ext,
  DesktopExtensionEvents,
  type DesktopExtensionSnapshot,
  type DesktopExtensionsAPI,
} from "../shared/desktop-extension-types"
import type { DesktopAttachmentUploadEvent } from "../shared/attachment-types"
import type { DesktopUpdateState } from "../shared/update-types"
import type { DesktopActivityUpdate } from "../shared/activity-types"
import {
  parseWindowMaterialArguments,
  type DesktopWindowMaterialPreference,
  type DesktopWindowMaterialState,
} from "../shared/window-material-types"

const invoke = <C extends IpcChannel>(
  channel: C,
  ...args: IpcInvokeMap[C]["args"]
): Promise<IpcInvokeMap[C]["result"]> => ipcRenderer.invoke(channel, ...args)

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
    classifySessions: (ids: string[]) => invoke(BusinessDataChannels.classifySessions, ids),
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
  workflows: {
    read: (input: IpcInvokeMap[typeof IpcChannels.workflowRead]["args"][0]) =>
      invoke(IpcChannels.workflowRead, input),
    cancel: (input: IpcInvokeMap[typeof IpcChannels.workflowCancel]["args"][0]) =>
      invoke(IpcChannels.workflowCancel, input),
  },
  desktopExtensions: {
    snapshot: () => invoke(ext.snapshot),
    savePreference: (input) => invoke(ext.savePreference, input),
    importStartVisual: (input) => invoke(ext.importStartVisual, input),
    image: (input) => invoke(ext.image, input),
    localImage: (input) => invoke(ext.localImage, input),
    setSessionRoute: (input) => invoke(ext.setSessionRoute, input),
    setFrameVisible: (input) => invoke(ext.setFrameVisible, input),
    actionTarget: (input) => invoke(ext.actionTarget, input),
    mountComponent: (input) => invoke(ext.mountComponent, input),
    componentInsert: (input) => invoke(ext.componentInsert, input),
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
      const handle = (_event: Electron.IpcRendererEvent, snapshot: DesktopExtensionSnapshot) =>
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

    catalog: (input: IpcInvokeMap[typeof IpcChannels.pluginAppsCatalog]["args"][0]) =>
      invoke(IpcChannels.pluginAppsCatalog, input),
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
  activity: {
    open: () => invoke(IpcChannels.activityOpen),
    onUpdated: (listener: (update: DesktopActivityUpdate) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, update: DesktopActivityUpdate): void =>
        listener(update)
      ipcRenderer.on(IpcEvents.activityUpdated, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.activityUpdated, wrapped)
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
    onOpenRequest: (listener: () => void): (() => void) => {
      const wrapped = (): void => listener()
      ipcRenderer.on(IpcEvents.browserOpenRequest, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.browserOpenRequest, wrapped)
    },
  },
  tray: {
    flash: () => invoke(IpcChannels.trayFlash),
    stopFlash: () => invoke(IpcChannels.trayStopFlash),
    notify: (options: TrayNotificationOptions) => invoke(IpcChannels.trayNotify, options),
    onNotificationClick: (listener: (sessionId: string) => void): (() => void) => {
      let active = true
      const wrapped = (_event: Electron.IpcRendererEvent, sessionId: string): void => {
        if (active && typeof sessionId === "string" && sessionId) listener(sessionId)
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
  attachments: {
    pickFiles: () => invoke(IpcChannels.attachmentPickFiles),
    pickImages: () => invoke(IpcChannels.attachmentPickImages),
    stageDroppedFiles: (files: readonly File[]) =>
      invoke(
        IpcChannels.attachmentStageDropped,
        files
          .map((file) => {
            try {
              return webUtils.getPathForFile(file)
            } catch {
              return ""
            }
          })
          .filter((path): path is string => Boolean(path))
      ),
    uploadClipboardImage: (
      input: IpcInvokeMap[typeof IpcChannels.attachmentUploadMemory]["args"][0]
    ) => invoke(IpcChannels.attachmentUploadMemory, input),
    startUpload: (input: IpcInvokeMap[typeof IpcChannels.attachmentStartUpload]["args"][0]) =>
      invoke(IpcChannels.attachmentStartUpload, input),
    cancelUpload: (input: IpcInvokeMap[typeof IpcChannels.attachmentCancelUpload]["args"][0]) =>
      invoke(IpcChannels.attachmentCancelUpload, input),
    retryUpload: (input: IpcInvokeMap[typeof IpcChannels.attachmentRetryUpload]["args"][0]) =>
      invoke(IpcChannels.attachmentRetryUpload, input),
    discardDraft: (input: IpcInvokeMap[typeof IpcChannels.attachmentDiscardDraft]["args"][0]) =>
      invoke(IpcChannels.attachmentDiscardDraft, input),
    deleteUnreferenced: (
      input: IpcInvokeMap[typeof IpcChannels.attachmentDeleteUnreferenced]["args"][0]
    ) => invoke(IpcChannels.attachmentDeleteUnreferenced, input),
    readPreview: (input: IpcInvokeMap[typeof IpcChannels.attachmentReadPreview]["args"][0]) =>
      invoke(IpcChannels.attachmentReadPreview, input),
    readDocumentPreview: (
      input: IpcInvokeMap[typeof IpcChannels.attachmentReadDocumentPreview]["args"][0]
    ) => invoke(IpcChannels.attachmentReadDocumentPreview, input),
    open: (input: IpcInvokeMap[typeof IpcChannels.attachmentOpen]["args"][0]) =>
      invoke(IpcChannels.attachmentOpen, input),
    saveAs: (input: IpcInvokeMap[typeof IpcChannels.attachmentSaveAs]["args"][0]) =>
      invoke(IpcChannels.attachmentSaveAs, input),
    scanStorage: () => invoke(IpcChannels.attachmentStorageScan),
    repairStorage: () => invoke(IpcChannels.attachmentStorageRepair),
    gcStorage: () => invoke(IpcChannels.attachmentStorageGc),
    onUploadEvent: (listener: (event: DesktopAttachmentUploadEvent) => void): (() => void) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        value: DesktopAttachmentUploadEvent
      ): void => listener(value)
      ipcRenderer.on(IpcEvents.attachmentUploadEvent, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.attachmentUploadEvent, wrapped)
    },
  },
  terminal: {
    create: (input: IpcInvokeMap[typeof IpcChannels.terminalCreate]["args"][0]) =>
      invoke(IpcChannels.terminalCreate, input),
    write: (input: IpcInvokeMap[typeof IpcChannels.terminalWrite]["args"][0]) =>
      invoke(IpcChannels.terminalWrite, input),
    resize: (input: IpcInvokeMap[typeof IpcChannels.terminalResize]["args"][0]) =>
      invoke(IpcChannels.terminalResize, input),
    read: (input: IpcInvokeMap[typeof IpcChannels.terminalRead]["args"][0]) =>
      invoke(IpcChannels.terminalRead, input),
    kill: (terminalId: string) => invoke(IpcChannels.terminalKill, terminalId),
    list: () => invoke(IpcChannels.terminalList),
    listShells: () => invoke(IpcChannels.terminalListShells),
    onEvent: (listener: (event: DesktopTerminalEvent) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: DesktopTerminalEvent): void =>
        listener(value)
      ipcRenderer.on(IpcEvents.terminalData, wrapped)
      ipcRenderer.on(IpcEvents.terminalStatus, wrapped)
      ipcRenderer.on(IpcEvents.terminalExit, wrapped)
      ipcRenderer.on(IpcEvents.terminalError, wrapped)
      return () => {
        ipcRenderer.removeListener(IpcEvents.terminalData, wrapped)
        ipcRenderer.removeListener(IpcEvents.terminalStatus, wrapped)
        ipcRenderer.removeListener(IpcEvents.terminalExit, wrapped)
        ipcRenderer.removeListener(IpcEvents.terminalError, wrapped)
      }
    },
  },
  schedules: {
    status: () => invoke(IpcChannels.scheduleStatus),
    list: () => invoke(IpcChannels.scheduleList),
    create: (input: IpcInvokeMap[typeof IpcChannels.scheduleCreate]["args"][0]) =>
      invoke(IpcChannels.scheduleCreate, input),
    update: (id: string, input: IpcInvokeMap[typeof IpcChannels.scheduleUpdate]["args"][1]) =>
      invoke(IpcChannels.scheduleUpdate, id, input),
    remove: (id: string) => invoke(IpcChannels.scheduleRemove, id),
    runNow: (id: string) => invoke(IpcChannels.scheduleRunNow, id),
    listRuns: (input: IpcInvokeMap[typeof IpcChannels.scheduleListRuns]["args"][0]) =>
      invoke(IpcChannels.scheduleListRuns, input),
    setRunUnread: (id: string, unread: boolean) =>
      invoke(IpcChannels.scheduleSetRunUnread, id, unread),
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
  providers: {
    snapshot: (input?: { refresh?: boolean }) =>
      input ? invoke(IpcChannels.providerSnapshot, input) : invoke(IpcChannels.providerSnapshot),
    connect: (input: IpcInvokeMap[typeof IpcChannels.providerConnect]["args"][0]) =>
      invoke(IpcChannels.providerConnect, input),
    activate: (input: IpcInvokeMap[typeof IpcChannels.providerActivate]["args"][0]) =>
      invoke(IpcChannels.providerActivate, input),
    disconnect: (input: IpcInvokeMap[typeof IpcChannels.providerDisconnect]["args"][0]) =>
      invoke(IpcChannels.providerDisconnect, input),
    updateCatalogHeaders: (
      input: IpcInvokeMap[typeof IpcChannels.providerCatalogHeadersUpdate]["args"][0]
    ) => invoke(IpcChannels.providerCatalogHeadersUpdate, input),
    createCustom: (input: IpcInvokeMap[typeof IpcChannels.providerCustomCreate]["args"][0]) =>
      invoke(IpcChannels.providerCustomCreate, input),
    updateCustom: (input: IpcInvokeMap[typeof IpcChannels.providerCustomUpdate]["args"][0]) =>
      invoke(IpcChannels.providerCustomUpdate, input),
    removeCustom: (input: IpcInvokeMap[typeof IpcChannels.providerCustomRemove]["args"][0]) =>
      invoke(IpcChannels.providerCustomRemove, input),
  },
  mcp: {
    snapshot: () => invoke(IpcChannels.mcpSnapshot),
    getConfig: (input: IpcInvokeMap[typeof IpcChannels.mcpGetConfig]["args"][0]) =>
      invoke(IpcChannels.mcpGetConfig, input),
    exportConfig: () => invoke(IpcChannels.mcpExportConfig),
    add: (input: IpcInvokeMap[typeof IpcChannels.mcpAdd]["args"][0]) =>
      invoke(IpcChannels.mcpAdd, input),
    update: (input: IpcInvokeMap[typeof IpcChannels.mcpUpdate]["args"][0]) =>
      invoke(IpcChannels.mcpUpdate, input),
    remove: (input: IpcInvokeMap[typeof IpcChannels.mcpRemove]["args"][0]) =>
      invoke(IpcChannels.mcpRemove, input),
    setEnabled: (input: IpcInvokeMap[typeof IpcChannels.mcpSetEnabled]["args"][0]) =>
      invoke(IpcChannels.mcpSetEnabled, input),
    login: (input: IpcInvokeMap[typeof IpcChannels.mcpLogin]["args"][0]) =>
      invoke(IpcChannels.mcpLogin, input),
    loginStatus: (input: IpcInvokeMap[typeof IpcChannels.mcpLoginStatus]["args"][0]) =>
      invoke(IpcChannels.mcpLoginStatus, input),
    cancelLogin: (input: IpcInvokeMap[typeof IpcChannels.mcpCancelLogin]["args"][0]) =>
      invoke(IpcChannels.mcpCancelLogin, input),
    logout: (input: IpcInvokeMap[typeof IpcChannels.mcpLogout]["args"][0]) =>
      invoke(IpcChannels.mcpLogout, input),
  },
  connections: {
    snapshot: () => invoke(IpcChannels.connectionsSnapshot),
    runtimeStatus: () => invoke(IpcChannels.connectionsRuntimeStatus),
    connect: (input: IpcInvokeMap[typeof IpcChannels.connectionsFeishuConnect]["args"][0]) =>
      invoke(IpcChannels.connectionsFeishuConnect, input),
    patch: (input: IpcInvokeMap[typeof IpcChannels.connectionsFeishuPatch]["args"][0]) =>
      invoke(IpcChannels.connectionsFeishuPatch, input),
    remove: () => invoke(IpcChannels.connectionsFeishuRemove),
    allowAdd: (input: IpcInvokeMap[typeof IpcChannels.connectionsFeishuAllowAdd]["args"][0]) =>
      invoke(IpcChannels.connectionsFeishuAllowAdd, input),
    allowRemove: (key: string) => invoke(IpcChannels.connectionsFeishuAllowRemove, key),
    startRegistration: (
      input: IpcInvokeMap[typeof IpcChannels.connectionsFeishuRegistrationStart]["args"][0]
    ) => invoke(IpcChannels.connectionsFeishuRegistrationStart, input),
    registrationStatus: () => invoke(IpcChannels.connectionsFeishuRegistrationStatus),
    cancelRegistration: () => invoke(IpcChannels.connectionsFeishuRegistrationCancel),
    startRuntime: () => invoke(IpcChannels.connectionsRuntimeStart),
    stopRuntime: () => invoke(IpcChannels.connectionsRuntimeStop),
  },
  settings: {
    snapshot: () => invoke(IpcChannels.settingsSnapshot),
    updateCustomInstructions: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateCustomInstructions]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateCustomInstructions, input),
    updateMemorySettings: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateMemorySettings]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateMemorySettings, input),
    updateNotificationMode: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateNotificationMode]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateNotificationMode, input),
    updateNotificationSounds: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateNotificationSounds]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateNotificationSounds, input),
    updateAgentEnvironment: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateAgentEnvironment]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateAgentEnvironment, input),
    updateReasoningVisibility: (
      input: IpcInvokeMap[typeof IpcChannels.settingsUpdateReasoningVisibility]["args"][0]
    ) => invoke(IpcChannels.settingsUpdateReasoningVisibility, input),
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
    snapshot: (input) => invoke(GitSettingsChannels.snapshot, input),
    readPreferences: () => invoke(GitSettingsChannels.readPreferences),
    updatePreferences: (input) => invoke(GitSettingsChannels.preferences, input),
    updateIdentity: (input) => invoke(GitSettingsChannels.identity, input),
    cleanup: (input) => invoke(GitSettingsChannels.cleanup, input),
    markDisposable: (input) => invoke(GitSettingsChannels.markDisposable, input),
    chooseDirectory: () => invoke(GitSettingsChannels.chooseDirectory),
  },
  runtimeSettings: {
    snapshot: (input) => invoke(RuntimeSettingsChannels.snapshot, input),
    save: (input) => invoke(RuntimeSettingsChannels.save, input),
    check: (input) => invoke(RuntimeSettingsChannels.check, input),
    restart: (input) => invoke(RuntimeSettingsChannels.restart, input),
  },
  notificationSettings: {
    snapshot: () => invoke(NotificationSettingsChannels.snapshot),
    updateMode: (input) => invoke(NotificationSettingsChannels.updateMode, input),
    updateEvents: (input) => invoke(NotificationSettingsChannels.updateEvents, input),
    test: () => invoke(NotificationSettingsChannels.test),
    openSystemSettings: () => invoke(NotificationSettingsChannels.openSystemSettings),
    resolveSession: (sessionId) => invoke(NotificationSettingsChannels.resolveSession, sessionId),
  },
  personalizationManagement: {
    snapshot: (input) => invoke(PersonalizationManagementChannels.snapshot, input),
    updateConfiguration: (input) =>
      invoke(PersonalizationManagementChannels.updateConfiguration, input),
    updateEntry: (input) => invoke(PersonalizationManagementChannels.updateEntry, input),
    removeEntry: (input) => invoke(PersonalizationManagementChannels.removeEntry, input),
    clearEntries: (input) => invoke(PersonalizationManagementChannels.clearEntries, input),
    openRule: (input) => invoke(PersonalizationManagementChannels.openRule, input),
    openDirectory: (input) => invoke(PersonalizationManagementChannels.openDirectory, input),
  },
  configurationSettings: {
    limits: () => invoke(ConfigurationSettingsChannels.limits),
    updateLimits: (input) => invoke(ConfigurationSettingsChannels.updateLimits, input),
    review: () => invoke(ConfigurationSettingsChannels.review),
    updateReview: (input) => invoke(ConfigurationSettingsChannels.updateReview, input),
    exportFile: (categories) => invoke(ConfigurationSettingsChannels.exportFile, categories),
    previewImport: () => invoke(ConfigurationSettingsChannels.previewImport),
    applyImport: (input) => invoke(ConfigurationSettingsChannels.applyImport, input),
  },
  providerDefaults: {
    snapshot: () => invoke(ProviderDefaultsChannels.snapshot),
    updateEffort: (input) => invoke(ProviderDefaultsChannels.updateEffort, input),
    test: (input) => invoke(ProviderDefaultsChannels.test, input),
  },
  maintenance: {
    dataRootInfo: () => invoke(MaintenanceSettingsChannels.dataRootInfo),
    inspectDataRoot: (target) => invoke(MaintenanceSettingsChannels.inspectDataRoot, target),
    migrateDataRoot: (target) => invoke(MaintenanceSettingsChannels.migrateDataRoot, target),
    recoverDataRoot: (journal) => invoke(MaintenanceSettingsChannels.recoverDataRoot, journal),
    usage: (filter) => invoke(MaintenanceSettingsChannels.usage, filter),
    price: (price) => invoke(MaintenanceSettingsChannels.price, price),
    budget: (budget) => invoke(MaintenanceSettingsChannels.budget, budget),
    exportUsage: (filter, format) =>
      invoke(MaintenanceSettingsChannels.exportUsage, filter, format),
    storage: () => invoke(MaintenanceSettingsChannels.storage),
    openDirectory: () => invoke(MaintenanceSettingsChannels.openDirectory),
    chooseDirectory: () => invoke(MaintenanceSettingsChannels.chooseDirectory),
    backup: (input) => invoke(MaintenanceSettingsChannels.backup, input),
    verifyBackup: (source) => invoke(MaintenanceSettingsChannels.verifyBackup, source),
    restore: (input) => invoke(MaintenanceSettingsChannels.restore, input),
    switchData: (directory) => invoke(MaintenanceSettingsChannels.switchData, directory),
    diagnose: (input) => invoke(MaintenanceSettingsChannels.diagnose, input),
    cancelDiagnosis: (input) => invoke(MaintenanceSettingsChannels.cancelDiagnosis, input),
    exportDiagnostics: (filter, kind) =>
      invoke(MaintenanceSettingsChannels.exportDiagnostics, filter, kind),
    reconnect: () => invoke(MaintenanceSettingsChannels.reconnect),
    restart: () => invoke(MaintenanceSettingsChannels.restart),
    cleanupPreview: (input) => invoke(MaintenanceSettingsChannels.cleanupPreview, input),
    cleanupExecute: (input) => invoke(MaintenanceSettingsChannels.cleanupExecute, input),
    cleanupAudits: () => invoke(MaintenanceSettingsChannels.cleanupAudits),
    diagnosticDetails: () => invoke(MaintenanceSettingsChannels.diagnosticDetails),
    updateDiagnosticDetails: (minutes) =>
      invoke(MaintenanceSettingsChannels.updateDiagnosticDetails, minutes),
    storagePolicy: () => invoke(MaintenanceSettingsChannels.storagePolicy),
    updateStoragePolicy: (input) => invoke(MaintenanceSettingsChannels.updateStoragePolicy, input),
  },
  permissionSettings: {
    snapshot: () => invoke(IpcChannels.permissionSettingsSnapshot),
    update: (input: IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdate]["args"][0]) =>
      invoke(IpcChannels.permissionSettingsUpdate, input),
    updateIsolation: (
      input: IpcInvokeMap[typeof IpcChannels.permissionSettingsUpdateIsolation]["args"][0]
    ) => invoke(IpcChannels.permissionSettingsUpdateIsolation, input),
    check: (input: IpcInvokeMap[typeof IpcChannels.permissionSettingsCheck]["args"][0]) =>
      invoke(IpcChannels.permissionSettingsCheck, input),
    revoke: (input: IpcInvokeMap[typeof IpcChannels.permissionSettingsRevoke]["args"][0]) =>
      invoke(IpcChannels.permissionSettingsRevoke, input),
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
    snapshot: (input: IpcInvokeMap[typeof IpcChannels.pluginSnapshot]["args"][0]) =>
      invoke(IpcChannels.pluginSnapshot, input),
    enable: (input: IpcInvokeMap[typeof IpcChannels.pluginEnable]["args"][0]) =>
      invoke(IpcChannels.pluginEnable, input),
    disable: (input: IpcInvokeMap[typeof IpcChannels.pluginDisable]["args"][0]) =>
      invoke(IpcChannels.pluginDisable, input),
    uninstall: (input: IpcInvokeMap[typeof IpcChannels.pluginUninstall]["args"][0]) =>
      invoke(IpcChannels.pluginUninstall, input),
    reload: (input: IpcInvokeMap[typeof IpcChannels.pluginReload]["args"][0]) =>
      invoke(IpcChannels.pluginReload, input),
    importArchive: (input: IpcInvokeMap[typeof IpcChannels.pluginImportArchive]["args"][0]) =>
      invoke(IpcChannels.pluginImportArchive, input),
    confirmArchive: (input: IpcInvokeMap[typeof IpcChannels.pluginConfirmArchive]["args"][0]) =>
      invoke(IpcChannels.pluginConfirmArchive, input),
    cancelArchive: (input: IpcInvokeMap[typeof IpcChannels.pluginCancelArchive]["args"][0]) =>
      invoke(IpcChannels.pluginCancelArchive, input),
    marketplaceCatalog: (input: IpcInvokeMap[typeof IpcChannels.marketplaceCatalog]["args"][0]) =>
      invoke(IpcChannels.marketplaceCatalog, input),
    marketplaceSources: (input: IpcInvokeMap[typeof IpcChannels.marketplaceSources]["args"][0]) =>
      invoke(IpcChannels.marketplaceSources, input),
    marketplaceAddSource: (
      input: IpcInvokeMap[typeof IpcChannels.marketplaceAddSource]["args"][0]
    ) => invoke(IpcChannels.marketplaceAddSource, input),
    marketplaceSetSourceEnabled: (
      input: IpcInvokeMap[typeof IpcChannels.marketplaceSetSourceEnabled]["args"][0]
    ) => invoke(IpcChannels.marketplaceSetSourceEnabled, input),
    marketplaceRemoveSource: (
      input: IpcInvokeMap[typeof IpcChannels.marketplaceRemoveSource]["args"][0]
    ) => invoke(IpcChannels.marketplaceRemoveSource, input),
    marketplacePreview: (input: IpcInvokeMap[typeof IpcChannels.marketplacePreview]["args"][0]) =>
      invoke(IpcChannels.marketplacePreview, input),
    marketplaceConfirm: (input: IpcInvokeMap[typeof IpcChannels.marketplaceConfirm]["args"][0]) =>
      invoke(IpcChannels.marketplaceConfirm, input),
    marketplaceCancel: (input: IpcInvokeMap[typeof IpcChannels.marketplaceCancel]["args"][0]) =>
      invoke(IpcChannels.marketplaceCancel, input),
    marketplaceOperation: (
      input: IpcInvokeMap[typeof IpcChannels.marketplaceOperation]["args"][0]
    ) => invoke(IpcChannels.marketplaceOperation, input),
    importGit: (input: IpcInvokeMap[typeof IpcChannels.pluginImportGit]["args"][0]) =>
      invoke(IpcChannels.pluginImportGit, input),
    confirmGit: (input: IpcInvokeMap[typeof IpcChannels.pluginConfirmGit]["args"][0]) =>
      invoke(IpcChannels.pluginConfirmGit, input),
    cancelGit: (input: IpcInvokeMap[typeof IpcChannels.pluginCancelGit]["args"][0]) =>
      invoke(IpcChannels.pluginCancelGit, input),
  },
  skills: {
    marketplace: () => invoke(IpcChannels.skillMarketplace),
    installMarketplace: (
      input: IpcInvokeMap[typeof IpcChannels.skillMarketplaceInstall]["args"][0]
    ) => invoke(IpcChannels.skillMarketplaceInstall, input),
    snapshot: (input: IpcInvokeMap[typeof IpcChannels.skillSnapshot]["args"][0]) =>
      invoke(IpcChannels.skillSnapshot, input),
    remove: (input: IpcInvokeMap[typeof IpcChannels.skillRemove]["args"][0]) =>
      invoke(IpcChannels.skillRemove, input),
  },
  computer: {
    isAvailable: async () => (await invoke(IpcChannels.computerAvailability)) === "ready",
    getAvailability: () => invoke(IpcChannels.computerAvailability),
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
    readAgentActivity: (input: IpcInvokeMap[typeof IpcChannels.sessionAgentActivity]["args"][0]) =>
      invoke(IpcChannels.sessionAgentActivity, input),
    bootstrap: () => invoke(IpcChannels.sessionBootstrap),
    readAccess: (renew?: boolean) => invoke(IpcChannels.sessionReadAccess, renew),
    hostInfo: () => invoke(IpcChannels.sessionHostInfo),
    localProjectAvailability: (paths: string[]) => invoke(IpcChannels.sessionLocalProjectAvailability, paths),
    legacyRendererStorage: () => invoke(IpcChannels.sessionLegacyRendererStorage),
    daemonStatus: () => invoke(IpcChannels.sessionDaemonStatus),
    chooseProject: () => invoke(IpcChannels.sessionChooseProject),
    readLocalProjectDirectory: (path: string) =>
      invoke(IpcChannels.sessionReadLocalProjectDirectory, path),
    inspectProject: (path: string) => invoke(IpcChannels.sessionInspectProject, path),
    listCommands: (cwd: string) => invoke(IpcChannels.sessionListCommands, cwd),
    getComposerCatalog: (cwd: string, sessionId?: string) =>
      invoke(IpcChannels.sessionGetComposerCatalog, cwd, sessionId),
    compact: (input: IpcInvokeMap[typeof IpcChannels.sessionCompact]["args"][0]) =>
      invoke(IpcChannels.sessionCompact, input),
    getGoal: (input: IpcInvokeMap[typeof IpcChannels.sessionGoalGet]["args"][0]) =>
      invoke(IpcChannels.sessionGoalGet, input),
    getMessagePart: (input: IpcInvokeMap[typeof IpcChannels.sessionMessagePartGet]["args"][0]) =>
      invoke(IpcChannels.sessionMessagePartGet, input),
    readToolImagePreview: (
      input: IpcInvokeMap[typeof IpcChannels.sessionToolImagePreview]["args"][0]
    ) => invoke(IpcChannels.sessionToolImagePreview, input),
    createGoal: (input: IpcInvokeMap[typeof IpcChannels.sessionGoalCreate]["args"][0]) =>
      invoke(IpcChannels.sessionGoalCreate, input),
    updateGoal: (input: IpcInvokeMap[typeof IpcChannels.sessionGoalUpdate]["args"][0]) =>
      invoke(IpcChannels.sessionGoalUpdate, input),
    goalAction: (input: IpcInvokeMap[typeof IpcChannels.sessionGoalAction]["args"][0]) =>
      invoke(IpcChannels.sessionGoalAction, input),
    renameProject: (input: IpcInvokeMap[typeof IpcChannels.projectRename]["args"][0]) =>
      invoke(IpcChannels.projectRename, input),
    setProjectPinned: (input: IpcInvokeMap[typeof IpcChannels.projectSetPinned]["args"][0]) =>
      invoke(IpcChannels.projectSetPinned, input),
    setProjectDefaultShell: (
      input: IpcInvokeMap[typeof IpcChannels.projectSetDefaultShell]["args"][0]
    ) => invoke(IpcChannels.projectSetDefaultShell, input),
    removeProject: (path: string) => invoke(IpcChannels.projectRemove, path),
    rebindProject: (projectId: string) => invoke(IpcChannels.projectRebind, projectId),
    checkoutBranch: (input: IpcInvokeMap[typeof IpcChannels.projectCheckoutBranch]["args"][0]) =>
      invoke(IpcChannels.projectCheckoutBranch, input),
    createBranch: (input: IpcInvokeMap[typeof IpcChannels.projectCreateBranch]["args"][0]) =>
      invoke(IpcChannels.projectCreateBranch, input),
    create: (input: IpcInvokeMap[typeof IpcChannels.sessionCreate]["args"][0]) =>
      invoke(IpcChannels.sessionCreate, input),
    bindHostSession: (sessionId: string) => invoke(IpcChannels.sessionBindHost, sessionId),
    openTemporary: (sessionId: string) => invoke(IpcChannels.sessionOpenTemporary, sessionId),
    openAux: (input: IpcInvokeMap[typeof IpcChannels.sessionAuxOpen]["args"][0]) =>
      invoke(IpcChannels.sessionAuxOpen, input),
    closeAux: (input: IpcInvokeMap[typeof IpcChannels.sessionAuxClose]["args"][0]) =>
      invoke(IpcChannels.sessionAuxClose, input),
    acknowledgeUpdate: (ack: IpcInvokeMap[typeof IpcChannels.sessionUpdateAck]["args"][0]) =>
      invoke(IpcChannels.sessionUpdateAck, ack),
    requestUpdateResync: (
      request: IpcInvokeMap[typeof IpcChannels.sessionUpdateResync]["args"][0]
    ) => invoke(IpcChannels.sessionUpdateResync, request),
    fork: (input: IpcInvokeMap[typeof IpcChannels.sessionFork]["args"][0]) =>
      invoke(IpcChannels.sessionFork, input),
    unbindHostSession: () => invoke(IpcChannels.sessionUnbindHost),
    sendPrompt: (input: IpcInvokeMap[typeof IpcChannels.sessionSendPrompt]["args"][0]) =>
      invoke(IpcChannels.sessionSendPrompt, input),
    checkPromptAccepted: (
      input: IpcInvokeMap[typeof IpcChannels.sessionCheckPromptAccepted]["args"][0]
    ) => invoke(IpcChannels.sessionCheckPromptAccepted, input),
    editLatestPrompt: (
      input: IpcInvokeMap[typeof IpcChannels.sessionEditLatestPrompt]["args"][0]
    ) => invoke(IpcChannels.sessionEditLatestPrompt, input),
    promoteQueuedPrompt: (
      input: IpcInvokeMap[typeof IpcChannels.sessionPromoteQueuedPrompt]["args"][0]
    ) => invoke(IpcChannels.sessionPromoteQueuedPrompt, input),
    cancelQueuedPrompt: (
      input: IpcInvokeMap[typeof IpcChannels.sessionCancelQueuedPrompt]["args"][0]
    ) => invoke(IpcChannels.sessionCancelQueuedPrompt, input),
    interrupt: (input: IpcInvokeMap[typeof IpcChannels.sessionInterrupt]["args"][0]) =>
      invoke(IpcChannels.sessionInterrupt, input),
    replyPermission: (input: IpcInvokeMap[typeof IpcChannels.sessionReplyPermission]["args"][0]) =>
      invoke(IpcChannels.sessionReplyPermission, input),
    setDefaultModel: (input: IpcInvokeMap[typeof IpcChannels.sessionSetDefaultModel]["args"][0]) =>
      invoke(IpcChannels.sessionSetDefaultModel, input),
    setDefaultPermissionMode: (
      input: IpcInvokeMap[typeof IpcChannels.sessionSetDefaultPermissionMode]["args"][0]
    ) => invoke(IpcChannels.sessionSetDefaultPermissionMode, input),
    updateModel: (input: IpcInvokeMap[typeof IpcChannels.sessionUpdateModel]["args"][0]) =>
      invoke(IpcChannels.sessionUpdateModel, input),
    updatePermissionMode: (
      input: IpcInvokeMap[typeof IpcChannels.sessionUpdatePermissionMode]["args"][0]
    ) => invoke(IpcChannels.sessionUpdatePermissionMode, input),
    updateEffort: (input: IpcInvokeMap[typeof IpcChannels.sessionUpdateEffort]["args"][0]) =>
      invoke(IpcChannels.sessionUpdateEffort, input),
    updatePluginSelection: (
      input: IpcInvokeMap[typeof IpcChannels.sessionUpdatePluginSelection]["args"][0]
    ) => invoke(IpcChannels.sessionUpdatePluginSelection, input),
    getContextUsage: (input: IpcInvokeMap[typeof IpcChannels.sessionGetContextUsage]["args"][0]) =>
      invoke(IpcChannels.sessionGetContextUsage, input),
    rename: (input: IpcInvokeMap[typeof IpcChannels.sessionRename]["args"][0]) =>
      invoke(IpcChannels.sessionRename, input),
    setPinned: (input: IpcInvokeMap[typeof IpcChannels.sessionSetPinned]["args"][0]) =>
      invoke(IpcChannels.sessionSetPinned, input),
    archive: (sessionId: string) => invoke(IpcChannels.sessionArchive, sessionId),
    delete: (sessionId: string) => invoke(IpcChannels.sessionDelete, sessionId),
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
    onDaemonRestarted: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on(IpcEvents.sessionDaemonRestarted, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionDaemonRestarted, wrapped)
    },
    onUpdated: (listener: (value: DesktopSessionUpdate) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: DesktopSessionUpdate): void =>
        listener(value)
      ipcRenderer.on(IpcEvents.sessionUpdated, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionUpdated, wrapped)
    },
    onAuxUpdated: (listener: (value: DesktopAuxSessionUpdate) => void): (() => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: DesktopAuxSessionUpdate): void =>
        listener(value)
      ipcRenderer.on(IpcEvents.sessionAuxUpdated, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionAuxUpdated, wrapped)
    },
    onImageAccessRevoked: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, sessionId: string): void =>
        listener(sessionId)
      ipcRenderer.on(IpcEvents.sessionImageAccessRevoked, wrapped)
      return () => ipcRenderer.removeListener(IpcEvents.sessionImageAccessRevoked, wrapped)
    },
  },
} satisfies DesktopAPI
