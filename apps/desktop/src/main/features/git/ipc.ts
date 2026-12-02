import { IpcChannels } from "../../../shared/ipc-channels"
import { localGitReviewService } from "@vykor/server"
import type {
  DesktopGitChangesInput,
  DesktopGitFileDiffInput,
  DesktopGitIsRepositoryInput,
} from "../../../shared/git-types"
import type { IpcContribution } from "../../core/ipc/types"
import { desktopSessionService } from "../session/session-service"

export const gitIpcContribution: IpcContribution = {
  id: "git",
  register() {
    return [
      {
        channel: IpcChannels.gitChanges,
        handler: async (_event, input) => {
          const { sessionId, rootPath, ...options } = input as DesktopGitChangesInput
          if (!sessionId) return localGitReviewService.changes({ rootPath, ...options })
          const { development } = await desktopSessionService.agentClient()
          return development.changes({ sessionId, ...options })
        },
      },
      {
        channel: IpcChannels.gitFileDiff,
        handler: async (_event, input) => {
          const { sessionId, rootPath, ...options } = input as DesktopGitFileDiffInput
          if (!sessionId) return localGitReviewService.fileDiff({ rootPath, ...options })
          const { development } = await desktopSessionService.agentClient()
          return development.fileDiff({ sessionId, ...options })
        },
      },
      {
        channel: IpcChannels.gitIsRepository,
        handler: async (_event, input) => {
          const { sessionId, path } = input as DesktopGitIsRepositoryInput
          if (!sessionId) return localGitReviewService.isRepository({ path })
          const { development } = await desktopSessionService.agentClient()
          return development.isRepository({ sessionId })
        },
      },
    ]
  },
}
