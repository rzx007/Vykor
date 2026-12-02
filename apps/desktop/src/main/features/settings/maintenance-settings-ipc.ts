import { MaintenanceSettingsChannels as channels } from "../../../shared/maintenance-settings-types"
import type {
  DiagnosticExportInput,
  UsageExportInput,
} from "../../../shared/maintenance-settings-types"
import type { IpcContribution } from "../../core/ipc/types"
import { desktopMaintenanceSettingsService as service } from "./maintenance-settings-service"
import { dataRootSettingsIpcContribution } from "./data-root-settings-ipc"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"

export const maintenanceSettingsIpcContribution: IpcContribution = {
  id: "maintenance-settings",
  register(ctx) {
    service.startBudgetMonitor()
    return [
      ...dataRootSettingsIpcContribution.register(undefined as never),
      {
        channel: channels.exportUsage,
        handler: (_event, input) => service.exportUsage(input as UsageExportInput),
      },
      { channel: channels.openDirectory, handler: () => service.openDirectory() },
      { channel: channels.chooseDirectory, handler: () => service.chooseDirectory() },
      {
        channel: channels.backup,
        handler: (_event, input) => service.backup(input as Parameters<typeof service.backup>[0]),
      },
      {
        channel: channels.verifyBackup,
        handler: (_event, source) => service.verifyBackup(source as string),
      },
      {
        channel: channels.restore,
        handler: (_event, input) => service.restore(input as Parameters<typeof service.restore>[0]),
      },
      { channel: channels.diagnosticHost, handler: () => service.diagnosticHost() },
      {
        channel: channels.exportDiagnostics,
        handler: (_event, input) => service.exportDiagnostics(input as DiagnosticExportInput),
      },
      { channel: channels.reconnect, handler: () => service.reconnect() },
      {
        channel: channels.restart,
        handler: async (event, connectionId) => {
          const grant = await desktopRendererSessionAccess(ctx)(event)
          if (grant.projectRestricted || grant.connection.connectionId !== connectionId)
            throw new Error("后台连接或授权已变化，请重新检查后再重启。")
          await service.restart({ client: grant.client, signal: grant.signal })
        },
      },
    ]
  },
}
