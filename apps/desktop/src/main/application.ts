import { flushDesktopBusinessData } from "./features/business-data/window-flush"
import { isDataRootMigrationShutdown } from "./features/settings/data-root-settings-service"
import { app, BrowserWindow, Menu, session, dialog, powerMonitor } from "electron"
import { resolve } from "node:path"
import { installDocumentPreviewProtocol } from "./features/workspace/document-preview-protocol"
import { electronApp, optimizer, is } from "@electron-toolkit/utils"

import { createAppContext, type AppContext } from "./core/app-context"
import { IpcRegistry } from "./core/ipc/registry"
import { quitApp, setForceQuit } from "./core/services/lifecycle"
import { WindowManager } from "./core/services/window-manager"
import { installRendererProtocol } from "./core/services/renderer-origin"
import { allIpcContributions } from "./features"
import { createMainWindow, showMainWindow } from "./features/main-window/window"
import { createPetWindow } from "./features/pet/window"
import { desktopSessionService } from "./features/session/session-service"
import { desktopNoteService } from "./features/notes/note-service"
import { createTray, destroyTray } from "./features/tray/tray"
import { initializeNotificationActions } from "./features/tray/notification-actions"
import { openNotificationSession } from "./features/tray/notification-navigation"
import { startDesktopUpdater } from "./features/updater/start"
import icon from "../../resources/icon.png?asset"

import {
  installPluginAppDocumentProtocol,
  desktopPluginAppDocuments,
} from "./features/plugin-apps/document-protocol"
import { createDownloadCenter, type DownloadCenter } from "./features/downloads/download-center"
import { downloadIpc } from "./features/downloads/ipc"
import { createDesktopExtensions } from "./features/desktop-extensions/runtime"
import { desktopExtensionsIpc } from "./features/desktop-extensions/ipc"
import { DesktopPluginAppService } from "./features/plugin-apps/plugin-app-service"
import {
  setDesktopPluginAppService,
  getDesktopPluginAppService,
} from "./features/plugin-apps/service-runtime"

let ctx: AppContext | null = null
let ipcRegistry: IpcRegistry | null = null
let desktopExtensions: ReturnType<typeof createDesktopExtensions> | null = null
let downloads: DownloadCenter | undefined
let updaterRuntime: ReturnType<typeof startDesktopUpdater> | null = null

startDesktopApplication()

function startDesktopApplication(): void {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    process.exit(0)
  }

  app.whenReady().then(async () => {
    // Import before a renderer can start the daemon. A refused drain stays retryable from Notes.
    await desktopNoteService.initialize().catch((error) => {
      console.warn("[notes] 本地便签尚未准备好", error)
    })
    // The renderer reuses this connection attempt once its first route loads.
    void desktopSessionService.agentClient().catch(() => undefined)
    installDocumentPreviewProtocol(
      session.defaultSession,
      resolve(__dirname, "../document-preview")
    )
    installPluginAppDocumentProtocol(desktopPluginAppDocuments, session.defaultSession)
    electronApp.setAppUserModelId(is.dev ? "dev.vykor.desktop" : "app.vykor.desktop")
    app.setName("Vykor")
    if (is.dev) app.dock?.setIcon(icon)
    Menu.setApplicationMenu(null)

    app.on("browser-window-created", (_, window) => {
      optimizer.watchWindowShortcuts(window)
      window.webContents.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown" || input.key !== "F12") return
        if (input.control || input.meta || input.alt) return

        event.preventDefault()
        window.webContents.toggleDevTools()
      })
    })

    const windowManager = new WindowManager()
    ctx = createAppContext({
      mainDirname: __dirname,
      rendererUrl: is.dev ? process.env["ELECTRON_RENDERER_URL"] : undefined,
      iconPath: icon,
      windowManager,
      createMainWindow: () => createMainWindow(requireContext()),
    })
    installRendererProtocol(session.defaultSession, ctx.paths.indexHtml)
    desktopSessionService.sessionHostInfo()

    const pluginApps = new DesktopPluginAppService({
      documents: desktopPluginAppDocuments,
      getClient: () => desktopSessionService.agentClient(),
      getOwnerSessionToken: (id, sessionId) =>
        desktopSessionService.bindings.getOwnerSessionToken(id, sessionId),
    })
    setDesktopPluginAppService(pluginApps)
    desktopSessionService.connection.onInvalidated(() => pluginApps.invalidateConnection())
    desktopSessionService.subscriptions.onOwnerSnapshot((id, view) =>
      pluginApps.observeSession(id, view)
    )

    downloads = createDownloadCenter(resolve(app.getPath("userData"), "download-history.json"))
    desktopExtensions = createDesktopExtensions(ctx, downloads)
    ipcRegistry = new IpcRegistry(ctx)
    ipcRegistry.register(downloadIpc(downloads))
    ipcRegistry.register(desktopExtensionsIpc(desktopExtensions.serviceFor))
    const disconnectComputer = () => {
      void desktopSessionService.disconnectComputer()
    }
    powerMonitor.on("suspend", disconnectComputer)
    powerMonitor.on("resume", disconnectComputer)
    powerMonitor.on("lock-screen", disconnectComputer)
    powerMonitor.on("shutdown", () => {
      void desktopSessionService.closeComputerAdmission()
    })
    updaterRuntime = startDesktopUpdater(async () => {
      // quitAndInstall starts the installer before Electron sends before-quit.
      if (downloads && !(await downloads.confirmExit())) return "cancelled"
      if (!(await desktopSessionService.closeComputerAdmission())) return false
      downloads?.cancelAll()
      return true
    })
    for (const contribution of [...allIpcContributions, updaterRuntime.contribution]) {
      ipcRegistry.register(contribution)
    }

    const appContext = ctx
    initializeNotificationActions(
      () => desktopSessionService.agentClient(),
      (sessionId, libraryID) =>
        openNotificationSession(
          sessionId,
          libraryID,
          () => appContext.windowManager.getMain() ?? appContext.createMainWindow()
        )
    )

    const mainWindow = ctx.windowManager.getMain() ?? createMainWindow(ctx)
    createTray(ctx)
    createPetWindow(ctx)
    showMainWindow(mainWindow)
    updaterRuntime.service.startAfterWindowShown()
  })

  app.on("activate", () => {
    if (!ctx) return
    const appContext = requireContext()
    const mainWindow = appContext.windowManager.getMain() ?? createMainWindow(appContext)
    showMainWindow(mainWindow)
  })

  app.on("second-instance", () => {
    if (!ctx) return
    const appContext = requireContext()
    const mainWindow = appContext.windowManager.getMain() ?? createMainWindow(appContext)
    showMainWindow(mainWindow)
  })

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && BrowserWindow.getAllWindows().length === 0) {
      quitApp()
    }
  })

  // will-quit runs after renderer windows close; queued IPC still has its handler during teardown.
  app.once("will-quit", () => ipcRegistry?.dispose())
  let shutdown: Promise<void> | null = null
  let shutdownComplete = false
  app.on("before-quit", (event) => {
    if (shutdownComplete) return
    event.preventDefault()
    if (shutdown) return
    shutdown = (async () => {
      if (downloads && !(await downloads.confirmExit())) {
        setForceQuit(false)
        ctx?.windowManager.getMain()?.show()
        return
      }
      if (!(await desktopSessionService.closeComputerAdmission())) {
        updaterRuntime?.service.suppressAutoInstall()
        dialog.showErrorBox(
          "电脑操作已停止",
          "无法确认自动键鼠已释放。请检查键鼠状态后再打开 Desktop。"
        )
      }
      if (!isDataRootMigrationShutdown()) await flushDesktopBusinessData()
      await desktopNoteService.close()
      await downloads?.close()
      desktopExtensions?.dispose()
      await getDesktopPluginAppService()?.dispose()
      desktopPluginAppDocuments.clear()
      updaterRuntime?.service.dispose()
      updaterRuntime = null
      await desktopSessionService.dispose()
      destroyTray()
      shutdownComplete = true
      setForceQuit(true)
      app.quit()
    })()
      .catch(() => {
        setForceQuit(false)
        ctx?.windowManager.getMain()?.show()
        dialog.showErrorBox("未能退出", "业务草稿未能保存。请保留当前窗口，重试保存后再退出。")
      })
      .finally(() => {
        shutdown = null
      })
  })
}

function requireContext(): AppContext {
  if (!ctx) throw new Error("AppContext is not initialized")
  return ctx
}
