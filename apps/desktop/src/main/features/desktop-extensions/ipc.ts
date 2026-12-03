import type { WebContents } from "electron"
import { desktopExtensionHostSnapshot, DesktopExtensionChannels } from "../../../shared/desktop-extension-types"
import { IpcChannels } from "../../../shared/ipc-channels"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import type { IpcContribution } from "../../core/ipc/types"
import type { DesktopExtensionService } from "./service"
import { PluginIconLoader } from "./icon-loader"

export function desktopExtensionsIpc(
  serviceFor: (owner: WebContents) => DesktopExtensionService
): IpcContribution {
  const icons = new PluginIconLoader()
  return {
    id: "desktop-extensions",
    register: (ctx) => [
      ...(Object.keys(DesktopExtensionChannels) as (keyof typeof DesktopExtensionChannels)[]).map(
        (method) => ({
          channel: DesktopExtensionChannels[method],
          handler: (event, input) => {
            const { sender } = event
            if (sender.isDestroyed() || !mainDocumentOrigin(ctx, event))
              throw new Error("desktop_extension_owner_unavailable")
            const service = serviceFor(sender)
            if (method === "snapshot" || method === "savePreference" || method === "importStartVisual")
              return service[method](sender.id, input as never).then(desktopExtensionHostSnapshot)
            return service[method](sender.id, input as never)
          },
        })
      ),
      {
        channel: IpcChannels.pluginLoadIcon,
        handler: (_event, input) => icons.load(input as { src: string }),
      },
    ],
  }
}
