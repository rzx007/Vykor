import { app, BrowserWindow, dialog } from "electron"
import { join } from "node:path"
import { getDataRoot, resolveUserDataPaths } from "@vykor/host-config/paths"
import { DesktopExtensionEvents } from "../../../shared/desktop-extension-types"
import type { AppContext } from "../../core/app-context"
import { desktopSessionService } from "../session/session-service"
import { desktopExtensionDocuments } from "../plugin-apps/document-protocol"
import { requireDesktopPluginAppService } from "../plugin-apps/service-runtime"
import { desktopPluginService } from "../plugin/plugin-service"
import { DesktopExtensionService } from "./service"
import { ExtensionPreferences } from "./preferences"

export function createDesktopExtensions(ctx: AppContext) {
  const service = new DesktopExtensionService({
    preferences: new ExtensionPreferences(join(app.getPath("userData"), "desktop-extensions")),
    defaultStorePath: resolveUserDataPaths(getDataRoot()).sessionsDatabasePath,
    documents: desktopExtensionDocuments,
    primarySession: (id) => desktopSessionService.subscriptions.primaryExtensionSession(id),
    onSessionUpdate: (listener) =>
      desktopSessionService.subscriptions.onPrimaryExtensionUpdate(listener),
    sessionChanged(owner, bindingId) {
      const contents = ctx.windowManager.getMain()?.webContents
      if (contents?.id === owner && !contents.isDestroyed())
        contents.send(DesktopExtensionEvents.sessionChanged, { bindingId })
    },
    componentRevoked(owner, bindingId) {
      const contents = ctx.windowManager.getMain()?.webContents
      if (contents?.id === owner && !contents.isDestroyed())
        contents.send(DesktopExtensionEvents.revoked, { bindingId })
    },
    ownerEpoch: (id) => requireDesktopPluginAppService().ownerEpoch(id),
    liveFrames: (id) => {
      const contents = ctx.windowManager.getMain()?.webContents
      return contents?.id === id && !contents.isDestroyed()
        ? contents.mainFrame.framesInSubtree.map((frame) => frame.frameTreeNodeId)
        : []
    },
    async getConnection() {
      const client = await desktopSessionService.agentClient()
      const storePath = desktopSessionService.connection.connectedStorePath?.(client)
      if (!storePath) throw new Error("桌面扩展无法核对当前数据位置。")
      const resources = await desktopPluginService.desktopResources(client)
      return {
        client,
        storePath,
        resources,
        getMessagePart: (sessionId, messageId, partId, signal) =>
          client.sessions.getMessagePart(sessionId, messageId, partId, { signal }),
      }
    },
    chooseFile: async (owner) => {
      const win = ctx.windowManager.getMain()
      if (!win || win.webContents.id !== owner)
        throw new Error("desktop_extension_owner_unavailable")
      const selection = await dialog.showOpenDialog(win, {
        title: "导入起始页图片",
        properties: ["openFile"],
        filters: [{ name: "PNG、WebP 或 GIF 图片", extensions: ["png", "webp", "gif"] }],
      })
      return selection.canceled ? null : (selection.filePaths[0] ?? null)
    },
    changed(snapshot) {
      const contents = ctx.windowManager.getMain()?.webContents
      if (contents && !contents.isDestroyed()) contents.send(DesktopExtensionEvents.changed, snapshot)
    },
  })
  const stopInvalidation = desktopSessionService.onDaemonInvalidated(() =>
    service.invalidateConnection()
  )
  const stopCatalog = desktopSessionService.activitySubscriptions.onDesktopCatalog(
    (owner, client, revision) => service.observeCatalog(owner, client, revision)
  )
  const onWindowCreated = (_event: Electron.Event, window: BrowserWindow) => {
    const contents = window.webContents,
      owner = contents.id
    contents.on("did-start-navigation", (_event, _url, inPlace, main) => {
      if (main && !inPlace) service.releaseOwner(owner)
    })
    contents.once("destroyed", () => service.releaseOwner(owner))
  }
  app.on("browser-window-created", onWindowCreated)
  return {
    service,
    dispose() {
      stopInvalidation()
      stopCatalog()
      app.off("browser-window-created", onWindowCreated)
      service.dispose()
    },
  }
}
