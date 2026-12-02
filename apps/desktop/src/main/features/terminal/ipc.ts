import { listDetectedTerminalShells, toPublicTerminalShells } from "@vykor/server"
import { IpcChannels } from "../../../shared/ipc-channels"
import type { DesktopTerminalCreateInput } from "../../../shared/terminal-types"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import type { IpcContribution } from "../../core/ipc/types"
import { createDesktopTerminal } from "./terminal-service"

export const terminalIpcContribution: IpcContribution = {
  id: "terminal",
  register(ctx) {
    const claimSessionAccess = desktopRendererSessionAccess(ctx)
    return [
      {
        channel: IpcChannels.terminalCreate,
        handler: async (event, input, libraryID) => {
          if (!mainDocumentOrigin(ctx, event) || typeof libraryID !== "string" || !libraryID)
            throw new Error("只有可信主窗口可以启动终端。")
          const grant = await claimSessionAccess(event)
          return createDesktopTerminal(grant.client, input as DesktopTerminalCreateInput, libraryID, grant.signal,
            grant.projectRestricted ? grant.scopedClient : undefined)
        },
      },
      {
        channel: IpcChannels.terminalListShells,
        handler: () => toPublicTerminalShells(listDetectedTerminalShells()),
      },
    ]
  },
}
