import {
  NodeChildManager,
  type NodeChildManagerOptions,
} from "../children/node-child-manager.js";
import type { AgentChildManager } from "../../kernel/children/child-agent.js";
import type { NodeRuntimeResources } from "../runtime/node-runtime-resources.js";
import type { AgentRequestConfigurationReader } from "@vykor/host-config";
import type { ExecutionRuntimeOwner } from "@vykor/execution-node";
import type { TerminalProvider } from "@vykor/terminal";
import type { TeamRegistry } from "@vykor/coordinator/teams";
import type { WorkflowHostDirectory } from "../workflow/workflow-host-directory.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { McpRuntimeRegistry } from "@vykor/mcp";
import type { McpServerConfig, Settings } from "@vykor/host-config";
import { getSkillsDir, loadSettings } from "@vykor/host-config";
import type { McpClientManager } from "@vykor/mcp";

import { createWorkspaceBinding } from "@vykor/environment";
import type { ExecutionEnvironmentHandle } from "@vykor/environment";
import {
  createExecutionEnvironment,
  hostPathToWslPath,
  resolveExecutionEnvironmentConfig,
  settingsForApprovalMode,
} from "@vykor/sandbox";
import { normalizeApprovalMode } from "@vykor/host-config";
import { createEnvironmentFileSystem } from "@vykor/tools";

import type {
  AgentCapabilityOverrides,
  AgentEffectOverrides,
  VykorAgentConfiguration,
} from "./agent-options.js";
import type { ResolvedAgentCapabilities } from "../capabilities/capability-resolution.js";
import type { AgentChildRegistry } from "../../kernel/children/child-agent.js";
import {
  CleanupStack,
  cleanupAfterInitializationFailure,
} from "../runtime/cleanup-stack.js";
import type { DefaultNodeTerminalResolution } from "../environment/default-node-terminal.js";
import { resolveDefaultAgentCapabilities } from "../capabilities/default-agent-capabilities.js";
import { createVykorRuntime } from "../runtime/default-runtime.js";
import type { AgentEventBus } from "../../kernel/event-source.js";
import {
  discoverVykorExtensions,
  type VykorAgentExtension,
} from "../plugins/extensions.js";
import type { AgentMemoryRuntime } from "../memory/memory-runtime.js";
import { installRuntimeIntegrations } from "../runtime/runtime-integrations.js";
import { createMemoryRequestConfigurationStore } from "../configuration/request-configuration.js";
import type { PluginSelectionCatalog } from "../plugins/plugin-selection.js";
import type { PluginAppBackendCatalogue } from "../plugin-apps/plugin-app-backends.js";

interface AgentCompositionOptions extends VykorAgentConfiguration {
  settings?: Settings;
  cwd?: string;
  sessionId?: string;
  mcpServers?: Record<string, McpServerConfig>;
  extensions?: VykorAgentExtension[];
  childIdleTtlMs?: number;
  mcpRuntimeRegistry?: McpRuntimeRegistry;
  isPluginMaintenancePending?(pluginId: string): boolean;
  pendingPluginIds?(): readonly string[];
  capabilityOverrides?: AgentCapabilityOverrides;
  effects?: AgentEffectOverrides;
}

export interface AgentIdentity {
  childId?: string;
  parentSessionId?: string;
  parentRunId?: string;
}

export interface AgentCompositionContext {
  runCatalogue: import("../capabilities/node-run-catalogue.js").NodeRunCatalogue;
  teams: TeamRegistry;
  workflowHosts: WorkflowHostDirectory;
  ownsWorkflowHosts?: boolean;
  executionOwner: ExecutionRuntimeOwner;
  ownsExecutionOwner?: boolean;
  eventBus: AgentEventBus;
  childDirectory: AgentChildRegistry;
  identity?: AgentIdentity;
  createAgent: NodeChildManagerOptions["createAgent"];
  resolveDefaultTerminal(input: {
    override: TerminalProvider | false | undefined;
    cwd: string;
    sessionId: string;
  }): Promise<DefaultNodeTerminalResolution>;
}

export interface AgentComposition {
  workflowHost?: import("../workflow/workflow-host.js").WorkflowHost;
  stopBackgroundWork: () => Promise<void>;
  runtime: NodeRuntimeResources;
  pluginApps: PluginAppBackendCatalogue;
  pluginSelection: PluginSelectionCatalog;
  ownedInstalledPluginIds: () => readonly string[];
  refreshInstalledPlugins: () => Promise<() => void>;
  supportsScopedMaintenance: (pluginId: string) => boolean;
  isPluginMaintenancePending?: AgentCompositionOptions["isPluginMaintenancePending"];
  canStopInstalledPlugin: (pluginId: string, isIdle: () => Promise<boolean>) => Promise<boolean>;
  stopInstalledPlugin: (pluginId: string, scoped?: boolean) => Promise<void>;
  sessionId: string;
  mcpConnections: () => ReturnType<McpClientManager["getConnections"]>;
  retainMcpConnectionsForRun: (view: import("../runtime/node-runtime-resources.js").RunCapabilityView) => () => void;
  memory: AgentMemoryRuntime | undefined;
  childManager: AgentChildManager;
  capabilities: ResolvedAgentCapabilities;
  jobs: import("@vykor/jobs").AgentJobHost;
  model: string;
  requestConfigurationStore: AgentRequestConfigurationReader;
  cleanup: CleanupStack;
}

export async function composeVykorAgent(
  options: AgentCompositionOptions,
  internal: AgentCompositionContext,
): Promise<AgentComposition> {
  const cleanup = new CleanupStack();
  if (internal.ownsExecutionOwner)
    cleanup.add(() => internal.executionOwner.close(), internal.executionOwner);
  if (internal.ownsWorkflowHosts)
    cleanup.add(() => internal.workflowHosts.close(), internal.workflowHosts);
  const rollback = new CleanupStack();
  rollback.add(() => cleanup.close(), cleanup);
  try {
    return await composeVykorAgentInternal(
      options,
      internal,
      cleanup,
      rollback,
    );
  } catch (error) {
    return await cleanupAfterInitializationFailure(rollback, error);
  }
}

async function composeVykorAgentInternal(
  options: AgentCompositionOptions,
  internal: AgentCompositionContext,
  cleanup: CleanupStack,
  rollback: CleanupStack,
): Promise<AgentComposition> {
  const initiallyPendingPluginIds = options.pendingPluginIds?.();
  const cwd = options.cwd ?? process.cwd();
  const settings = settingsForApprovalMode(
    options.settings ?? (await loadSettings({})),
    options.approvalMode ??
      normalizeApprovalMode(
        options.permissionMode ?? options.settings?.permission.mode,
      ),
  );
  const sessionId = options.sessionId ?? `agent_session_${randomUUID()}`;
  const environmentLease = await acquireNodeExecutionEnvironment(options, { sessionId, cwd, settings });
  let activeRuntime: NodeRuntimeResources | undefined;
  rollback.add(() => {
    if (activeRuntime) return activeRuntime.close();
    if (environmentLease?.owned) return environmentLease.handle.release();
  });
  const executionEnvironment = environmentLease?.source === "desktop"
    ? { ...environmentLease.handle, files: createEnvironmentFileSystem(environmentLease.handle) }
    : environmentLease?.handle;
  if (
    executionEnvironment &&
    resolve(executionEnvironment.workspace.hostRoot) !== resolve(cwd)
  ) {
    throw new Error(
      `Execution environment workspace does not match session cwd: ${sessionId}`,
    );
  }
  const discovery = await discoverVykorExtensions(cwd, settings, {
    pluginsEnabled: options.internalTextOnly ? false : options.pluginsEnabled,
    projectSkillRoot: options.projectSkillRoot,
  });
  for (const warning of discovery.warnings) {
    process.stderr.write(`[plugins] ${warning}\n`);
  }
  const {
    capabilities, childManager, jobs, memory, workflowHost, workflowTool,
  } = await resolveDefaultAgentCapabilities({
    runCatalogue: internal.runCatalogue,
    workflowHosts: internal.workflowHosts,
    agentDefinitions: discovery.agentDefinitions,
    settings,
    executionOwner: internal.executionOwner,
    configuration: options,
    configurationForChild: () => {
      const applied =
        activeRuntime?.queryEngine.getAppliedRequestConfiguration?.();
      return {
        ...options,
        approvalMode: activeRuntime?.getExplicitApprovalMode?.() ?? options.approvalMode,
        workMode:
          activeRuntime?.permissionChecker.getMode?.() === "plan"
            ? "plan"
            : options.workMode,
        permissionMode:
          activeRuntime?.permissionChecker.getMode?.() ??
          options.permissionMode ??
          settings.permission.mode,
        ...(applied
          ? {
              model: applied.model,
              provider: applied.provider,
              baseUrl: applied.baseUrl,
              effort: applied.effort,
              reasoningEffort: applied.reasoningEffort,
            }
          : {}),
      };
    },
    capabilityOverrides: options.capabilityOverrides,
    effects: options.effects,
    cwd,
    sessionId,
    childIdleTtlMs: options.childIdleTtlMs,
    eventBus: internal.eventBus,
    childDirectory: internal.childDirectory,
    createAgent: internal.createAgent,
    resolveDefaultTerminal: internal.resolveDefaultTerminal,
    cleanup,
  });
  const requestConfigurationStore =
    options.requestConfigurationStore ??
    createMemoryRequestConfigurationStore(
      {
        model: options.model ?? settings.model,
        ...((options.provider ?? settings.provider)
          ? { provider: options.provider ?? settings.provider }
          : {}),
        ...((options.baseUrl ?? settings.baseUrl)
          ? { baseUrl: options.baseUrl ?? settings.baseUrl }
          : {}),
        ...((options.apiFormat ?? settings.apiFormat)
          ? { apiFormat: options.apiFormat ?? settings.apiFormat }
          : {}),
        ...((options.effort ?? settings.effort)
          ? { effort: options.effort ?? settings.effort }
          : {}),
      },
      async (next) => next,
    );

  const runtime = await createVykorRuntime({
    runCatalogue: internal.runCatalogue,
    teams: internal.teams,
    workflowTool,
    executionOwner: internal.executionOwner,
    settings,
    cwd,
    sessionId,
    configuration: options,
    capabilities,
    executionEnvironment,
    ownsExecutionEnvironment: environmentLease?.owned,
    skillRegistry: discovery.skillRegistry,
    agentDefinitions: discovery.agentDefinitions,
    requestConfigurationStore,
  });
  activeRuntime = runtime;

  const integrations = await installRuntimeIntegrations({
    cwd,
    mcpSettingsRoot: options.mcpSettingsRoot,
    projectSkillRoot: options.projectSkillRoot,
    sessionId,
    settings,
    runtime,
    discovery,
    initiallyPendingPluginIds,
    isPluginMaintenancePending: options.isPluginMaintenancePending,
    pluginsEnabled: options.internalTextOnly ? false : options.pluginsEnabled,
    extensions: options.internalTextOnly ? [] : options.extensions,
    mcpServers: options.internalTextOnly ? {} : options.mcpServers,
    memory,
    executionEnvironment,
    mcpRuntimeRegistry: options.internalTextOnly
      ? undefined
      : options.mcpRuntimeRegistry,
  });

  return {
    workflowHost,
    stopBackgroundWork: () =>
      workflowTool?.close() ?? Promise.resolve(),
    runtime,
    pluginSelection: integrations.pluginSelection,
    pluginApps: integrations.pluginApps,
    ownedInstalledPluginIds: integrations.ownedInstalledPluginIds,
    refreshInstalledPlugins: integrations.refreshInstalledPlugins,
    supportsScopedMaintenance: integrations.supportsScopedMaintenance,
    isPluginMaintenancePending: options.isPluginMaintenancePending,
    canStopInstalledPlugin: integrations.canStopInstalledPlugin,
    stopInstalledPlugin: integrations.stopInstalledPlugin,
    sessionId,
    mcpConnections: integrations.getConnections,
    retainMcpConnectionsForRun: integrations.retainConnectionsForRun,
    memory,
    childManager,
    jobs,
    capabilities,
    model: options.model ?? settings.model,
    requestConfigurationStore,
    cleanup,
  };
}

async function acquireNodeExecutionEnvironment(
  options: AgentCompositionOptions,
  scope: { sessionId: string; cwd: string; settings: Settings },
): Promise<{
  handle: ExecutionEnvironmentHandle;
  source: "host" | "desktop";
  owned: boolean;
} | undefined> {
  if (options.executionEnvironment) {
    const handle = await options.executionEnvironment(scope);
    if (!handle) {
      throw new Error(`Execution environment factory returned no lease: ${scope.sessionId}`);
    }
    return { handle, source: "host", owned: options.ownsExecutionEnvironment === true };
  }
  if (options.executionSurface !== "desktop_managed") return;

  const { cwd, sessionId, settings } = scope;
  const config = resolveExecutionEnvironmentConfig({ surface: "desktop_managed", cwd, settings });
  const handle = await createExecutionEnvironment({
    config,
    settings,
    sessionId,
    binding: createAgentWorkspaceBinding(cwd, config.kind),
    userSkillsRoot: getSkillsDir(),
  });
  return { handle, source: "desktop", owned: true };
}

export function createAgentWorkspaceBinding(
  cwd: string,
  kind: "local" | "wsl",
) {
  return createWorkspaceBinding({
    kind,
    hostRoot: cwd,
    executionRoot: kind === "wsl" ? hostPathToWslPath(cwd) : cwd,
  });
}
