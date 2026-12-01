import type { WebContents } from "electron"
import { DesktopExtensionChannels } from "../../../shared/desktop-extension-types"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import type { IpcContribution } from "../../core/ipc/types"
import type { DesktopExtensionService } from "./service"

export function desktopExtensionsIpc(serviceFor: (owner: WebContents) => DesktopExtensionService): IpcContribution {
  return {
    id: "desktop-extensions",
    register: (ctx) =>
      (Object.keys(DesktopExtensionChannels) as (keyof typeof DesktopExtensionChannels)[]).map(
        (method) => ({
          channel: DesktopExtensionChannels[method],
          handler: (event, input) => {
            const { sender } = event
            if (
              sender.isDestroyed() ||
              !mainDocumentOrigin(ctx, event)
            )
              throw new Error("desktop_extension_owner_unavailable")
            // Each method validates its input against the current source, owner and catalog.
            return serviceFor(sender)[method](sender.id, input as never)
          },
        })
      ),
  }
}
