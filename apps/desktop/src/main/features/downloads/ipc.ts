import { session } from "electron"
import { IpcChannels, IpcEvents } from "../../../shared/ipc-channels"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import type { IpcContribution } from "../../core/ipc/types"
import { BROWSER_PARTITION } from "../browser/browser-data"
import { registerBrowserDownloads } from "./browser-downloads"
import type { DownloadCenter } from "./download-center"

export function downloadIpc(center: DownloadCenter): IpcContribution {
  return {
    id: "downloads",
    register(ctx) {
      const main = () => ctx.windowManager.getMain()?.webContents
      const stop = registerBrowserDownloads(session.fromPartition(BROWSER_PARTITION), main, center)
      center.subscribe(() => {
        const contents = main()
        if (contents && !contents.isDestroyed()) contents.send(IpcEvents.downloadsChanged)
      })
      center.onClose(stop)
      return [
        { channel: IpcChannels.downloadList, handler: () => center.list() },
        {
          channel: IpcChannels.downloadAction,
          handler(event, action) {
            const window = ctx.windowManager.getMain()
            const current = () => {
              if (!mainDocumentOrigin(ctx, event)) throw new Error("下载窗口已失效。")
            }
            current()
            if (!window) return false
            return center.request(action, window, current)
          },
        },
      ]
    },
  }
}
