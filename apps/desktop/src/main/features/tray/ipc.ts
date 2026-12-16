import { VykorApiError } from "@rzx/client"
import { IpcChannels, type TrayNotificationOptions } from "../../../shared/ipc-channels"
import type { IpcContribution } from "../../core/ipc/types"
import { sendTrayNotification } from "./tray"
import { notificationNavigationReady } from "./notification-navigation"

export const trayIpcContribution: IpcContribution = {
  id: "tray",
  register(ctx) {
    return [
      {
        channel: IpcChannels.trayNotificationReady,
        handler: (event) => notificationNavigationReady(event.sender),
      },
      {
        channel: IpcChannels.trayNotify,
        handler: async (event, value) => {
          const options = value as TrayNotificationOptions
          const grant = options.source === "scoped-session" && options.libraryID
            ? await (await import("../session/renderer-session-access")).desktopRendererSessionAccess(ctx)(event)
            : undefined
          const access = grant && { client: grant.scopedClient, signal: grant.signal, libraryID: options.libraryID! }
          if (access) {
            const libraryID = await access.client.session.library({ signal: access.signal })
            if (libraryID !== options.libraryID) throw new Error("通知所属会话库已变化。")
            if (options.sessionId) {
              try {
                await access.client.sessions.getState(options.sessionId, { signal: access.signal, partView: "summary" })
              } catch (error) {
                access.signal.throwIfAborted()
                if (error instanceof VykorApiError && (error.status === 403 || error.status === 404)) return "skipped"
                throw error
              }
            }
            access.signal.throwIfAborted()
          }
          return sendTrayNotification(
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
