import { DesktopExtensionChannels } from "../../../shared/desktop-extension-types"
import type { IpcContribution } from "../../core/ipc/types"
import type { DesktopExtensionService } from "./service"

export function desktopExtensionsIpc(service: DesktopExtensionService): IpcContribution {
  return {
    id: "desktop-extensions",
    register: (ctx) =>
      (Object.keys(DesktopExtensionChannels) as (keyof typeof DesktopExtensionChannels)[]).map(
        (method) => ({
          channel: DesktopExtensionChannels[method],
          handler: (event, input) => {
            const { sender, senderFrame } = event
            if (
              sender.isDestroyed() ||
              !senderFrame ||
              senderFrame !== sender.mainFrame ||
              ctx.windowManager.getMain()?.webContents !== sender
            )
              throw new Error("desktop_extension_owner_unavailable")
            // Each method validates its input against the current source, owner and catalog.
            return service[method](sender.id, input as never)
          },
        })
      ),
  }
}
