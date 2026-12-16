import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentEffects,
  AgentRunHandle,
  AgentRunScope,
  AgentRunResult,
  AgentRunContribution,
  AgentEventListener,
  ContentBlock,
  ToolDescriptor,
  ToolDefinition,
  ToolRegistrationSource,
  ToolExecutionResult,
  ToolUseBlock,
  RunToolBinding,
  AgentEventInput,
} from "@vykor/agent-contracts";
import { MemoryToolResultArchive } from "@vykor/core";
import type {
  AgentRequestConfigurationReader,
  AgentRequestConfigurationPatch,
  AgentRequestConfigurationSnapshot,
  AgentRequestConfigurationStore,
  Settings,
  HookDefinition,
} from "@vykor/host-config";
import type { McpConnection, McpRuntimeRegistry } from "@vykor/mcp";
import type { PluginAppHostInvocation, PluginAppToolOrigin } from "@vykor/plugin-contracts/runtime";
import { copyPluginAppJson, PluginAppValidationError } from "@vykor/plugin-contracts/runtime-data";
import { PLUGIN_APP_DATA_LIMITS } from "@vykor/plugin-contracts/limits";
import {
  KernelAgent,
  type VykorAgent,
  type VykorAgentSubmitOptions as KernelSubmitOptions,
  type VykorAgentRunToolOptions,
  type ModelVisibleTool,
} from "../../kernel/agent.js";
export type {
  VykorAgent,
  VykorAgentRunToolOptions,
  ModelVisibleTool,
  AgentCompactResult,
  ContextUsagePromptSource,
} from "../../kernel/agent.js";
export {
  AgentOperationConflictError,
  type VykorAgentState,
} from "../../kernel/agent-errors.js";
import { AgentOperationConflictError } from "../../kernel/agent-errors.js";
import {
  AgentChildRegistry,
  type AgentChildManager,
} from "../../kernel/children/child-agent.js";
import { AgentEventBus } from "../../kernel/event-source.js";
import type { FrameworkAgentRunToolActivity } from "../../kernel/framework-agent-run.js";
import type { AgentIdentity } from "./agent-composition.js";
import type {
  AgentCapabilityOverrides,
  AgentEffectOverrides,
  VykorAgentConfiguration,
} from "./agent-options.js";
import {
  toAgentCapabilitySnapshot,
  type AgentCapabilitySnapshot,
  type ResolvedAgentCapabilities,
} from "../capabilities/capability-resolution.js";
import type {
  AgentMemoryRuntime,
  AgentRememberOptions,
  AgentRememberResult,
} from "../memory/memory-runtime.js";
import { createMemoryRequestConfigurationStore } from "../configuration/request-configuration.js";
import { createRunCapabilityView } from "../plugins/run-capability-view.js";
import { readonlyMap } from "@vykor/agent-contracts";
import { constrainRunCapabilityTools, isRuntimeToolPermitted } from "../tools/default-runtime-tools.js";
import { renderPluginDiscoveryContext } from "../plugins/plugin-discovery-context.js";
import type {
  PluginSelectionCandidate,
  PluginSelectionCatalog,
} from "../plugins/plugin-selection.js";
import {
  PluginAppRuntime,
  type PluginAppRuntimeHost,
} from "../plugin-apps/plugin-app-runtime.js";
import type { PluginAppBackendCatalogue } from "../plugin-apps/plugin-app-backends.js";
import type {
  NodeRuntimeResources as RuntimeBundle,
  RunCapabilityView,
  NodeRunToolBinding,
} from "../runtime/node-runtime-resources.js";
import type { VykorAgentExtension } from "../plugins/extensions.js";
import type { WorkflowHost } from "../workflow/workflow-host.js";
import { prepareNodeRunTools } from "../tools/prepare-run-tools.js";
export interface VykorAgentOptions extends VykorAgentConfiguration {
  settings?: Settings;
  cwd?: string;
  sessionId?: string;
  mcpServers?: Settings["mcpServers"];
  extensions?: VykorAgentExtension[];
  childIdleTtlMs?: number;
  /** Host-owned registry that coordinates OAuth-driven MCP Runtime reconnects. */
  mcpRuntimeRegistry?: McpRuntimeRegistry;
  /** Daemon-scoped fence for an installation being replaced or removed. */
  isPluginMaintenancePending?(pluginId: string): boolean;
  pendingPluginIds?(): readonly string[];
  /** Reliable ordered host sink. A rejection fails the active framework operation. */
  onEvent?: AgentEventListener;
  /** 逐项替换或关闭默认能力；未传的项目继续使用各自默认值。 */
  capabilityOverrides?: AgentCapabilityOverrides;
  /** 宿主交互副作用；未提供审批器时 ask 会安全拒绝。 */
  effects?: AgentEffectOverrides;
}
export interface VykorAgentSubmitOptions extends KernelSubmitOptions {
  capabilityView?: RunCapabilityView;
  pluginCandidates?: readonly PluginSelectionCandidate[];
  pluginGuidance?: string;
}
export interface NodeAgentHost {
  readonly jobs: import("@vykor/jobs").AgentJobHost;
  /** Check whether the runtime rules deny a host contribution. */
  permitsHostRunTool?(definition: ToolDefinition, input?: Record<string, unknown>): Promise<boolean>;
  /** Existing session host in this root's child registry; lookup never resumes an instance. */
  resolveSessionHost(sessionId: string): NodeAgentHost | undefined;
  plugins: {
    pluginApps: PluginAppRuntimeHost;
    /** Installed plugins still owned by this runtime, including plugins that are stopping. */
    ownedInstalledPluginIds?(): readonly string[];
    /** Prepare newly installed plugins and return a commit to expose them between turns. */
    refreshInstalledPlugins?(): Promise<(() => void) | void>;
    supportsScopedMaintenance?(pluginId: string): boolean;
    isScopedMaintenanceBusy?(pluginId: string): boolean;
    canStopInstalledPlugin?(pluginId: string): Promise<boolean>;
    /** A scoped stop requires the host to pause plugin refresh and fence new uses of this ID. */
    stopInstalledPlugin?(pluginId: string, scoped?: boolean): Promise<void>;
    /** Identify backend shutdown that still needs confirmation after the Agent closes. */
    pendingBackendCleanup?(closeError?: unknown): (() => Promise<void>) | undefined;
    prepareRun(
      view: RunCapabilityView,
      snapshotOnly?: boolean,
    ): import("@vykor/agent-contracts").AgentRunPreparation;
    retainRunView?(view: RunCapabilityView): () => void;
    createRunCapabilityView(
      pluginId?: string | readonly string[],
      standaloneSkills?: Parameters<NonNullable<RuntimeBundle["createRunCapabilityView"]>>[1],
    ): RunCapabilityView;
    waitForPluginMcp?(pluginIds: readonly string[], signal: AbortSignal): Promise<void>;
    getPluginCandidates(): readonly PluginSelectionCandidate[];
    validatePluginScope(
      candidates: readonly PluginSelectionCandidate[],
      signal: AbortSignal,
      snapshotOnly?: boolean,
    ): Promise<void>;
    runPluginAppTool(
      invocation: PluginAppHostInvocation,
      options: Omit<VykorAgentRunToolOptions, "tools">,
    ): Promise<ToolExecutionResult>;
    toolOrigin(
      binding: NodeRunToolBinding | undefined,
    ): Promise<PluginAppToolOrigin | undefined>;
    getCapabilities(): AgentCapabilitySnapshot;
    listModelVisibleTools(): ModelVisibleTool[];
  };
  configuration: {
    getSnapshot(): Promise<AgentRequestConfigurationSnapshot>;
    updateConfiguration(
      patch: AgentRequestConfigurationPatch,
    ): Promise<AgentRequestConfigurationSnapshot>;
    setModel(model: string): void;
  };
  memory: {
    remember(options?: AgentRememberOptions): Promise<AgentRememberResult>;
  };
  inspect(): AgentInspection;
  readonly workflows: WorkflowHost | undefined;
}
export interface DefaultNodeAgent extends VykorAgent {
  readonly host: NodeAgentHost;
  submitMessage(
    content: string | ContentBlock[],
    options?: VykorAgentSubmitOptions,
  ): AgentRunHandle;
  runMessage(
    content: string | ContentBlock[],
    options?: VykorAgentSubmitOptions,
  ): Promise<AgentRunResult>;
}
export interface HostedAgent {
  agent: VykorAgent;
  host: NodeAgentHost | undefined;
}
export interface AgentInspection {
  model: string;
  tools: Array<{
    name: string;
    source: ToolRegistrationSource;
    overrides?: ToolRegistrationSource;
  }>;
  hooks: Array<Pick<HookDefinition, "id" | "event" | "type" | "enabled">>;
  mcpServers: Array<{
    name: string;
    status: string;
    toolCount: number;
    resourceCount: number;
    command?: string;
    error?: string;
  }>;
  sandbox?: NonNullable<RuntimeBundle["sandboxStatus"]>;
  childBudget: import("@vykor/agent-contracts").AgentChildBudgetSnapshot;
  capabilities: AgentCapabilitySnapshot;
}
export interface AssembledAgentOptions {
  outputContract?: VykorAgentConfiguration["outputContract"];
  toolResults?: VykorAgentConfiguration["toolResults"];
  runtime: RuntimeBundle;
  pluginApps?: PluginAppBackendCatalogue;
  pluginSelection?: PluginSelectionCatalog;
  ownedInstalledPluginIds?: () => readonly string[];
  refreshInstalledPlugins?: NodeAgentHost["plugins"]["refreshInstalledPlugins"];
  supportsScopedMaintenance?: NodeAgentHost["plugins"]["supportsScopedMaintenance"];
  isPluginMaintenancePending?: VykorAgentOptions["isPluginMaintenancePending"];
  canStopInstalledPlugin?: (pluginId: string, isIdle: () => Promise<boolean>) => Promise<boolean>;
  stopInstalledPlugin?: NodeAgentHost["plugins"]["stopInstalledPlugin"];
  onRunCapabilities?: VykorAgentConfiguration["onRunCapabilities"];
  modelAttempts?: VykorAgentConfiguration["modelAttempts"];
  bindToolDispatch?: VykorAgentConfiguration["bindToolDispatch"];
  sessionId: string;
  mcpConnections: () => readonly McpConnection[];
  retainMcpConnectionsForRun?: (view: RunCapabilityView) => () => void;
  memory: AgentMemoryRuntime | undefined;
  eventBus: AgentEventBus;
  effects: AgentEffects;
  identity: AgentIdentity | undefined;
  childManager: AgentChildManager;
  cleanup?: {
    close(): Promise<void>;
  };
  stopBackgroundWork?: () => Promise<void>;
  childDirectory: AgentChildRegistry;
  capabilities: ResolvedAgentCapabilities;
  jobs?: import("@vykor/jobs").AgentJobHost;
  model: string;
  workflowHost?: WorkflowHost;
  requestConfigurationStore?: AgentRequestConfigurationReader;
}
class NodeAgent extends KernelAgent implements DefaultNodeAgent {
  readonly host: NodeAgentHost;
  private readonly appRuntime: PluginAppRuntime;
  private readonly runtime: RuntimeBundle;
  private readonly toolResultArchive = new MemoryToolResultArchive();
  private readonly requestConfigurationStore: AgentRequestConfigurationReader;
  private model: string;
  private completedRunToolActivity?: FrameworkAgentRunToolActivity;
  private readonly pluginRunUses = new Map<string, number>();
  constructor(private readonly assembled: AssembledAgentOptions) {
    let self: NodeAgent;
    super({
      id: assembled.sessionId,
      cwd: assembled.childManager.cwd,
      engine: assembled.runtime.queryEngine,
      effects: assembled.effects,
      bindToolDispatch: assembled.bindToolDispatch,
      outputContract: assembled.outputContract,
      eventBus: assembled.eventBus,
      childManager: assembled.childManager,
      childDirectory: assembled.childDirectory,
      identity: assembled.identity,
      preparation: { prepare: (scope) => self.prepare(scope, {}) },
      onSettled: (_result, activity) => {
        self.completedRunToolActivity = activity ?? { toolUses: [], toolResults: [] };
      },
      prepareClose: assembled.stopBackgroundWork,
      release: async () => {
        self.appRuntime.host.clear();
        const failures: unknown[] = [];
        for (const cleanup of [
          () => assembled.cleanup?.close(),
          () => assembled.runtime.close(),
        ])
          try {
            await cleanup();
          } catch (e) {
            failures.push(e);
          }
        if (failures.length)
          throw new AggregateError(failures, "Node cleanup failed");
      },
    });
    self = this;
    this.runtime = assembled.runtime;
    this.runtime.childManager = assembled.childManager;
    this.model = assembled.model;
    this.requestConfigurationStore =
      assembled.requestConfigurationStore ??
      createMemoryRequestConfigurationStore(
        { model: this.model },
        async (next) => next,
      );
    this.appRuntime = new PluginAppRuntime(this.id, assembled.pluginApps);
    this.host = Object.freeze({
      permitsHostRunTool: async (definition: ToolDefinition, input: Record<string, unknown> = {}) =>
        isRuntimeToolPermitted(this.runtime.toolRegistry, definition) &&
        (await this.runtime.permissionChecker.checkTool(definition.name, input, definition.inputSchema)).action !== "deny",
      resolveSessionHost: (sessionId: string): NodeAgentHost | undefined => {
        if (this.state === "closed") return undefined;
        if (sessionId === this.id) return this.host;
        const child = assembled.childManager.getAgentForSession(sessionId);
        return child instanceof NodeAgent && child.state !== "closed" ? child.host : undefined;
      },
      plugins: Object.freeze({
        pluginApps: this.appRuntime.host,
        ownedInstalledPluginIds: assembled.ownedInstalledPluginIds,
        refreshInstalledPlugins: assembled.refreshInstalledPlugins,
        ...(assembled.supportsScopedMaintenance && {
          supportsScopedMaintenance: (pluginId: string) => assembled.supportsScopedMaintenance!(pluginId) &&
            !this.children.list().length,
          isScopedMaintenanceBusy: (pluginId: string) => this.pluginRunUses.has(pluginId) ||
            this.children.list().length > 0,
        }),
        ...(assembled.canStopInstalledPlugin && { canStopInstalledPlugin: (pluginId: string) => assembled.canStopInstalledPlugin!(pluginId, async () => {
          const jobs = await assembled.jobs?.list({ sessionId: this.id, includeFinished: false });
          return !jobs?.jobs.length && !jobs?.errors.length && this.state === "idle" &&
            !this.children.list().some(child => ["starting", "running", "closing"].includes(child.state));
        }) }),
        stopInstalledPlugin: assembled.stopInstalledPlugin,
        pendingBackendCleanup: (closeError?: unknown) => this.runtime.pendingBackendCleanup(closeError),
        prepareRun: (view: RunCapabilityView, snapshotOnly?: boolean) => ({
          prepare: (scope: AgentRunScope) =>
            this.prepare(scope, { capabilityView: view, explicitView: true, snapshotOnly }),
        }),
        createRunCapabilityView: this.createRunCapabilityView.bind(this),
        retainRunView: this.retainRunView.bind(this),
        waitForPluginMcp: this.runtime.waitForPluginMcp,
        getPluginCandidates: this.getPluginCandidates.bind(this),
        validatePluginScope: this.validatePluginScope.bind(this),
        runPluginAppTool: this.runPluginAppTool.bind(this),
        toolOrigin: this.appRuntime.toolOrigin.bind(this.appRuntime),
        getCapabilities: this.getCapabilities.bind(this),
        listModelVisibleTools: this.listModelVisibleTools.bind(this),
      }),
      configuration: Object.freeze({
        getSnapshot: () => this.requestConfigurationStore.read(),
        updateConfiguration: this.updateConfiguration.bind(this),
        setModel: this.setModel.bind(this),
      }),
      memory: Object.freeze({ remember: this.remember.bind(this) }),
      inspect: this.inspect.bind(this),
      workflows: assembled.workflowHost,
      jobs: (() => {
        const jobs = assembled.jobs ?? (assembled.capabilities.jobs.status === "available" ? assembled.capabilities.jobs.value : undefined);
        if (!jobs) return undefined!;
        return { list: jobs.list.bind(jobs), read: jobs.read.bind(jobs), wait: jobs.wait.bind(jobs), cancel: jobs.cancel.bind(jobs), send: (input: Parameters<import("@vykor/jobs").AgentJobHost["send"]>[0], authorization?: import("@vykor/jobs").AgentJobAuthorization) => {
          if (this.state === "closing" || this.state === "closed") return Promise.reject(new AgentOperationConflictError(this.id, this.state, "send job input"));
          if (authorization) return jobs.send(input, authorization);
          const view = this.createRunCapabilityView();
          return jobs.send(input, { ...view, tools: readonlyMap([...(view.delegatableTools ?? []), ...view.tools]) });
        } };
      })(),
    });
  }
  override submitMessage(
    content: string | ContentBlock[],
    options: VykorAgentSubmitOptions = {},
  ): AgentRunHandle {
    const candidates = Object.freeze(
      (options.pluginCandidates ?? this.getPluginCandidates()).map(
        (candidate) => Object.freeze({ ...candidate }),
      ),
    );
    const view =
      options.capabilityView ??
      this.createRunCapabilityView(
        candidates.length ? candidates.map((item) => item.pluginId) : undefined,
      );
    return super.submitMessage(content, {
      ...options,
      preparation: options.preparation ?? {
        prepare: (scope) =>
          this.prepare(scope, {
            ...options,
            capabilityView: view,
            pluginCandidates: candidates,
            explicitView: !!options.capabilityView,
          }),
      },
    });
  }
  override async canSuspend(): Promise<boolean> {
    if (!super.canSuspend()) return false;
    const jobs = await this.assembled.jobs?.list({ sessionId: this.id });
    if (jobs?.errors.length || jobs?.jobs.some(job => !["completed", "failed", "killed"].includes(job.status))) return false;
    return super.canSuspend();
  }
  override loadHistory(
    messages: import("@vykor/agent-contracts").Message[],
  ): void {
    super.loadHistory(messages);
    this.completedRunToolActivity = undefined;
  }
  override clear(): void {
    super.clear();
    this.completedRunToolActivity = undefined;
  }
  private async prepare(
    scope: AgentRunScope,
    options: VykorAgentSubmitOptions & {
      explicitView?: boolean;
      snapshotOnly?: boolean;
    },
  ) {
    let releaseView: (() => void) | undefined;
    let releaseHost: (() => void | Promise<void>) | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      if (!this.assembled.toolResults) this.toolResultArchive.releaseRun(scope.runId);
      try {
        await releaseHost?.();
      } finally {
        releaseView?.();
      }
      released = true;
    };
    try {
      const candidates = this.getPluginCandidates();
      let view =
        options.capabilityView ??
        this.createRunCapabilityView(candidates.map((c) => c.pluginId));
      releaseView = this.retainRunView(view);
      const owners =
        view.pluginIds ?? new Set(view.pluginId ? [view.pluginId] : []);
      const scoped = (options.pluginCandidates ?? candidates).filter((c) =>
        owners.has(c.pluginId),
      );
      if (options.explicitView) {
        view = constrainRunCapabilityTools(this.runtime.toolRegistry, view);
        if (this.assembled.pluginSelection) {
          for (const id of owners)
            if (!scoped.some((c) => c.pluginId === id))
              throw new Error(`Plugin owner is not available: ${id}`);
          await this.validatePluginScope(scoped, scope.signal, options.snapshotOnly);
        }
      } else {
        const available: string[] = [];
        for (const candidate of scoped)
          try {
            await this.validatePluginScope([candidate], scope.signal);
            available.push(candidate.pluginId);
          } catch {
            scope.signal.throwIfAborted();
          }
        view = this.createRunCapabilityView(available);
        const releaseFinalView = this.retainRunView(view);
        releaseView();
        releaseView = releaseFinalView;
      }
      scope.signal.throwIfAborted();
      const ids =
        view.pluginIds ?? new Set(view.pluginId ? [view.pluginId] : []);
      const accepted = scoped.filter((c) => ids.has(c.pluginId));
      view = Object.freeze({
        ...view,
        tools: prepareNodeRunTools(this.runtime, view, accepted),
      });
      const guidance = [
        renderPluginDiscoveryContext({
          candidates,
          allowedPluginIds: ids,
          capabilityView: view,
        }),
        options.pluginGuidance,
      ]
        .filter(Boolean)
        .join("\n\n");
      scope.signal.throwIfAborted();
      return {
        run: {
          tools: view.tools,
          bindToolResults: async (tools: ReadonlyMap<string, RunToolBinding>) => {
            scope.signal.throwIfAborted();
            const store = this.assembled.toolResults
              ? await this.assembled.toolResults(scope, tools)
              : this.toolResultArchive.forRun(scope, tools);
            scope.signal.throwIfAborted();
            return store;
          },
          modelAttempts: this.assembled.modelAttempts,
          bindToolDispatch: this.assembled.bindToolDispatch,
          profile: { toolResultReferences: ids.size > 0 },
          ...(guidance ? { contribution: { systemGuidance: guidance } } : {}),
        },
        afterStart: async (finalTools: ReadonlyMap<string, RunToolBinding>) => {
          const registeredTools = readonlyMap(
            [...view.tools].filter(([name, binding]) => finalTools.get(name) === binding),
          );
          const environment = this.runtime.toolFactoryOptions?.environment;
          const registration = await this.assembled.onRunCapabilities?.(
            Object.freeze({
              scope: Object.freeze({ ...scope }),
              executionEnvironment: environment && { info: environment.info, workspace: environment.workspace },
              identity: options.childRunParent === undefined ? this.assembled.identity : {
                ...(this.assembled.identity?.childId ? { childId: this.assembled.identity.childId } : {}),
                ...(options.childRunParent ? { parentSessionId: options.childRunParent.sessionId, parentRunId: options.childRunParent.runId } : {}),
              },
              capabilityView: Object.freeze({ ...view, tools: registeredTools }),
              pluginCandidates: Object.freeze(accepted),
              resolveToolAppOrigin: this.appRuntime.toolOrigin.bind(this.appRuntime),
            }),
          );
          if (typeof registration === "function") releaseHost = registration;
          await this.validatePluginScope(accepted, scope.signal, options.snapshotOnly);
          scope.signal.throwIfAborted();
        },
        release,
      };
    } catch (error) {
      try {
        await release();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "Run preparation cleanup failed",
        );
      }
      throw error;
    }
  }
  private retainRunView(view: RunCapabilityView): () => void {
    const ids = view.pluginIds ?? (view.pluginId ? [view.pluginId] : []);
    for (const id of ids) {
      if (this.assembled.isPluginMaintenancePending?.(id))
        throw new Error(`Plugin maintenance is in progress: ${id}`);
    }
    const releaseConnections = this.assembled.retainMcpConnectionsForRun?.(view);
    for (const id of ids) this.pluginRunUses.set(id, (this.pluginRunUses.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseConnections?.();
      for (const id of ids) {
        const count = this.pluginRunUses.get(id) ?? 0;
        if (count > 1) this.pluginRunUses.set(id, count - 1);
        else this.pluginRunUses.delete(id);
      }
    };
  }
  createRunCapabilityView(
    pluginId?: string | readonly string[],
    standaloneSkills?: Parameters<NonNullable<RuntimeBundle["createRunCapabilityView"]>>[1],
  ): RunCapabilityView {
    return (
      this.runtime.createRunCapabilityView?.(pluginId, standaloneSkills) ??
      createRunCapabilityView(
        { toolRegistry: this.runtime.toolRegistry },
        pluginId,
      )
    );
  }
  getPluginCandidates(): readonly PluginSelectionCandidate[] {
    return Object.freeze(
      (this.assembled.pluginSelection?.candidates ?? []).map((candidate) =>
        Object.freeze({ ...candidate }),
      ),
    );
  }
  async validatePluginScope(
    candidates: readonly PluginSelectionCandidate[],
    signal: AbortSignal,
    snapshotOnly = false,
  ): Promise<void> {
    signal.throwIfAborted();
    for (const candidate of candidates) {
      const current = this.assembled.pluginSelection?.candidates.find(
        (item) => item.pluginId === candidate.pluginId,
      );
      if (
        !current ||
        current.version !== candidate.version ||
        current.behaviorDigest !== candidate.behaviorDigest
      ) {
        throw new Error(
          `Plugin changed since scope capture: ${candidate.pluginId}`,
        );
      }
      if (snapshotOnly) {
        const validateSnapshot = this.assembled.pluginSelection?.validateSnapshot;
        if (!validateSnapshot) throw new Error("Plugin snapshot verification unavailable");
        validateSnapshot(current);
      } else {
        await this.assembled.pluginSelection!.validate(current);
      }
      signal.throwIfAborted();
    }
  }
  setModel(model: string): void {
    if (this.state !== "idle")
      throw new AgentOperationConflictError(
        this.id,
        this.state,
        "set the model",
      );
    const store = this
      .requestConfigurationStore as AgentRequestConfigurationReader & {
      replaceSynchronously?: (
        patch: AgentRequestConfigurationPatch,
      ) => AgentRequestConfigurationSnapshot;
    };
    if (!store.replaceSynchronously) {
      throw new Error("Host-owned configuration requires a session update");
    }
    store.replaceSynchronously({ model });
    this.model = model;
    this.runtime.queryEngine.setModel(model);
  }
  async updateConfiguration(
    patch: AgentRequestConfigurationPatch,
  ): Promise<AgentRequestConfigurationSnapshot> {
    if (this.state === "closing" || this.state === "closed") {
      throw new AgentOperationConflictError(
        this.id,
        this.state,
        "update configuration",
      );
    }
    if (!("update" in this.requestConfigurationStore)) {
      throw new Error("Host-owned configuration requires a session update");
    }
    const snapshot = await (
      this.requestConfigurationStore as AgentRequestConfigurationStore
    ).update(patch);
    this.model = snapshot.configuration.model;
    return snapshot;
  }
  remember(options?: AgentRememberOptions): Promise<AgentRememberResult> {
    const controller = new AbortController();
    return this.runMaintenance("remember", async () => {
      const execution = options?.execution;
      const origin = execution?.scope;
      if (origin && origin.sessionId !== this.id) throw new Error("Memory execution session does not match this agent");
      if (!this.assembled.memory) {
        return {
          skipped: true,
          reason: "memory is disabled",
          writtenIds: [],
          titles: [],
        };
      }
      const signal = origin?.signal ? AbortSignal.any([controller.signal, origin.signal]) : controller.signal;
      return await this.assembled.memory.remember({
        messages: this.getHistory(),
        apiClient: this.runtime.apiClient,
        model: this.model,
        completedRunToolActivity: this.completedRunToolActivity ?? options?.restoredRunToolActivity,
        automatic: options?.automatic,
        signal,
        execution: execution && origin
          ? {
              ...execution,
              modelAttempts: this.assembled.modelAttempts,
              scope: {
                agentId: this.id,
                sessionId: this.id,
                cwd: this.assembled.childManager.cwd,
                runId: origin.runId,
                inputId: origin.inputId ?? origin.runId,
                traceId: origin.traceId ?? origin.runId,
                signal,
              },
              emit:
                execution.emit ??
                (async (event) => {
                  await this.assembled.eventBus.emit(event, {
                    agentId: this.id,
                    sessionId: this.id,
                    runId: origin.runId,
                    ...(origin.inputId ? { inputId: origin.inputId } : {}),
                    ...(origin.traceId ? { traceId: origin.traceId } : {}),
                  });
                }),
            }
          : undefined,
      });
    }, controller);
  }
  getCapabilities(): AgentCapabilitySnapshot {
    return toAgentCapabilitySnapshot(this.assembled.capabilities);
  }
  inspect(): AgentInspection {
    return {
      model: this.model,
      tools: this.runtime.toolRegistry.getAll().flatMap((tool) => {
        const inspection = this.runtime.toolRegistry.inspect(tool.name);
        return inspection ? [inspection] : [];
      }),
      hooks: (
        ("getAll" in this.runtime.hookExecutor
          ? (
              this.runtime
                .hookExecutor as import("@vykor/host-config").RegisteredHookExecutor
            ).getAll?.()
          : []) ?? []
      ).map((hook) => ({
        id: hook.id,
        event: hook.event,
        type: hook.type,
        enabled: hook.enabled,
      })),
      mcpServers: this.assembled.mcpConnections().map(toMcpInspection),
      childBudget: this.assembled.childManager.getBudgetSnapshot(),
      capabilities: this.getCapabilities(),
      ...(this.runtime.sandboxStatus
        ? { sandbox: this.runtime.sandboxStatus }
        : {}),
    };
  }
  listModelVisibleTools(): ModelVisibleTool[] {
    return this.runtime.toolRegistry.getAll().map((tool) => {
      const inspection = this.runtime.toolRegistry.inspect(tool.name);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.safeToRetry === undefined
          ? {}
          : { safeToRetry: tool.safeToRetry }),
        source: inspection?.source ?? { kind: "runtime" },
      };
    });
  }
  private async runPluginAppTool(
    value: PluginAppHostInvocation,
    options: Omit<VykorAgentRunToolOptions, "tools">,
  ): Promise<ToolExecutionResult> {
    const invocation: PluginAppHostInvocation = { binding: structuredClone(value.binding), lease: structuredClone(value.lease),
      toolName: value.toolName, args: copyPluginAppJson(value.args, PLUGIN_APP_DATA_LIMITS.maxArgsBytes) as PluginAppHostInvocation["args"] };
    if (!invocation.args || Array.isArray(invocation.args) || typeof invocation.args !== "object") throw new PluginAppValidationError("plugin_app_invalid_request");
    const app = invocation.binding;
    if (
      app.agentId !== this.id ||
      app.sessionId !== this.id ||
      options.scope.sessionId !== this.id ||
      options.scope.agentId !== this.id
    )
      throw new Error("plugin_app_scope_invalid");
    await this.runtime.waitForPluginMcp?.([app.pluginId], options.signal ?? options.scope.signal);
    const prepared = await this.appRuntime.prepare(
      invocation,
      this.createRunCapabilityView(app.pluginId),
    );
    const toolUse: ToolUseBlock = {
      type: "tool_use",
      id: `app_tool_${options.scope.runId}`,
      name: prepared.name,
      input: invocation.args,
    };
    const savedArgs = structuredClone(invocation.args),
      savedInvocation = structuredClone(invocation);
    const candidate = this.getPluginCandidates().find(
      (c) => c.pluginId === app.pluginId,
    );
    const release = this.retainRunView(prepared.capabilityView);
    try {
      if (candidate)
        await this.validatePluginScope(
          [candidate],
          options.signal ?? options.scope.signal,
        );
      return await this.runTool(toolUse, {
        ...options,
        tools: readonlyMap([[prepared.name, prepared.binding]]),
        confirmTool: async (input) => {
          if (
            !isDeepStrictEqual(value.binding, savedInvocation.binding) ||
            !isDeepStrictEqual(value.lease, savedInvocation.lease) ||
            value.toolName !== savedInvocation.toolName ||
            prepared.policy.confirmation !== "granted" ||
            input.scope.runId !== options.scope.runId ||
            input.scope.sessionId !== this.id ||
            input.scope.agentId !== this.id ||
            input.toolUse.id !== toolUse.id ||
            input.toolUse.name !== prepared.name ||
            input.binding.definitionIdentity !==
              prepared.binding.definitionIdentity ||
            input.binding.definition.execute !==
              prepared.binding.definition.execute ||
            !isDeepStrictEqual(input.toolUse.input, savedArgs)
          )
            return false;
          const fresh = await this.appRuntime.prepare(
            savedInvocation,
            this.createRunCapabilityView(savedInvocation.binding.pluginId),
          );
          return (
            fresh.policy.confirmation === "granted" &&
            fresh.binding.definitionIdentity ===
              prepared.binding.definitionIdentity &&
            fresh.binding.definition.execute ===
              prepared.binding.definition.execute &&
            isDeepStrictEqual(fresh.policy, prepared.policy)
          );
        },
        onToolEvent: async (event) => {
          if (
            event.type === "domain.event" &&
            event.data.name === "tool.lifecycle" &&
            event.data.payload?.phase === "running"
          )
            await this.appRuntime.host.assertTool(savedInvocation);
          await options.onToolEvent?.(event);
        },
      });
    } finally {
      release();
    }
  }
}
export function createAssembledAgent(
  options: AssembledAgentOptions,
): DefaultNodeAgent {
  return new NodeAgent(options);
}
function toMcpInspection(
  connection: McpConnection,
): AgentInspection["mcpServers"][number] {
  return {
    name: connection.name,
    status: connection.status,
    toolCount: connection.tools.length,
    resourceCount: connection.resources.length,
    command: connection.config.command
      ? `${connection.config.command} ${(connection.config.args ?? []).join(" ")}`.trim()
      : connection.config.url,
    ...(connection.error ? { error: connection.error.message } : {}),
  };
}
