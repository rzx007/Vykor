import { app, BrowserWindow, Menu, nativeImage, Notification, Tray } from "electron"
import { getDesktopPreferences, patchDesktopPreferences } from "../settings/desktop-preferences"
import { normalizeNotificationEvents } from "../../../shared/notification-settings-types"

import type { AppContext } from "../../core/app-context"
import { quitApp } from "../../core/services/lifecycle"
import { showMainWindow } from "../main-window/window"
import { hidePetWindow, showPetWindow } from "../pet/window"
import { noteUnfocusedAttention } from "./attention-badge"
import { IpcEvents, type TrayNotificationOptions } from "../../../shared/ipc-channels"
import { notificationInteractionOptions, notificationLibraryAvailable, type NotificationSessionAccess } from "./notification-actions"

let tray: Tray | null = null
const pendingNotificationIds = new Set<string>()
const pendingNotifications = new Set<Notification>()
const notificationAcknowledgementTimeoutMs = 5000

export function createTray(ctx: AppContext): void {
  if (tray || shouldSkipTray()) return

  const baseIcon = nativeImage.createFromPath(ctx.paths.iconPath)
  const icon = prepareTrayIcon(baseIcon)

  try {
    tray = new Tray(icon)
    tray.setToolTip(app.getName())
    tray.setContextMenu(createTrayMenu(ctx))
    tray.on("double-click", () => showMainFromTray(ctx))
  } catch (error) {
    console.error("[tray] failed to create tray", error)
    tray = null
  }
}

export function showMainFromTray(ctx: AppContext): void {
  const mainWindow = ctx.windowManager.getMain() ?? ctx.createMainWindow()
  showMainWindow(mainWindow)
}

export function sendTrayNotification(
  options: TrayNotificationOptions,
  getMainWindow: () => BrowserWindow | null,
  getFocusedWindow: () => BrowserWindow | null = BrowserWindow.getFocusedWindow,
  access?: NotificationSessionAccess
): void {
  const preferences = getDesktopPreferences()
  const eventId = options.eventStatus ? options.eventId : undefined
  if (options.eventStatus) {
    if (
      !normalizeNotificationEvents(preferences.notificationEvents)[options.eventStatus] ||
      preferences.notificationMode === "never"
    )
      return
    if (
      eventId &&
      (preferences.notifiedEventIds?.includes(eventId) || pendingNotificationIds.has(eventId))
    )
      return
  }
  const mainWindow = getMainWindow()
  const focusedWindow = getFocusedWindow()
  const focused = Boolean(
    focusedWindow
      ? !focusedWindow.isDestroyed() && focusedWindow.isVisible() && !focusedWindow.isMinimized()
      : mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.isVisible() &&
          !mainWindow.isMinimized() &&
          mainWindow.isFocused()
  )
  if (!focused) noteUnfocusedAttention(getMainWindow)
  if (
    focused &&
    !(options.eventStatus ? preferences.notificationMode === "always" : options.showWhenFocused)
  )
    return
  if (!Notification.isSupported()) return

  if (eventId) pendingNotificationIds.add(eventId)
  let settled = false
  let notification: Notification | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (result: "shown" | "failed" | "unconfirmed"): void => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    if (notification) {
      pendingNotifications.delete(notification)
      notification.removeListener("show", shown)
      notification.removeListener("failed", failed)
      notification.removeListener("close", closed)
    }
    if (eventId) pendingNotificationIds.delete(eventId)
    if (result === "failed") console.warn("[tray] native notification could not be displayed")
    if (result !== "shown" || !eventId) return
    try {
      // Native confirmation can arrive out of order; merge into the latest saved ledger.
      const notifiedEventIds = getDesktopPreferences().notifiedEventIds ?? []
      if (!notifiedEventIds.includes(eventId)) {
        patchDesktopPreferences({ notifiedEventIds: [...notifiedEventIds, eventId].slice(-1000) })
      }
    } catch {
      console.warn("[tray] displayed notification could not be recorded")
    }
  }
  const shown = (): void => finish("shown")
  const failed = (): void => finish("failed")
  const closed = (): void => finish("unconfirmed")
  const body = options.eventStatus
    ? options.eventStatus === "completed"
      ? "任务已完成。"
      : options.eventStatus === "failed"
        ? "任务运行失败。"
        : "任务正在等待你处理。"
    : options.body
  const deliver = (interaction?: Electron.NotificationConstructorOptions): void => {
    try {
      notification = new Notification({
        title: options.title,
        body,
        silent: options.silent,
        ...interaction,
      })
      pendingNotifications.add(notification)
      notification.once("show", shown)
      notification.once("failed", failed)
      notification.once("close", closed)
      notification.on("click", () => {
        const win = getMainWindow()
        if (!win || win.isDestroyed()) return
        showMainWindow(win)
        const { sessionId, libraryID } = options
        if (sessionId && libraryID) void notificationLibraryAvailable(libraryID).then(available => {
          if (available && !win.isDestroyed()) win.webContents.send(IpcEvents.trayNotificationClicked, sessionId, libraryID)
        })
      })
      timer = setTimeout(() => finish("unconfirmed"), notificationAcknowledgementTimeoutMs)
      timer.unref?.()
      notification.show()
    } catch {
      failed()
    }
  }
  try {
    const interaction = notificationInteractionOptions(options, body, access)
    if (interaction)
      void interaction.then(deliver).catch(() => {
        console.warn("[tray] notification actions unavailable")
        deliver()
      })
    else deliver()
  } catch {
    failed()
  }
}

export function destroyTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}

function createTrayMenu(ctx: AppContext): Electron.Menu {
  return Menu.buildFromTemplate([
    {
      label: "显示主窗口",
      click: () => showMainFromTray(ctx),
    },
    {
      label: "显示桌面宠物",
      click: () => showPetWindow(ctx),
    },
    {
      label: "隐藏桌面宠物",
      click: () => hidePetWindow(ctx),
    },
    { type: "separator" },
    {
      label: "重启应用",
      click: () => {
        app.relaunch({ args: process.argv.slice(1).concat(["--relaunched"]) })
        quitApp()
      },
    },
    {
      label: "退出",
      click: () => quitApp(),
    },
  ])
}

function prepareTrayIcon(image: Electron.NativeImage): Electron.NativeImage {
  if (process.platform !== "darwin") return image

  const resized = image.resize({ width: 18, height: 18 })
  resized.setTemplateImage(true)
  return resized
}

function shouldSkipTray(): boolean {
  if (process.platform !== "linux") return false

  const gdkBackend = process.env.GDK_BACKEND
  const waylandOnly = gdkBackend?.split(":").includes("wayland") && !gdkBackend.includes("x11")
  const hasWayland =
    process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY)
  return Boolean(waylandOnly || (hasWayland && !process.env.DISPLAY))
}
