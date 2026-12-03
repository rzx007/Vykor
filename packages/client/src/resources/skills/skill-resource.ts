import type { HttpTransport } from "../../transport/http-transport.js"
import type { SkillSnapshot } from "../../types/index.js"
import type { SkillMarketplaceEntry, SkillMarketplaceInstallInput } from "@vykor/protocol"

export class SkillResource {
  constructor(private readonly transport: HttpTransport) {}

  async listSkillMarketplace(options: { signal?: AbortSignal } = {}): Promise<SkillMarketplaceEntry[]> {
    return await this.transport.request<SkillMarketplaceEntry[]>("/skills/marketplace", { signal: options.signal })
  }

  async installMarketplaceSkill(input: SkillMarketplaceInstallInput, options: { signal?: AbortSignal } = {}): Promise<SkillSnapshot> {
    return await this.transport.request<SkillSnapshot>("/skills/marketplace/install", {
      method: "POST",
      body: input,
      signal: options.signal,
    })
  }

  /** `DELETE /skills/:id` */
  async removeSkill(
    id: string,
    input: { expectedContent: string },
    options: { signal?: AbortSignal } = {}
  ): Promise<SkillSnapshot> {
    return await this.transport.request<SkillSnapshot>(`/skills/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: input,
      signal: options.signal,
    })
  }
}
