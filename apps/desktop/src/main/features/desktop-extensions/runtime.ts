import { readDaemonRegistry } from "@vykor/server/daemon-host"
import { app, BrowserWindow, dialog, type WebContents } from "electron"
import { join } from "node:path"
import { getDataRoot, resolveUserDataPaths } from "@vykor/host-config/paths"
import { desktopExtensionHostSnapshot, DesktopExtensionEvents } from "../../../shared/desktop-extension-types"
import type { AppContext } from "../../core/app-context"
import { desktopSessionService } from "../session/session-service"
import { desktopExtensionDocuments } from "../plugin-apps/document-protocol"
import { requireDesktopPluginAppService } from "../plugin-apps/service-runtime"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { trustedRendererOrigin } from "../../core/services/renderer-origin"
import type { DownloadCenter } from "../downloads/download-center"
import { startPluginDownload } from "../downloads/plugin-downloads"
import { DesktopExtensionService } from "./service"
import { ExtensionPreferences } from "./preferences"

function extensionPreferences() {
  return new ExtensionPreferences(join(app.getPath("userData"), "desktop-extensions"))
}

function defaultStorePath() {
  return resolveUserDataPaths(getDataRoot()).sessionsDatabasePath
}

export function startupAppearanceSourceKey(): string | undefined {
  try {
    return extensionPreferences().sourceKey(defaultStorePath(), false)
  } catch {
    return undefined
  }
}

export function createDesktopExtensions(ctx: AppContext, downloads?: DownloadCenter) {
  const preferences = extensionPreferences()
  const claim = desktopRendererSessionAccess(ctx)
  const services = new Map<number, DesktopExtensionService>()
  function serviceFor(contents: WebContents) {
    const active = services.get(contents.id)
    if (active) return active
    const isCurrentOwner = (id: number) =>
      id === contents.id &&
      !contents.isDestroyed() &&
      ctx.windowManager.getMain()?.webContents === contents
    const service = new DesktopExtensionService({
      preferences,
      async download(input) {
        if (!downloads || !isCurrentOwner(contents.id)) return false
        const origin = trustedRendererOrigin(ctx.paths, contents.mainFrame.url)
        return !!origin && startPluginDownload(downloads, contents, origin, input)
      },
      defaultStorePath: defaultStorePath(),
      documents: desktopExtensionDocuments,
      primarySession: (id) => desktopSessionService.bindings.primarySession(id),
      onSessionUpdate: (listener) => desktopSessionService.bindings.onPrimaryUpdate(listener),
      sessionChanged(owner, bindingId) {
        if (!isCurrentOwner(owner)) return false
        contents.send(DesktopExtensionEvents.sessionChanged, { bindingId })
      },
      ownerEpoch: (id) =>
        isCurrentOwner(id) ? requireDesktopPluginAppService().ownerEpoch(id) : undefined,
      liveFrames: (id) =>
        isCurrentOwner(id)
          ? contents.mainFrame.framesInSubtree.map((frame) => frame.frameTreeNodeId)
          : [],
      pageEvent(bindingId, data) {
        if (isCurrentOwner(contents.id)) contents.send(DesktopExtensionEvents.page, { bindingId, data })
      },
      async getConnection(owner) {
        if (!isCurrentOwner(owner)) throw new Error("desktop_extension_owner_unavailable")
        const grant = await claim({ sender: contents, senderFrame: contents.mainFrame })
        const storePath = desktopSessionService.connection.connectedStorePath?.(grant.client)
        if (!storePath || grant.signal.aborted) throw new Error("桌面扩展无法核对当前数据位置。")
        return {
          client: grant.client,
          async pluginHost() {
            const { baseUrl, token } = await desktopSessionService.daemonTransport(grant.client)
            const registry = readDaemonRegistry()
            const assertCurrent = () => {
              if (grant.signal.aborted || !isCurrentOwner(owner)) throw new Error("插件页面连接已失效")
            }
            assertCurrent()
            if (!registry?.hostToken || !token || registry.token !== token || registry.storePath !== storePath ||
                new URL(baseUrl).origin !== new URL(registry.url).origin)
              throw new Error("请重启本机后台后再使用插件服务。")
            return { url: baseUrl, token, hostToken: registry.hostToken, dataScopeId: grant.connection.connectionId,
              signal: grant.signal, assertCurrent }
          },
          signal: grant.signal,
          readAccessId: grant.connection.connectionId,
          storePath,
          resources: grant.scopedClient.desktopExtensions,
          checkDaemonReplacement: () =>
            desktopSessionService.connection.invalidateIfDaemonReplaced?.(grant.client),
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
        if (isCurrentOwner(contents.id)) contents.send(DesktopExtensionEvents.changed, desktopExtensionHostSnapshot(snapshot))
      },
    })
    services.set(contents.id, service)
    return service
  }
  const stopInvalidation = desktopSessionService.onDaemonInvalidated(() => {
    for (const service of services.values()) service.invalidateConnection()
  })
  const release = (owner: number) => {
    services.get(owner)?.dispose()
    services.delete(owner)
  }
  const onWindowCreated = (_event: Electron.Event, window: BrowserWindow) => {
    const contents = window.webContents,
      owner = contents.id
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) release(owner)
    })
    contents.on("render-process-gone", () => release(owner))
    contents.once("destroyed", () => release(owner))
  }
  app.on("browser-window-created", onWindowCreated)
  return {
    serviceFor,
    dispose() {
      stopInvalidation()
      app.off("browser-window-created", onWindowCreated)
      for (const owner of services.keys()) release(owner)
    },
  }
}
