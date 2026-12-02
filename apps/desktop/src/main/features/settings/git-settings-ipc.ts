import {
  GitSettingsChannels,
  type UpdateGitPreferencesInput,
} from "../../../shared/git-settings-types"
import type { GitIdentityEdit } from "@vykor/protocol"
import type { IpcContribution } from "../../core/ipc/types"
import { gitSettingsService } from "./git-settings-service"
import { getGitPreferences } from "./git-settings-storage"
export const gitSettingsIpcContribution: IpcContribution = {
  id: "git-settings",
  register() {
    return [
      { channel: GitSettingsChannels.readPreferences, handler: () => getGitPreferences() },
      {
        channel: GitSettingsChannels.local,
        handler: () => gitSettingsService.readLocal(),
      },
      {
        channel: GitSettingsChannels.preferences,
        handler: (_event, input) =>
          gitSettingsService.updatePreferences(input as UpdateGitPreferencesInput),
      },
      {
        channel: GitSettingsChannels.localIdentity,
        handler: (_event, input) => gitSettingsService.updateLocalIdentity(input as GitIdentityEdit),
      },
    ]
  },
}
