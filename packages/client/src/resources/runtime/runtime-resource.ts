import type { HttpTransport } from "../../transport/http-transport.js";
import type { AgentPersonaInfo, CommandCatalogEntry, McpServerStatus, ModelProviderInfo, RuntimeDefaults, SkillSnapshot } from "../../types/index.js";

/** Read capabilities already configured on the daemon; no installation or global mutations. */
export class RuntimeResource {
  constructor(private readonly transport: HttpTransport) {}

  getDefaults(options: { cwd?: string; signal?: AbortSignal } = {}): Promise<RuntimeDefaults> {
    const { signal, cwd } = options;
    return this.transport.request<RuntimeDefaults>(this.transport.path("/runtime/defaults", { cwd }), { signal });
  }

  async listCommands(options: { cwd: string; signal?: AbortSignal }): Promise<CommandCatalogEntry[]> {
    const { signal, cwd } = options;
    const response = await this.transport.request<{ commands: CommandCatalogEntry[] }>(
      this.transport.path("/commands", { cwd }), { signal },
    );
    return response.commands;
  }

  async listModels(options: { signal?: AbortSignal } = {}): Promise<ModelProviderInfo[]> {
    const response = await this.transport.request<{ providers: ModelProviderInfo[] }>("/models", options);
    return response.providers;
  }

  async listAgentPersonas(options: { signal?: AbortSignal } = {}): Promise<AgentPersonaInfo[]> {
    const response = await this.transport.request<{ agents: AgentPersonaInfo[] }>("/agent-personas", options);
    return response.agents;
  }

  listSkills(options: { signal?: AbortSignal } = {}): Promise<SkillSnapshot> {
    return this.transport.request<SkillSnapshot>("/skills", options);
  }

  async getSessionMcp(sessionId: string, options: { signal?: AbortSignal } = {}): Promise<McpServerStatus[]> {
    const response = await this.transport.request<{ servers: McpServerStatus[] }>(`/sessions/${encodeURIComponent(sessionId)}/mcp`, options);
    return response.servers;
  }
}
