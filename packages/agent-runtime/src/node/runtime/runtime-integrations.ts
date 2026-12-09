import type { NodeRuntimeResources as RuntimeBundle, RunCapabilityView } from "./node-runtime-resources.js";
import type { Cleanup } from "./cleanup-stack.js";
import type { RunToolBinding, ToolDefinition } from "@vykor/agent-contracts";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ActiveMcpRuntimeHandle, McpRuntimeRegistry } from "@vykor/mcp";
import type {
  McpServerConfig,
  McpServerIdentity,
  Settings,
} from "@vykor/host-config";

import { loadProjectSettings, loadSettings, readMcpSettingsSource } from "@vykor/host-config";
import {
  computePluginBehaviorDigest,
  discoverInstalledNativePlugins,
  verifyInstalledNativePlugin,
  type LoadedNativePlugin,
} from "@vykor/plugins";
import {
  createMcpServerIdentity,
  McpClientManager,
  McpOAuthRuntime,
  type CapturedMcpAppResources,
} from "@vykor/mcp";
import { McpOAuthCredentialStore } from "@vykor/auth";
import type { ExecutionEnvironmentHandle } from "@vykor/environment";

import type {
  VykorAgentExtension,
  VykorExtensionDiscovery,
} from "../plugins/extensions.js";
import { createExtensionToolRegistry, discoverVykorExtensions } from "../plugins/extensions.js";
import { activateDiscoveredPlugins } from "../plugins/plugin-activation.js";
import { installAgentMemory, type AgentMemoryRuntime } from "../memory/memory-runtime.js";
import { createMcpAuthHost } from "../mcp/mcp-auth.js";
import { getInternalToolRegistry } from "./default-runtime.js";
import {
  getAppToolRegistry,
  getDelegationToolRegistry,
  getTrustedToolCatalogue,
} from "../tools/default-runtime-tools.js";
import { createPluginAppBackendCatalogue } from "../plugin-apps/plugin-app-backend-catalogue.js";
import type { PluginAppBackendCatalogue } from "../plugin-apps/plugin-app-backends.js";
import { createRunCapabilityView } from "../plugins/run-capability-view.js";
import type { PluginSelectionCandidate, PluginSelectionCatalog } from "../plugins/plugin-selection.js";
import { selectPluginInstallationWinners, type PluginCapabilityOwner } from "../plugins/plugin-capability-inventory.js";

export interface InstallRuntimeIntegrationsOptions {
  cwd: string;
  mcpSettingsRoot?: string;
  projectSkillRoot?: string;
  sessionId: string;
  settings: Settings;
  runtime: RuntimeBundle;
  discovery: VykorExtensionDiscovery;
  pluginsEnabled?: boolean;
  extensions?: VykorAgentExtension[];
  mcpServers?: Record<string, McpServerConfig>;
  memory?: AgentMemoryRuntime;
  executionEnvironment?: ExecutionEnvironmentHandle;
  /** Host-owned registry used to coordinate OAuth-driven Runtime reconnects. */
  mcpRuntimeRegistry?: McpRuntimeRegistry;
  initiallyPendingPluginIds?: readonly string[];
  isPluginMaintenancePending?(pluginId: string): boolean;
}

/** Only exact host placeholders in an installed plugin's stdio environment are substituted. */
export function resolvePluginMcpEnvironment(
  env: Record<string, string>,
  input: { cwd: string; sessionId?: string },
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      value === "${VYKOR_SESSION_ID}"
        ? createHash("sha256")
            .update(input.sessionId ?? randomUUID())
            .digest("hex")
        : value === "${VYKOR_WORKSPACE_ROOT}"
          ? input.cwd
          : value,
    ]),
  );
}

/** Install integrations that need a fully constructed RuntimeBundle. */
export async function installRuntimeIntegrations(
  options: InstallRuntimeIntegrationsOptions,
): Promise<{
  pluginSelection: PluginSelectionCatalog;
  getConnections: () => ReturnType<McpClientManager["getConnections"]>;
  retainConnectionsForRun: (view: RunCapabilityView) => () => void;
  /** Agent-internal catalogue; executable captures must never enter HTTP/Client resources. */
  pluginApps: PluginAppBackendCatalogue;
  ownedInstalledPluginIds: () => readonly string[];
  refreshInstalledPlugins: () => Promise<() => void>;
  supportsScopedMaintenance: (pluginId: string) => boolean;
  canStopInstalledPlugin: (pluginId: string, isIdle: () => Promise<boolean>) => Promise<boolean>;
  stopInstalledPlugin: (pluginId: string, scoped?: boolean) => Promise<void>;
}> {
  const { runtime } = options;
  let discovery = options.discovery;
  let inventory = discovery.pluginCapabilityInventory;
  const retiringPlugins = new Set<string>();
  const deferredInitialPlugins = new Set(options.initiallyPendingPluginIds);
  const maintenancePending = (id: string) => options.isPluginMaintenancePending?.(id) === true;
  const availableForRun = (id: string) => !maintenancePending(id) &&
    !deferredInitialPlugins.has(id) && !retiringPlugins.has(id);
  function requireSnapshot(candidate: PluginSelectionCandidate) {
    const current = inventory.plugins.get(candidate.pluginId);
    if (!current || !availableForRun(candidate.pluginId) || current.version !== candidate.version ||
        !candidate.behaviorDigest || candidate.behaviorDigest !== current.behaviorDigest)
      throw new Error(`Plugin changed during selection: ${candidate.pluginId}`);
    return current;
  }
  const pluginSelection: PluginSelectionCatalog = {
    get candidates() {
      return [...inventory.plugins.values()].filter(({ pluginId }) => availableForRun(pluginId)).map(
        ({ pluginId, displayName, description, version, behaviorDigest }) => Object.freeze({
          pluginId,
          displayName,
          description,
          version,
          behaviorDigest,
        }),
      );
    },
    validateSnapshot(candidate) {
      if (!requireSnapshot(candidate).copiedInstall)
        throw new Error(`Plugin requires target verification: ${candidate.pluginId}`);
    },
    validate: async (candidate) => {
      const current = requireSnapshot(candidate);
      const plugin = discovery.plugins.find(
        (item) => item.manifest.id === candidate.pluginId,
      );
      if (!plugin) {
        throw new Error(
          `Plugin changed during selection: ${candidate.pluginId}`,
        );
      }
      const latest = selectPluginInstallationWinners(
        await discoverInstalledNativePlugins({ cwd: options.cwd }),
      ).winners.find((item) => item.id === candidate.pluginId);
      if (
        !latest ||
        latest.scope !== current.scope ||
        latest.cachePath !== plugin.root ||
        latest.currentVersion !== current.version
      ) {
        throw new Error(`Plugin is no longer available: ${candidate.pluginId}`);
      }
      const verified = await verifyInstalledNativePlugin(latest);
      if (verified.status !== "valid")
        throw new Error(
          `Plugin permissions or installation changed: ${candidate.pluginId}`,
        );
      const packageDigest =
        verified.packageDigest ?? (await computePluginBehaviorDigest(plugin.root));
      if (packageDigest !== candidate.behaviorDigest) {
        throw new Error(`Plugin changed during selection: ${candidate.pluginId}`);
      }
    },
  };
  assertPluginMcpServerNamesAvailable(options);
  const toolActivations = new Map<string, Awaited<ReturnType<typeof activateDiscoveredPlugins>>[number]>();
  const activationCleanups = new Map<string, {
    plugin: LoadedNativePlugin;
    owner: PluginCapabilityOwner | undefined;
    callbacks: Cleanup[];
    synchronous: (() => void)[];
    publishHooks?: () => void;
  }>();
  async function stopActivation(callbacks: Cleanup[]): Promise<void> {
    const failures: unknown[] = [];
    for (let index = callbacks.length - 1; index >= 0; index--) {
      try {
        await callbacks[index]!();
        callbacks.splice(index, 1);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Plugin cleanup failed");
  }
  async function activatePlugin(plugin: LoadedNativePlugin, owner = inventory.plugins.get(plugin.manifest.id), stageHooks = false) {
    const callbacks: Cleanup[] = [];
    const synchronous: (() => void)[] = [];
    const cleanup = { plugin, owner, callbacks, synchronous, publishHooks: undefined as (() => void) | undefined };
    activationCleanups.set(plugin.manifest.id, cleanup);
    try {
      const [activation] = await activateDiscoveredPlugins({
        plugins: [plugin],
        cwd: options.cwd,
        settings: options.settings,
        environmentKind: options.executionEnvironment?.info.kind,
        toolRegistry: runtime.toolRegistry,
        hookExecutor: runtime.hookExecutor,
        addCleanup: (cleanup, cleanupSync) => {
          callbacks.push(cleanup);
          if (cleanupSync) synchronous.push(cleanupSync);
        },
        ...(stageHooks && { stageHooks: (register: () => void) => { cleanup.publishHooks = register; } }),
        onLog: (message) => process.stderr.write(`${message}\n`),
        onDiagnostic: (diagnostic) => process.stderr.write(`[plugins] ${plugin.manifest.id}: ${diagnostic.message}\n`),
      });
      toolActivations.set(plugin.manifest.id, activation!);
    } catch (error) {
      await stopActivation(callbacks);
      activationCleanups.delete(plugin.manifest.id);
      throw error;
    }
  }
  runtime.addBackendCleanup(async () => {
    const settled = await Promise.allSettled([...activationCleanups.values()].reverse().map(({ callbacks }) => stopActivation(callbacks)));
    const failures = settled.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Plugin cleanup failed");
  }, () => {
    for (const { synchronous } of [...activationCleanups.values()].reverse())
      for (const cleanup of [...synchronous].reverse()) cleanup();
  });
  for (const plugin of discovery.plugins) {
    const id = plugin.manifest.id;
    if (deferredInitialPlugins.has(id) || maintenancePending(id)) {
      deferredInitialPlugins.add(id);
      continue;
    }
    await activatePlugin(plugin);
  }
  await installProgrammaticExtensions(options);

  const mcpSettingsRoot = options.mcpSettingsRoot ?? Object.values(options.settings.mcpServers ?? {})
    .map(readMcpSettingsSource).find(source => source?.projectRoot)?.projectRoot ?? options.cwd;
  const credentialStore = new McpOAuthCredentialStore();
  const mcpOAuthRuntime = new McpOAuthRuntime({
    store: credentialStore,
    getConfiguredOAuth: async (name, config) => {
      const latest = await loadSettings(undefined, {
        includeProject: true,
        projectRoot: mcpSettingsRoot,
      });
      const current = latest.mcpServers?.[name];
      return current?.type === "http" && current.url === config.url
        ? current.oauth
        : config.oauth;
    },
  });
  const mcpManager = new McpClientManager({
    cwd: options.executionEnvironment?.workspace.executionRoot ?? options.cwd,
    settings: runtime.settings,
    sessionId: options.sessionId,
    processExecutor: runtime.processExecutor ?? options.executionEnvironment?.process,
    oauthRuntime: mcpOAuthRuntime,
  });
  const mcpLifetime = new AbortController();
  const stopMcpStartup = () => mcpLifetime.abort();
  runtime.addBackendCleanup(() => {
    stopMcpStartup();
    return mcpManager.disconnectAll();
  }, stopMcpStartup);
  const mcpServers = { ...selectMcpServersForEnvironment(
    options.mcpServers ?? options.discovery.mcpServers,
    options.executionEnvironment?.info,
  ) };
  const serverOwners = new Map(
    [...inventory.mcpServers].map(([id, owner]) => [
      owner.serverName,
      { id, ...owner },
    ]),
  );
  for (const [name, config] of Object.entries(mcpServers)) {
    const owner = serverOwners.get(name);
    if (owner && !availableForRun(owner.pluginId) && !options.mcpServers?.[name] && !options.settings.mcpServers?.[name]) {
      delete mcpServers[name];
    } else if (owner && config.type === "stdio" && config.env) {
      mcpServers[name] = {
        ...config,
        env: resolvePluginMcpEnvironment(config.env, options),
      };
    }
  }
  const projectDeclaresMcpServers = async (): Promise<boolean> => {
    const project = await loadProjectSettings(mcpSettingsRoot);
    return project?.mcpServers !== undefined;
  };
  // Where each configured server came from, recorded at session start and
  // updated as global configuration is reconciled. Only "global" servers
  // participate in global status aggregation and global reconcile.
  const connectionSources = new Map<string, McpConnectionSource>();
  const defaultSettingsScope = await projectDeclaresMcpServers() ? "project" : "global";
  for (const [serverName, config] of Object.entries(mcpServers)) {
    if (options.mcpServers?.[serverName] !== undefined) {
      connectionSources.set(serverName, "host");
      // Explicit SDK overrides are authorized by the caller, including copies of file settings.
      if (readMcpSettingsSource(config)) mcpServers[serverName] = { ...config };
    } else if (options.settings.mcpServers?.[serverName] !== undefined) {
      const source = readMcpSettingsSource(options.settings.mcpServers[serverName]);
      connectionSources.set(serverName, source?.scope ?? defaultSettingsScope);
    } else if (serverOwners.has(serverName))
      connectionSources.set(serverName, "plugin");
    else connectionSources.set(serverName, "unknown");
  }
  const connectionSource = (name: string): McpConnectionSource =>
    connectionSources.get(name) ?? (serverOwners.has(name) ? "plugin" : "unknown");
  const setConnectionSource = (
    name: string,
    source: McpConnectionSource,
  ): void => {
    connectionSources.set(name, source);
  };
  const rememberServerConfig = (
    name: string,
    config: McpServerConfig,
  ): void => {
    mcpServers[name] = config;
    setConnectionSource(name, "global");
  };
  const forgetServerConfig = (name: string): void => {
    delete mcpServers[name];
    connectionSources.delete(name);
  };
  const resolveGlobalServer = async (
    name: string,
  ): Promise<McpServerConfig | undefined> => {
    return (await loadSettings()).mcpServers?.[name];
  };

  const runtimeRegistry = options.mcpRuntimeRegistry;
  const identityFor = (name: string): McpServerIdentity | undefined => {
    const config = mcpServers[name];
    return config ? createMcpServerIdentity(name, config) : undefined;
  };
  const executionFor = (server?: McpServerConfig): ToolDefinition["execution"] => {
    return server?.type === "http" || server?.type === "sse"
      ? {
          domain: "control_plane",
          supportedEnvironments: ["local", "wsl"],
          network: true,
        }
      : { domain: "environment", supportedEnvironments: ["local", "wsl"] };
  };
  const installedMcpApps = new Map<
    string,
    { resources: CapturedMcpAppResources; tools: ToolDefinition[] }
  >();
  const commitMcpTools = (name: string, tools: ToolDefinition[]): void => {
    const config = mcpManager.getConnection(name)?.config;
    const execution = executionFor(config);
    const installed = tools.map((tool) => ({
      ...tool,
      execution,
    }));
    const resources = mcpManager.captureAppResources(name);
    runtime.toolRegistry.replaceBySource({ kind: "mcp", id: name }, installed);
    if (resources) installedMcpApps.set(name, { resources, tools: installed });
    else installedMcpApps.delete(name);
    if (config) mcpServers[name] = config;
  };
  const connectionErrors = new Map<string, string>();

  // Publish a prepared connection only while the caller's generation guard
  // still holds. The guard is re-checked after staging, right before the atomic
  // activation, so a concurrent disable/delete/address change can never publish
  // a stale connection or its tools.
  const stageAndActivate = async (
    name: string,
    config: McpServerConfig,
    guard: () => boolean,
    signal = mcpLifetime.signal,
  ): Promise<void> => {
    if (signal.aborted || !guard()) return;
    let prepared;
    try {
      prepared = await mcpManager.prepareConnection(name, config, signal);
    } catch (error) {
      // Connection setup failures are isolated per server and never fatal.
      throw new McpConnectionStageError(error);
    }
    if (signal.aborted || !guard()) {
      await mcpManager.discardPreparedConnection(prepared);
      return;
    }
    const activation = mcpManager.activatePreparedConnection(
      prepared,
      (tools) => commitMcpTools(name, tools),
    );
    if (!activation.committed) {
      await activation.discardPrepared();
      // A tool-commit conflict is a configuration error and stays fatal.
      throw activation.error;
    }
    await activation.closePrevious();
  };

  const disconnectServer = async (name: string): Promise<void> => {
    installedMcpApps.delete(name);
    runtime.toolRegistry.replaceBySource({ kind: "mcp", id: name }, []);
    await mcpManager.disconnect(name);
  };

  if (runtimeRegistry) {
    const unregister = runtimeRegistry.register(
      createMcpRuntimeHandle({
        sessionId: options.sessionId,
        cwd: options.cwd,
        identityFor,
        mcpServers,
        mcpManager,
        oauthRuntime: mcpOAuthRuntime,
        stageAndActivate,
        disconnectServer,
        registry: runtimeRegistry,
        connectionSource,
        rememberServerConfig,
        forgetServerConfig,
        projectOverridesMcpServers: projectDeclaresMcpServers,
        resolveGlobalServer,
      }),
    );
    runtime.addCleanup(() => unregister());
  }

  const startConnection = async (name: string, config: McpServerConfig, signal: AbortSignal) => {
    const previousConnection = mcpManager.getConnection(name);
    const global = connectionSource(name) === "global";
    const identity = global ? identityFor(name) : undefined;
    const generation = runtimeRegistry && identity
      ? runtimeRegistry.currentGeneration(identity)
      : 0;
    const namedGeneration = runtimeRegistry?.currentNamedGeneration(name) ?? 0;
    const guard = () => !signal.aborted && mcpServers[name] === config &&
      mcpManager.getConnection(name) === previousConnection && (!global || !runtimeRegistry ||
      (runtimeRegistry.currentNamedGeneration(name) === namedGeneration &&
        (!identity || runtimeRegistry.currentGeneration(identity) === generation)));
    try {
      await stageAndActivate(name, config, guard, signal);
    } catch (error) {
      if (!guard()) return;
      if (!(error instanceof McpConnectionStageError) && !runtimeRegistry) throw error;
      connectionErrors.set(name, error instanceof Error ? error.message : String(error));
      mcpManager.recordFailedConnection(name, config,
        error instanceof McpConnectionStageError ? error.cause : error);
    }
  };
  const starting = new Map<string, { abort: AbortController; work: Promise<void> }>();
  function startServer(name: string, config: McpServerConfig): Promise<void> {
    const abort = new AbortController();
    const work = startConnection(name, config, AbortSignal.any([mcpLifetime.signal, abort.signal])).catch((error: unknown) => {
      if (starting.get(name)?.abort === abort) starting.delete(name);
      throw error;
    });
    starting.set(name, { abort, work });
    return work;
  }
  async function settleConnections(connections: readonly Promise<void>[]): Promise<void> {
    const work = Promise.all(connections);
    // Only daemon sessions need to return before optional connections finish.
    if (runtimeRegistry && connections.length)
      await Promise.race([work, delay(1_000, undefined, { ref: false })]);
    else await work;
  }
  await settleConnections(Object.entries(filterEnabledMcpServers(mcpServers)).map(([name, config]) => startServer(name, config)));
  if (runtimeRegistry) {
    runtime.waitForPluginMcp = async (pluginIds, signal) => {
      signal.throwIfAborted();
      const ids = new Set(pluginIds);
      const connections = [...starting].flatMap(([name, connection]) => {
        const owner = serverOwners.get(name);
        return owner && ids.has(owner.pluginId) ? [connection.work] : [];
      });
      if (!connections.length) return;
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([Promise.all(connections), cancelled]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
  }

  const currentMcpConfig = (name: string): McpServerConfig | undefined => {
    const configured = mcpServers[name];
    return configured?.enabled === false ? undefined : configured;
  };
  runtime.mcpManager = mcpManager;
  runtime.mcpAuth = createMcpAuthHost({
    cwd: mcpSettingsRoot,
    settings: options.settings,
    mcpManager,
    toolRegistry: getInternalToolRegistry(runtime.toolRegistry),
    commitTools: commitMcpTools,
    currentConfig: currentMcpConfig,
  });

  installAgentMemory(options.memory, runtime.toolRegistry, runtime.queryEngine);

  runtime.createRunCapabilityView = (scope, standaloneSkills) => {
    const candidates = discovery.skillRegistry.getRunCandidates();
    const skills = (standaloneSkills
      ? [...standaloneSkills(discovery.skillRegistry.getNonPluginSkills()), ...candidates.filter(skill => skill.source === "plugin")]
      : candidates).map((definition) => {
      const owner = inventory.skills.get(definition.name);
      return { definition, path: definition.path,
        ownerPluginId: definition.source === "plugin" && owner?.path === definition.path ? owner.pluginId : undefined };
    });
    const agents = discovery.agentDefinitions.map((definition) => ({
      definition,
      ownerPluginId: definition.source === "plugin" ? inventory.agents.get(definition.name)?.pluginId : undefined,
    }));
    const preparationErrors = new Map<string, string[]>();
    for (const pluginId of typeof scope === "string"
      ? [scope]
      : (scope ?? [])) {
      const errors: string[] = [];
      preparationErrors.set(pluginId, errors);
      const plugin = discovery.plugins.find(
        (item) => item.manifest.id === pluginId,
      );
      errors.push(
        ...(plugin?.diagnostics
          .filter(
            (item) => item.severity === "error" && item.component !== "ui",
          )
          .map((item) => item.message) ?? []),
      );
      const activation = toolActivations.get(pluginId);
      if (
        inventory.plugins.get(pluginId)?.nativeToolEntries.length &&
        (!activation ||
          (activation.host?.state ?? activation.state) !== "active")
      ) {
        errors.push(
          `Native Tools: ${activation?.diagnostics.map((item) => item.message).join("; ") || "host is not active"}`,
        );
      }
      for (const {
        pluginId: owner,
        serverName,
      } of inventory.mcpServers.values()) {
        if (owner !== pluginId) continue;
        const connection = mcpManager.getConnection(serverName);
        if (connection?.status !== "connected") {
          errors.push(
            `MCP ${serverName}: ${connection?.error?.message ?? connectionErrors.get(serverName) ?? "server is not connected in this environment"}`,
          );
        } else {
          for (const error of [
            connection.toolError,
            connection.resourceError,
          ]) {
            if (error) errors.push(`MCP ${serverName}: ${error.message}`);
          }
        }
      }
    }
    // Bindings are derived from the live connections and their recorded source,
    // not from the install-time snapshot, so a reconciled add/remove/change is
    // reflected in the very next run without rebuilding the session.
    const configuredServers = Object.entries(mcpServers)
      .filter(([, definition]) => definition.enabled !== false)
      .map(([serverName, definition]) => {
        const pluginServer = serverOwners.get(serverName);
        // Name conflicts were rejected before any plugin activation or connection.
        const hostOwned = connectionSource(serverName) === "global";
        return {
          definition,
          serverName,
          serverId:
            !hostOwned && pluginServer ? pluginServer.id : `mcp:${serverName}`,
          ownerPluginId: !hostOwned ? pluginServer?.pluginId : undefined,
        };
      });
    return createRunCapabilityView(
      {
        toolRegistry: runtime.toolRegistry,
        appToolRegistry: getAppToolRegistry(runtime.toolRegistry),
        delegatableToolRegistry: getDelegationToolRegistry(
          runtime.toolRegistry,
        ),
        pluginIds: new Set([...inventory.plugins.keys()].filter(availableForRun)),
        pluginPreparationErrors: preparationErrors,
        skills,
        agents,
        mcpServers: configuredServers.flatMap(server => {
          const resources = mcpManager.captureRunResources(server.serverName);
          return resources ? [{ ...server, resources }] : [];
        }),
        mcpAuthServers: configuredServers,
      },
      typeof scope === "string" ? scope : scope?.filter(availableForRun),
    );
  };

  const pluginAppBackends = createPluginAppBackendCatalogue({
    uiEnabled: () => options.settings.plugins?.uiEnabled !== false,
    getDiscovery: () => discovery,
    pluginSelection,
    retiringPlugins,
    getTrustedTools: () => getTrustedToolCatalogue(runtime.toolRegistry),
    getNativeHost: (pluginId) => toolActivations.get(pluginId)?.host,
    getPluginMcpBackend(pluginId, serverName) {
      const owner = serverOwners.get(serverName);
      if (owner?.pluginId !== pluginId || connectionSource(serverName) !== "plugin")
        return undefined;
      return {
        serverId: owner.id,
        starting: starting.get(serverName)?.work,
        installed: installedMcpApps.get(serverName),
      };
    },
  });
  runtime.addCleanup(pluginAppBackends.close);

  async function reconcilePlugins(): Promise<() => void> {
    const next = await discoverVykorExtensions(options.cwd, options.settings, {
      pluginsEnabled: options.pluginsEnabled,
      projectSkillRoot: options.projectSkillRoot,
    });
    mcpLifetime.signal.throwIfAborted();
    assertPluginMcpServerNamesAvailable({ ...options, discovery: next });
    const nextInventory = next.pluginCapabilityInventory;
    const newPlugins = new Set<string>();
    const nextPlugins = next.plugins.filter(plugin => !maintenancePending(plugin.manifest.id)).map(plugin => {
      const id = plugin.manifest.id;
      const existing = activationCleanups.get(id);
      if (existing) {
        const before = existing.owner;
        const after = nextInventory.plugins.get(id);
        if (existing.plugin.root !== plugin.root || before?.version !== after?.version ||
            before?.behaviorDigest !== after?.behaviorDigest || before?.scope !== after?.scope)
          throw new Error(`The previous backend for plugin ${id} must stop before replacement`);
        return existing.plugin;
      }
      newPlugins.add(id);
      return plugin;
    });
    const desiredServers = selectMcpServersForEnvironment(options.mcpServers ?? next.mcpServers, options.executionEnvironment?.info);
    for (const { serverName } of nextInventory.mcpServers.values()) {
      if (Object.hasOwn(mcpServers, serverName) && connectionSource(serverName) !== "plugin")
        throw new Error(`Plugin MCP server '${serverName}' conflicts with a running host server`);
    }
    const desiredNames = new Set([...nextInventory.mcpServers.values()].map(owner => owner.serverName));
    for (const [name, owner] of serverOwners) {
      if (!desiredNames.has(name) && !activationCleanups.has(owner.pluginId)) {
        forgetServerConfig(name);
        serverOwners.delete(name);
      }
    }
    for (const [id, owner] of nextInventory.mcpServers) {
      if (!newPlugins.has(owner.pluginId)) continue;
      const existing = serverOwners.get(owner.serverName);
      if (existing && existing.pluginId !== owner.pluginId && activationCleanups.has(existing.pluginId))
        throw new Error(`Plugin MCP server '${owner.serverName}' is still owned by another backend`);
      serverOwners.set(owner.serverName, { id, ...owner });
      setConnectionSource(owner.serverName, "plugin");
    }
    const addedConnections: Promise<void>[] = [];
    for (const plugin of nextPlugins) {
      const id = plugin.manifest.id;
      if (maintenancePending(id)) continue;
      if (newPlugins.has(id)) {
        mcpLifetime.signal.throwIfAborted();
        await activatePlugin(plugin, nextInventory.plugins.get(id), true);
        deferredInitialPlugins.delete(id);
      } else if (retiringPlugins.has(id)) continue;
      for (const owner of nextInventory.mcpServers.values()) {
        if (owner.pluginId !== id) continue;
        const name = owner.serverName;
        if (starting.has(name)) continue;
        const supplied = desiredServers[name];
        if (!supplied) continue;
        const config = supplied.type === "stdio" && supplied.env
          ? { ...supplied, env: resolvePluginMcpEnvironment(supplied.env, options) }
          : supplied;
        mcpServers[name] = config;
        if (config.enabled !== false) addedConnections.push(startServer(name, config));
      }
    }
    await settleConnections(addedConnections);
    return () => {
      for (const plugin of nextPlugins) {
        const activation = activationCleanups.get(plugin.manifest.id);
        if (activation?.publishHooks) {
          activation.publishHooks();
          activation.publishHooks = undefined;
        }
      }
      const sharedSkills = options.discovery.skillRegistry;
      for (const skill of sharedSkills.getAll())
        if (skill.source === "plugin") sharedSkills.unregister(skill.commandName ?? skill.name);
      for (const skill of next.skillRegistry.getAll())
        if (skill.source === "plugin") sharedSkills.register(skill);
      for (const skill of next.skillRegistry.getNonPluginSkills())
        if (next.skillRegistry.get(skill.name) === skill) sharedSkills.register(skill);
      const definitions = options.discovery.agentDefinitions;
      definitions.splice(0, definitions.length, ...next.agentDefinitions);
      discovery = { ...next, plugins: nextPlugins };
      inventory = nextInventory;
      for (const id of newPlugins)
        if (!stoppingPlugins.has(id) && !maintenancePending(id) && activationCleanups.has(id)) retiringPlugins.delete(id);
    };
  }

  let pluginWork = Promise.resolve();
  function enqueuePluginWork<T>(work: () => Promise<T>): Promise<T> {
    const next = pluginWork.then(work);
    pluginWork = next.then(() => {}, () => {});
    return next;
  }
  let refreshWork: Promise<() => void> | undefined;
  const stoppingPlugins = new Map<string, Promise<void>>();
  function stopInstalledPlugin(pluginId: string, scoped = false): Promise<void> {
    const existing = stoppingPlugins.get(pluginId);
    if (existing) return existing;
    // A prepared view can still contain the old catalogue even when it skipped activation.
    retiringPlugins.add(pluginId);
    if (!activationCleanups.has(pluginId) && !refreshWork) return Promise.resolve();
    pluginAppBackends.revokeStaticResources(pluginId);
    const stop = async () => {
      for (const [name, owner] of serverOwners) {
        if (owner.pluginId !== pluginId || connectionSource(name) !== "plugin") continue;
        const start = starting.get(name);
        start?.abort.abort();
        // The manager retains any staged process whose shutdown could not be confirmed.
        await start?.work.catch(() => {});
        await disconnectServer(name);
        starting.delete(name);
        delete mcpServers[name];
        connectionErrors.delete(name);
        // Keep this MCP name reserved while the installation is being committed.
      }
      const activation = activationCleanups.get(pluginId);
      if (activation) await stopActivation(activation.callbacks);
      activationCleanups.delete(pluginId);
      toolActivations.delete(pluginId);
    };
    const stopping = (scoped && !refreshWork ? Promise.resolve().then(stop) : enqueuePluginWork(stop))
      .finally(() => { stoppingPlugins.delete(pluginId); });
    stoppingPlugins.set(pluginId, stopping);
    return stopping;
  }
  runtime.addCleanup(async () => {
    stopMcpStartup();
    await pluginWork.catch(() => {});
    await Promise.allSettled(stoppingPlugins.values());
    await Promise.allSettled([...starting.values()].map(({ work }) => work));
  });

  return {
    pluginSelection,
    pluginApps: pluginAppBackends.catalogue,
    ownedInstalledPluginIds: () => [...activationCleanups.keys()],
    getConnections: () => mcpManager.getConnections(),
    retainConnectionsForRun: view => mcpManager.retainCapturedConnections(
      [...view.mcpServers.values()].flatMap(server => server.resources ? [server.resources] : []),
    ),
    refreshInstalledPlugins: () => refreshWork ??= enqueuePluginWork(reconcilePlugins).finally(() => { refreshWork = undefined; }),
    supportsScopedMaintenance: pluginId => {
      const plugin = activationCleanups.get(pluginId)?.plugin ?? discovery.plugins.find(item => item.manifest.id === pluginId);
      return !plugin || Object.keys(plugin.manifest.components).every(component => component === "tools" || component === "skills");
    },
    canStopInstalledPlugin: async (pluginId, isIdle) => !activationCleanups.has(pluginId) || await isIdle(),
    stopInstalledPlugin,
  };
}

function assertPluginMcpServerNamesAvailable(
  options: InstallRuntimeIntegrationsOptions,
): void {
  const pluginServerNames = new Set<string>();
  for (const {
    serverName,
  } of options.discovery.pluginCapabilityInventory.mcpServers.values()) {
    if (
      pluginServerNames.has(serverName) ||
      options.mcpServers?.[serverName] ||
      options.settings.mcpServers?.[serverName]
    ) {
      throw new Error(
        `MCP server name '${serverName}' conflicts with another owner; independent bindings are required`,
      );
    }
    pluginServerNames.add(serverName);
  }
}

async function installProgrammaticExtensions(
  options: InstallRuntimeIntegrationsOptions,
): Promise<void> {
  const { runtime } = options;
  for (const extension of options.extensions ?? []) {
    const registeredNames: string[] = [];
    try {
      await extension.setup({
        cwd: options.cwd,
        settings: options.settings,
        skillRegistry: options.discovery.skillRegistry,
        toolRegistry: createExtensionToolRegistry(
          runtime.toolRegistry,
          registeredNames,
        ),
        hookExecutor: runtime.hookExecutor,
      });
    } catch (error) {
      for (const name of registeredNames)
        runtime.toolRegistry.unregister?.(name);
      throw error;
    }
  }
}

/** Marks a per-server connection setup failure so it can be isolated. */
class McpConnectionStageError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "McpConnectionStageError";
  }
}

/** Where a session's configured MCP server came from. */
export type McpConnectionSource =
  "global" | "project" | "plugin" | "host" | "unknown";

/** @internal Exposed for focused tests of the Runtime handle contract. */
export interface CreateMcpRuntimeHandleInput {
  sessionId: string;
  cwd: string;
  identityFor(name: string): McpServerIdentity | undefined;
  mcpServers: Record<string, McpServerConfig>;
  mcpManager: McpClientManager;
  oauthRuntime: McpOAuthRuntime;
  registry: McpRuntimeRegistry;
  stageAndActivate(
    name: string,
    config: McpServerConfig,
    guard: () => boolean,
  ): Promise<void>;
  disconnectServer(name: string): Promise<void>;
  /** Recorded source for a configured server ("unknown" when unrecorded). */
  connectionSource(name: string): McpConnectionSource;
  /** Remember the latest global config and mark the server globally owned. */
  rememberServerConfig(name: string, config: McpServerConfig): void;
  /** Drop a server that no longer exists in global settings. */
  forgetServerConfig(name: string): void;
  /** Whether the session's project settings declare `mcpServers` (whole-list override). */
  projectOverridesMcpServers(): Promise<boolean>;
  /** Latest global settings entry for `name` (ignores project settings). */
  resolveGlobalServer(name: string): Promise<McpServerConfig | undefined>;
}

/**
 * Build the narrow Runtime handle the coordinator drives.
 *
 * `synchronize` never trusts a login/logout intent: it re-reads the shared
 * credential store's final state after acquiring the identity lock and then
 * reconnects or disconnects accordingly.
 *
 * `reconcileGlobal` re-checks the latest global configuration for one server
 * name. It skips sessions whose project settings override `mcpServers` and
 * sessions whose server is plugin-owned, so a global operation never touches a
 * project or plugin connection that merely shares the name.
 */
export function createMcpRuntimeHandle(
  input: CreateMcpRuntimeHandleInput,
): ActiveMcpRuntimeHandle {
  // An identity-guarded connect must also abort if a name-keyed reconcile has
  // superseded it, otherwise a slow install-time or OAuth connect could publish
  // tools for a config that a later disable/delete/address change withdrew.
  const identityGuard =
    (
      identity: McpServerIdentity,
      generation: number,
      namedGeneration: number,
    ) =>
    () =>
      input.registry.currentGeneration(identity) === generation &&
      input.registry.currentNamedGeneration(identity.name) === namedGeneration;
  const namedGuard = (name: string, generation: number) => () =>
    input.registry.currentNamedGeneration(name) === generation;

  return {
    runtimeId: `${input.sessionId}:${randomUUID()}`,
    // Only globally-owned servers contribute to global status aggregation and
    // global OAuth synchronization. Project or plugin connections that happen to
    // share a name and URL must never be reported as the global server.
    identity: (name) =>
      input.connectionSource(name) === "global"
        ? input.identityFor(name)
        : undefined,
    getStatus: (identity) => {
      const connection = input.mcpManager.getConnection(identity.name);
      if (!connection) return "disconnected";
      if (connection.status === "connected") return "connected";
      if (connection.status === "error") return "error";
      return "disconnected";
    },
    async synchronize(identity, generation) {
      const config = input.mcpServers[identity.name];
      const current = input.identityFor(identity.name);
      if (
        !config ||
        !current ||
        current.endpointFingerprint !== identity.endpointFingerprint
      )
        return;
      const namedGeneration = input.registry.currentNamedGeneration(
        identity.name,
      );
      const generationCurrent = identityGuard(identity, generation, namedGeneration);
      const guard = () => generationCurrent() && input.connectionSource(identity.name) === "global" && input.mcpServers[identity.name] === config;
      if (!guard()) return;
      if (config.enabled === false) {
        await input.disconnectServer(identity.name);
        return;
      }

      const action = await input.oauthRuntime.getConnectionAction(
        identity.name,
        config,
      );
      if (!guard()) return;
      if (action === "ignore") return;
      if (action === "connect") {
        await input.stageAndActivate(identity.name, config, guard);
      } else {
        await input.disconnectServer(identity.name);
      }
    },
    async reconcileGlobal(name, generation) {
      const generationCurrent = namedGuard(name, generation);
      const guard = () => generationCurrent() && !["plugin", "host"].includes(input.connectionSource(name));
      if (!guard()) return;
      // Project settings replace the whole global list; global operations must
      // not touch any connection owned by such a session.
      if (await input.projectOverridesMcpServers()) return;
      // A plugin owns this name in this session. A later global entry with the
      // same name must not replace the plugin's connection or tools.
      if (!guard()) return;

      const previous = input.mcpServers[name];
      const isCurrent = (config: McpServerConfig | undefined) => guard() && input.mcpServers[name] === config;
      const desired = await input.resolveGlobalServer(name);
      if (!isCurrent(previous)) return;
      const ownsGlobal =
        input.connectionSource(name) === "global" || desired !== undefined;
      if (!ownsGlobal) return;

      // Always withdraw the old connection and tools first, then reconnect from
      // the latest config. This covers delete, address change and disable.
      await input.disconnectServer(name);
      if (!isCurrent(previous)) return;

      if (desired) {
        input.rememberServerConfig(name, desired);
        if (desired.enabled !== false)
          await input.stageAndActivate(name, desired, () => isCurrent(desired));
      } else {
        input.forgetServerConfig(name);
      }
    },
  };
}

export function selectMcpServersForEnvironment(
  servers: Record<string, McpServerConfig>,
  environment?: Pick<
    ExecutionEnvironmentHandle["info"],
    "kind" | "networkMode"
  >,
): Record<string, McpServerConfig> {
  if (!environment || environment.kind === "local") return servers;
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([, server]) =>
        server.type === "stdio" || environment.networkMode !== "none",
    ),
  );
}

/**
 * Keep the servers a new session should actually connect. `enabled: false`
 * servers stay configured (management snapshots still list them) but are
 * neither connected nor bound into the run capability view.
 */
export function filterEnabledMcpServers(
  servers: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).filter(([, config]) => config.enabled !== false),
  );
}
