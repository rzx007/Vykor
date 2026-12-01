import { IpcChannels, type TrayNotificationOptions } from "../../../shared/ipc-channels"
import type { IpcContribution } from "../../core/ipc/types"
import { flashTray, sendTrayNotification, stopFlashTray } from "./tray"
import { notificationNavigationReady } from "./notification-navigation"

export const trayIpcContribution: IpcContribution = {
  id: "tray",
  register(ctx) {
    return [
      {
        channel: IpcChannels.trayFlash,
        handler: () => flashTray(),
      },
      {
        channel: IpcChannels.trayStopFlash,
        handler: () => stopFlashTray(),
      },
      {
        channel: IpcChannels.trayNotificationReady,
        handler: (event) => notificationNavigationReady(event.sender),
      },
      {
        channel: IpcChannels.trayNotify,
        handler: async (event, value) => {
          const options = value as TrayNotificationOptions
          const grant = options.source === "scoped-session" && options.libraryID
            ? await (await import("../session/renderer-session-access")).desktopRendererSessionAccess(ctx)(event, false)
            : undefined
          const access = grant && { client: grant.scopedClient, signal: grant.signal, libraryID: options.libraryID! }
          if (access) {
            const libraryID = await access.client.session.library({ signal: access.signal })
            if (libraryID !== options.libraryID) throw new Error("通知所属会话库已变化。")
            if (options.sessionId) await access.client.sessions.getState(options.sessionId, { signal: access.signal, partView: "summary" })
            access.signal.throwIfAborted()
          }
          sendTrayNotification(
            options,
            () => ctx.windowManager.getMain(),
            () => ctx.windowManager.getNotificationFocusWindow(),
            access,
          )
        },
      },
    ]
  },
}
