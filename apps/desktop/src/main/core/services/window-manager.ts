import { BrowserWindow, type BrowserWindowConstructorOptions } from "electron"

import type { RuntimePaths } from "../app-context"
import { rendererDocument, trustedRendererOrigin } from "./renderer-origin"
import { setRendererConnection } from "../../features/plugin-apps/document-security"

export type WindowId = "main" | "pet"

export interface WindowDescriptor {
  id: WindowId
  route: string
  paths: RuntimePaths
  options: BrowserWindowConstructorOptions
  onCreated?: (win: BrowserWindow) => void
}

export class WindowManager {
  private readonly windows = new Map<WindowId, BrowserWindow>()

  set(id: WindowId, win: BrowserWindow | null): void {
    if (!win || win.isDestroyed()) {
      this.windows.delete(id)
      return
    }

    this.windows.set(id, win)
  }

  get(id: WindowId): BrowserWindow | null {
    const win = this.windows.get(id)
    if (!win || win.isDestroyed()) {
      this.windows.delete(id)
      return null
    }

    return win
  }

  getMain(): BrowserWindow | null {
    return this.get("main")
  }

  /** A companion window cannot show the conversation awaiting a reply. */
  getNotificationFocusWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow()
    return focused === this.get("pet") ? null : focused
  }

  createWindow(descriptor: WindowDescriptor): BrowserWindow {
    const win = new BrowserWindow({
      icon: descriptor.paths.iconPath,
      show: false,
      ...descriptor.options,
      webPreferences: {
        preload: descriptor.paths.preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
        ...descriptor.options.webPreferences,
      },
    })

    win.on("closed", () => {
      this.set(descriptor.id, null)
    })

    this.set(descriptor.id, win)
    if (descriptor.id === "main") {
      const origin = trustedRendererOrigin(
        descriptor.paths,
        rendererDocument(descriptor.paths).href
      )!
      setRendererConnection(win.webContents, origin)
    }
    win.webContents.on("will-navigate", (event, url) => {
      if (!trustedRendererOrigin(descriptor.paths, url)) event.preventDefault()
    })
    descriptor.onCreated?.(win)
    void loadRendererRoute(win, descriptor.paths, descriptor.route)
    return win
  }
}

async function loadRendererRoute(
  win: BrowserWindow,
  paths: RuntimePaths,
  route: string
): Promise<void> {
  const hash = route.startsWith("/") ? route : `/${route}`

  const url = rendererDocument(paths)
  url.hash = hash
  if (paths.rendererUrl) {
    // Vite 重建依赖后，旧 HTTP 缓存仍会引用失效分包（504），使 React 入口无法执行。
    // 只清开发窗口的资源缓存；localStorage、登录信息和正式版缓存均保留。
    await win.webContents.session.clearCache()
  }
  await win.loadURL(url.toString())
}
