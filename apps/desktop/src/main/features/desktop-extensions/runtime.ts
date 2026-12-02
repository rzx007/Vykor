import { app, BrowserWindow, dialog } from "electron"
import { join } from "node:path"
import { VykorApiError } from "@rzx/client"
import { getDataRoot, resolveUserDataPaths } from "@vykor/host-config/paths"
import { DesktopExtensionEvents } from "../../../shared/desktop-extension-types"
import type { AppContext } from "../../core/app-context"
import { desktopSessionService } from "../session/session-service"
import { pumpSubscription } from "../session/session-subscription-pump"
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
  const catalogStreams = new Map<number, { client: object; controller: AbortController }>()
  const stopCatalogStream = (owner: number) => {
    catalogStreams.get(owner)?.controller.abort()
    catalogStreams.delete(owner)
  }
  const stopCatalogStreams = () => {
    for (const owner of catalogStreams.keys()) stopCatalogStream(owner)
  }
  const stopInvalidation = desktopSessionService.onDaemonInvalidated(() => {
    stopCatalogStreams()
    service.invalidateConnection()
  })
  const stopCatalog = desktopSessionService.activitySubscriptions.onDesktopCatalog(
    (owner, client) => {
      service.observeCatalog(owner, client)
      if (catalogStreams.get(owner)?.client === client) return
      stopCatalogStream(owner)
      const controller = new AbortController()
      catalogStreams.set(owner, { client, controller })
      void pumpSubscription<{ revision?: number }>({
        async createIterator() {
          const connected = await desktopSessionService.agentClient()
          if (connected !== client && catalogStreams.get(owner)?.controller === controller)
            stopCatalogStream(owner)
          controller.signal.throwIfAborted()
          const resources = await desktopPluginService.desktopResources(connected)
          return resources.desktopCatalogChanges(controller.signal)[Symbol.asyncIterator]()
        },
        isActive: () => !controller.signal.aborted,
        onUpdate: ({ revision }) => service.observeCatalog(owner, client, revision),
        onError: (error) => {
          if (catalogStreams.get(owner)?.controller === controller &&
              error instanceof VykorApiError && [404, 426, 501].includes(error.status))
            stopCatalogStream(owner)
        },
      })
    }
  )
  const onWindowCreated = (_event: Electron.Event, window: BrowserWindow) => {
    const contents = window.webContents,
      owner = contents.id
    const release = () => {
      stopCatalogStream(owner)
      service.releaseOwner(owner)
    }
    contents.on("did-start-navigation", (_event, _url, inPlace, main) => {
      if (main && !inPlace) release()
    })
    contents.once("destroyed", release)
  }
  app.on("browser-window-created", onWindowCreated)
  return {
    service,
    dispose() {
      stopInvalidation()
      stopCatalog()
      stopCatalogStreams()
      app.off("browser-window-created", onWindowCreated)
      service.dispose()
    },
  }
}
