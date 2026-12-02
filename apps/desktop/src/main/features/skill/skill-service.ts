import { VykorApiError, type VykorClient } from "@rzx/client"
import type {
  DesktopSkillMarketplaceCatalog,
  DesktopSkillMarketplaceInstallInput,
  DesktopSkillRemoveInput,
  DesktopSkillSnapshot,
  DesktopSkillSnapshotInput,
} from "../../../shared/skill-types"
import { desktopSessionService } from "../session/session-service"

export class DesktopSkillService {
  marketplace(): Promise<DesktopSkillMarketplaceCatalog> {
    return withDaemonReadRetry((client) => client.skills.listSkillMarketplace())
  }

  async installMarketplace(
    input: DesktopSkillMarketplaceInstallInput
  ): Promise<DesktopSkillSnapshot> {
    const client = await desktopSessionService.agentClient()
    return client.skills.installMarketplaceSkill(input)
  }

  async snapshot(input: DesktopSkillSnapshotInput): Promise<DesktopSkillSnapshot> {
    void input
    return withDaemonReadRetry((client) => client.runtime.listSkills())
  }

  async remove(input: DesktopSkillRemoveInput): Promise<DesktopSkillSnapshot> {
    const client = await desktopSessionService.agentClient()
    return client.skills.removeSkill(input.id, { expectedContent: input.expectedContent })
  }
}

export const desktopSkillService = new DesktopSkillService()

async function withDaemonReadRetry<T>(operation: (client: VykorClient) => Promise<T>): Promise<T> {
  try {
    return await operation(await desktopSessionService.agentClient())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof VykorApiError || !/failed to fetch|fetch failed|ECONNREFUSED|ECONNRESET/i.test(message)) {
      throw error
    }
    return await operation(await desktopSessionService.refreshAgentClient())
  }
}
