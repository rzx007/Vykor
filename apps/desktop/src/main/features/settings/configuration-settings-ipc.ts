import {
  ConfigurationSettingsChannels,
  type ConfigurationSettingsAPI,
} from "../../../shared/configuration-settings-types"
import type { IpcContribution } from "../../core/ipc/types"
import { configurationSettingsService as service } from "./configuration-settings-service"
export const configurationSettingsIpcContribution: IpcContribution = {
  id: "configuration-settings",
  register: () => [
    {
      channel: ConfigurationSettingsChannels.saveFile,
      handler: (_event, input) => service.saveFile(input as Parameters<ConfigurationSettingsAPI["saveFile"]>[0]),
    },
    {
      channel: ConfigurationSettingsChannels.readFile,
      handler: () => service.readFile(),
    },
  ],
}
