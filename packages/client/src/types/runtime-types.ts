/** Read-only descriptors for capabilities already available on the daemon. */
export type { ModelInfo, ModelProviderInfo } from "@vykor/protocol";

export interface McpServerStatus {
  name: string;
  status: string;
  toolCount: number;
  resourceCount: number;
  command?: string;
  error?: string;
}

export type SkillSource = "bundled" | "agent" | "project" | "personal" | "standard";

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  content: string;
  path: string;
  source: SkillSource;
  readOnly: boolean;
  projectPath?: string;
  projectName?: string;
  marketplace?: import("@vykor/protocol").SkillMarketplaceSelection;
}

export interface SkillProject {
  name: string;
  path: string;
}

export interface SkillSnapshot {
  skills: SkillInfo[];
  projects: SkillProject[];
  warnings: string[];
}

export interface AgentPersonaInfo {
  name: string;
  description: string;
  source?: string;
  model?: string;
}
export type { CommandCatalogEntry, CommandKind, CommandSelection, CommandSource, RuntimeDefaults } from "@vykor/protocol";
