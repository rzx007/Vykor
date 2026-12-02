import {
  PersonalizationManagementChannels,
  type PersonalizationManagementAPI,
} from "../../../shared/personalization-management-types"
import type { IpcContribution } from "../../core/ipc/types"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { personalizationManagementService as service } from "./personalization-management-service"
export const personalizationManagementIpcContribution: IpcContribution = {
  id: "personalization-management",
  register(ctx) {
    const claimSessionAccess = desktopRendererSessionAccess(ctx)
    return [
      {
        channel: PersonalizationManagementChannels.openRule,
        handler: async (event, input) =>
          service.openRule(input as Parameters<PersonalizationManagementAPI["openRule"]>[0], await claimSessionAccess(event)),
      },
      {
        channel: PersonalizationManagementChannels.openDirectory,
        handler: async (event, input) =>
          service.openDirectory(
            input as Parameters<PersonalizationManagementAPI["openDirectory"]>[0], await claimSessionAccess(event)
          ),
      },
    ]
  },
}
