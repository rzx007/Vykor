import { MaintenanceSettingsChannels as channels } from "../../../shared/maintenance-settings-types"
import type { IpcContribution, IpcHandlerRegistration } from "../../core/ipc/types"
import { desktopDocumentProjectIds } from "../../core/ipc/trusted-sender"
import {
  dataRootInfo,
  inspectDesktopDataRoot,
  migrateDesktopDataRoot,
  recoverDesktopDataRoot,
} from "./data-root-settings-service"
export const dataRootSettingsIpcContribution: IpcContribution = {
  id: "data-root-settings",
  register() {
    const registrations: IpcHandlerRegistration[] = [
      { channel: channels.dataRootInfo, handler: () => dataRootInfo() },
      { channel: channels.inspectDataRoot, handler: (_event, target) => inspectDesktopDataRoot(target as string) },
      { channel: channels.migrateDataRoot, handler: (_event, target) => migrateDesktopDataRoot(target as string) },
      { channel: channels.recoverDataRoot, handler: (_event, journal) => recoverDesktopDataRoot(journal as string) },
    ]
    return registrations.map(({ channel, handler }) => ({
      channel,
      handler: (...args) => {
        if (desktopDocumentProjectIds() !== undefined)
          throw new Error("整库数据目录维护需要全部项目的桌面授权。")
        return handler(...args)
      },
    }))
  },
}
