import type { PluginArchivePreview, PluginGitPreview, PluginInfo } from "@vykor/domain-contracts/plugin-apps";
import type { InstallLocalNativePluginInput, PreparePluginPublication } from "@vykor/plugins";
import type { PluginCatalogEntry } from "@vykor/domain-contracts/inputs";
import type { SkillMarketplaceEntry, SkillMarketplaceInstallInput, SkillMarketplaceSelection } from "@vykor/domain-contracts/skills";
import type { MemoryEntryRecord, UpdateMemoryEntryInput, ClearMemoryInput } from "@vykor/domain-contracts/memory";
import type { CommandCatalogEntry } from "../commands/commands.js";
import type { HookInfo, OutputStyleInfo } from "@vykor/domain-contracts/sessions";
export type { OutputStyleInfo } from "@vykor/domain-contracts/sessions";
import type { ProviderConnectionTestResult } from "@vykor/domain-contracts/sessions";
import type { AuthStatus, ConnectCatalogProviderInput, CustomProviderInput, ModelProviderInfo, ProviderInfo, RemoveProviderConnectionInput } from "@vykor/domain-contracts/settings";
export type { AuthStatus, ConnectCatalogProviderInput, CustomProviderInput, ModelInfo, ModelProviderInfo, ProviderInfo, RemoveProviderConnectionInput } from "@vykor/domain-contracts/settings";
export type { MemoryEntryRecord } from "@vykor/domain-contracts/memory";

/**
 * Injectable daemon settings / provider surfaces.
 * Kept separate from slash-command registries — clients mutate via resource APIs.
 */

export interface SettingsPatchResult {
  settings: Record<string, unknown>;
  restartRuntimes?: boolean;
  invalidateRuntimes?: boolean;
}

export interface SettingsService {
  get(): Promise<Record<string, unknown>> | Record<string, unknown>;
  preparePatch?(patch: Record<string, unknown>): Promise<() => Promise<SettingsPatchResult>>;
  patch(patch: Record<string, unknown>, expectedDefaultModel?: DefaultModelSettingsSnapshot):
    Promise<SettingsPatchResult> | SettingsPatchResult;
}

export interface DefaultModelSettings {
  provider: string | null;
  model: string | null;
  effort: string | null;
  disabled: boolean;
  baseUrl: string | null;
}

export interface DefaultModelSettingsSnapshot {
  settings: DefaultModelSettings;
  customProviders: unknown;
}

export interface ProviderService {
  list(): Promise<ProviderInfo[]> | ProviderInfo[];
  testConnection?(input: { provider: string; model: string }, signal?: AbortSignal): Promise<ProviderConnectionTestResult>;
  listVerifiedConnections?(): Promise<Record<string, { model: string; checkedAt: number }>>;
  invalidateConnectionChecks?(provider?: string): void;
  create?(input: CustomProviderInput): Promise<ProviderInfo> | ProviderInfo;
  update?(
    id: string,
    input: CustomProviderInput,
  ): Promise<ProviderInfo> | ProviderInfo;
  removeConnection?(id: string, input: RemoveProviderConnectionInput, context: {
    catalog: ModelService;
    bootId: string;
    closeRuntimes: () => Promise<void>;
  }): Promise<string>;
  connectCatalog?(
    id: string,
    input: ConnectCatalogProviderInput,
  ): Promise<ProviderInfo> | ProviderInfo;
  updateCatalogHeaders?(
    id: string,
    headers: Record<string, string>,
    secretHeaders?: Record<string, string | null>,
  ): Promise<ProviderInfo> | ProviderInfo;
}

export interface ModelService {
  list(options?: { refresh?: boolean; preferLocal?: boolean }): Promise<ModelProviderInfo[]> | ModelProviderInfo[];
}

export interface McpServerStatus {
  name: string;
  status: string;
  toolCount: number;
  resourceCount: number;
  command?: string;
  error?: string;
}

export type { HookInfo } from "@vykor/domain-contracts/sessions";

export interface MemoryService {
  list(input: {
    cwd: string;
  }):
    | Promise<{ directory: string; entries: MemoryEntryRecord[] }>
    | { directory: string; entries: MemoryEntryRecord[] };
  get(input: {
    cwd: string;
    id: string;
  }): Promise<MemoryEntryRecord | null> | MemoryEntryRecord | null;
  add(input: {
    cwd: string;
    content: string;
    tags?: string[];
  }): Promise<MemoryEntryRecord> | MemoryEntryRecord;
  remove(input: { cwd: string; id: string; expectedRevision?: string }): Promise<boolean> | boolean;
  update?(input: UpdateMemoryEntryInput): Promise<MemoryEntryRecord> | MemoryEntryRecord;
  clear?(input: ClearMemoryInput): Promise<{ deleted: number }> | { deleted: number };
}

export interface AuthService {
  status(): Promise<AuthStatus> | AuthStatus;
  login(input: {
    provider: string;
    apiKey?: string;
  }): Promise<{ message: string }> | { message: string };
  logout(input: {
    provider: string;
  }): Promise<{ message: string }> | { message: string };
}

export interface ContextService {
  composerCatalog?(input: { cwd: string; sessionId?: string; projectSkillRoot?: string; standaloneSkills?: readonly import("@vykor/skills").SkillDefinition[] }): Promise<{
    commands: CommandCatalogEntry[];
    plugins: PluginCatalogEntry[];
    approvalMode?: import("@vykor/agent-contracts/permissions").ApprovalMode;
    contextUsage?: import("@vykor/core/context-budget").ContextUsageSnapshot | null;
  }>;
  plugins?(input: { cwd: string }): Promise<{ plugins: PluginCatalogEntry[] }>;
  preview(input: {
    cwd: string;
  }): Promise<{ report: string }> | { report: string };
  status(input: {
    cwd: string;
  }): Promise<{ report: string }> | { report: string };
  usage(input: {
    cwd: string;
    sessionId?: string;
    refresh?: boolean;
    previousContextWindow?: number;
  }): Promise<{
    snapshot: import("@vykor/core/context-budget").ContextUsageSnapshot;
    report: string;
  }>;
}

export interface DreamStartResult {
  started: boolean;
  taskId?: string;
  reason?: string;
}

export interface DreamService {
  start(input: {
    cwd: string;
    sessionId?: string;
    preview?: boolean;
  }): Promise<DreamStartResult> | DreamStartResult;
}

export interface ProfileService {
  status(): Promise<{ report: string }> | { report: string };
  init(): Promise<{ report: string }> | { report: string };
}

export interface OutputStyleService {
  list(): Promise<OutputStyleInfo[]> | OutputStyleInfo[];
}

export interface ProjectInitService {
  init(input: {
    cwd: string;
  }): Promise<{ report: string }> | { report: string };
}

export type { PluginArchivePreview, PluginGitPreview, PluginInfo, PluginRuntimeStatus } from "@vykor/domain-contracts/plugin-apps";

export interface PluginArchiveError {
  code: string;
  message: string;
  diagnostics?: PluginInfo["diagnostics"];
}

type PluginInstallChecks = Pick<InstallLocalNativePluginInput, "beforePublish" | "validateBeforeCommit">;

export interface PluginService {
  desktopCatalog?(pageAI?: import("./plugin-kernel/catalog.js").DaemonPluginKernel["pageAI"]): Promise<import("@vykor/plugin-contracts/desktop").DesktopContributionCatalog>;
  desktopResource?(input: import("@vykor/plugin-contracts/desktop").DesktopResourceRequest & { revision?: number }):
    Promise<import("@vykor/plugin-contracts/desktop").DesktopResourceResponse>;
  marketplace?: import("./default-services/extensions/marketplace-service.js").PluginMarketplaceService;
  list(input: {
    cwd: string;
    installationState?: import("./plugin-kernel/catalog.js").DaemonPluginKernel["installationState"];
  }):
    | Promise<{ plugins: PluginInfo[]; warnings: string[] }>
    | { plugins: PluginInfo[]; warnings: string[] };
  setEnabled(input: {
    id: string;
    cwd: string;
    enabled: boolean;
    beforePublish?: PreparePluginPublication;
  }):
    | Promise<{ message: string }>
    | { message: string };
  previewLocal?(input: { cwd: string; sourcePath: string }): Promise<{
    identity: PluginArchivePreview["identity"]; sourceDigest: string; requestedPermissions: string[]; replacementRequired?: boolean;
  }>;
  installLocal?(input: {
    expectedSourceDigest?: string;
    allowSourceChange?: boolean;
    cwd: string;
    sourcePath: string;
    scope: "user";
    approvedPermissions: string[];
    link?: boolean;
  } & PluginInstallChecks): Promise<{ message: string }>;
  previewArchive?(input: {
    cwd: string;
    archivePath: string;
  }): Promise<PluginArchivePreview>;
  installArchive?(input: {
    allowSourceChange?: boolean;
    cwd: string;
    archivePath: string;
    expectedArchiveDigest: string;
    approvedPermissions: string[];
  } & PluginInstallChecks): Promise<{ message: string }>;
  previewGit?(input: {
    cwd: string;
    url: string;
    ref?: string;
  }): Promise<PluginGitPreview>;
  installGit?(input: {
    allowSourceChange?: boolean;
    cwd: string;
    url: string;
    ref?: string;
    expectedSourceDigest: string;
    approvedPermissions: string[];
  } & PluginInstallChecks): Promise<{ message: string }>;
  uninstall?(input: {
    cwd: string;
    id: string;
    beforePublish?: PreparePluginPublication;
  }): Promise<{ message: string }>;
}

export type SkillSource =
  "bundled" | "agent" | "standard" | "project" | "personal";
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
  marketplace?: SkillMarketplaceSelection;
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
export interface PreparedSkillMarketplaceInstall {
  commit(): Promise<boolean>;
  cleanup(): Promise<void>;
}
export interface SkillService {
  list(): Promise<SkillSnapshot> | SkillSnapshot;
  listMarketplace?(): Promise<SkillMarketplaceEntry[]>;
  prepareMarketplaceInstall?(input: SkillMarketplaceInstallInput): Promise<PreparedSkillMarketplaceInstall>;
  remove(input: {
    id: string;
    expectedContent: string;
  }): Promise<SkillSnapshot> | SkillSnapshot;
}

export interface AgentPersonaInfo {
  name: string;
  description: string;
  source?: string;
  model?: string;
}

export interface AgentPersonaService {
  list():
    Promise<{ agents: AgentPersonaInfo[] }> | { agents: AgentPersonaInfo[] };
}

export interface HooksService {
  list(input: {
    cwd: string;
    sessionId?: string;
  }): Promise<{ hooks: HookInfo[] }> | { hooks: HookInfo[] };
}

export interface GitService {
  diff(input: {
    cwd: string;
    full?: boolean;
  }): Promise<{ output: string }> | { output: string };
  branch(input: {
    cwd: string;
    list?: boolean;
  }): Promise<{ output: string }> | { output: string };
  status(input: {
    cwd: string;
  }): Promise<{ output: string }> | { output: string };
  commit(input: {
    cwd: string;
    message: string;
  }): Promise<{ output: string }> | { output: string };
}
