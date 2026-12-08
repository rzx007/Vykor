import type { HostedAgent } from "@vykor/agent-runtime";
import type { ExecutionRuntimeOwner } from "@vykor/execution-node";
import { settingsForApprovalMode } from "@vykor/sandbox";
import { normalizeApprovalMode } from "@vykor/host-config";
import { sessionSettingsRoot } from "../runtime/session-settings-root.js";
import {
  createDefaultNodeAgent,
  type VykorAgent,
  type VykorAgentOptions,
  type AgentEffectOverrides,
  type DefaultNodeAgentOptions,
} from "@vykor/agent-runtime";
import { join, resolve } from "node:path";
import {
  getCoordinatorSystemPrompt,
  getCoordinatorTools,
  getCoordinatorUserContext,
} from "@vykor/coordinator";
import type { WorkflowRunRepository } from "@vykor/coordinator";
import type { WorkflowHost } from "@vykor/agent-runtime/node/workflow";
import { PROJECT_CONFIG_DIR_NAME } from "@vykor/host-config";
import type { ShellAdmissionPorts } from "@vykor/execution-node";
import type {
  AgentScheduleEffects,
  AgentRequestConfigurationReader,
} from "@vykor/host-config";
import type {
  AgentEffects,
  AgentEventListener,
  ContentBlock,
  ToolDefinition,
} from "@vykor/agent-contracts";
import type { McpRuntimeRegistry } from "@vykor/mcp";
import type { Settings } from "@vykor/host-config";
import type { TerminalProvider } from "@vykor/terminal";
import type { ExecutionEnvironmentHandle } from "@vykor/environment";
import { readSessionRuntimeConfig } from "../application/session/configuration/runtime-configuration.js";
import { readSessionRuntimeRevision } from "@vykor/domain-contracts/sessions";
import type { SessionMessagePartRecord, SessionMessageRecord, SessionRecord } from "@vykor/domain-contracts/sessions";

import { buildAgentTranscript } from "../application/agent/agent-transcript.js";

export interface CreateDaemonAgentContext {
  session: SessionRecord;
  history: SessionMessageRecord[];
  parts: SessionMessagePartRecord[];
  options: DefaultNodeAgentOptions;
}

/**
 * 造 Agent 的最低层缝：测试和嵌入式宿主可以自己 new，不走 createDefaultNodeAgent。
 * 真正生产路径由 loader 调 createDefaultNodeAgent。
 * 使用插件 UI 的宿主必须遵守 options.onRunCapabilities 生命周期：可靠投影
 * run.started 后交出实际准备的范围，并在终止后调用返回的释放函数。
 */
export type CreateDaemonAgent = (
  context: CreateDaemonAgentContext,
) => Promise<HostedAgent>;

export interface LoadDaemonAgentContext {
  session: SessionRecord;
  history: SessionMessageRecord[];
  parts: SessionMessagePartRecord[];
}

/**
 * AgentPool.acquireSession 用的入口：给定 durable session + 历史，返回一个已接线的活 Agent。
 * 不 submitMessage；跑 prompt 是 SessionRunExecutor 的事。
 */
export type LoadDaemonAgent = (
  context: LoadDaemonAgentContext,
) => Promise<HostedAgent & {
  restoreHistory?(context: LoadDaemonAgentContext): Promise<void>;
}>;

// Evidence from the warm Agent's actual construction, not settings re-read later.
// Host Git cannot enforce the Agent's path-read policy; only explicitly disabled
// sandboxing permits repository-wide observation. Unknown/restricted policy fails closed.
const localAgentWorkspaces = new WeakMap<VykorAgent, string>();
export function readDaemonAgentLocalWorkspace(
  agent: VykorAgent,
): string | undefined {
  return localAgentWorkspaces.get(agent);
}

export interface ResolveDaemonToolsContext {
  session: SessionRecord;
  settings?: Settings;
}

export type DaemonToolsProvider = (
  context: ResolveDaemonToolsContext,
) => Promise<ToolDefinition[]> | ToolDefinition[];

export interface DaemonAgentLoaderOptions {
  executionOwner?: ExecutionRuntimeOwner;
  prepareModelMetadata?(
    settings: Settings,
    session: SessionRecord,
  ): Promise<
    Pick<
      VykorAgentOptions,
      | "validateModelSelection"
      | "resolveReasoningEfforts"
      | "resolveModelContextWindow"
      | "resolveModelOutputLimit"
      | "resolveModelImageSupport"
    >
  >;
  /** Host-only actual Run bindings, including delegated workers; never serialized into events. */
  onRunCapabilities?: VykorAgentOptions["onRunCapabilities"];
  executionSurface?: "desktop_managed" | "cli_advanced";
  acquireEnvironment?(
    session: SessionRecord,
    settings: Settings,
  ): Promise<ExecutionEnvironmentHandle>;
  resolveReasoningEfforts?(input: {
    provider?: string;
    model?: string;
  }): Promise<string[] | undefined> | string[] | undefined;
  resolveModelContextWindow?(input: {
    provider?: string;
    model: string;
  }): Promise<number | undefined> | number | undefined;
  resolveModelOutputLimit?(input: {
    provider?: string;
    model: string;
  }): Promise<number | undefined> | number | undefined;
  settings?: Settings;
  getSettings?: () => Settings;
  getSettingsForCwd?: (cwd: string) => Promise<Settings> | Settings;
  onSettingsReloadError?: (sessionId: string, error: unknown) => void;
  /** Returns the durable record so a warm Agent can read a later selection. */
  getSession?: (sessionId: string) => SessionRecord | undefined;
  projectSkillRoot?(session: SessionRecord): string | undefined;
  createAgent?: CreateDaemonAgent;
  restoreHistoryAttachments?(context: Omit<LoadDaemonAgentContext, "parts"> & {
    availableTools: readonly string[];
    settings?: Settings;
  }): Promise<Record<string, ContentBlock[]>>;
  requestPermission?: AgentEffects["requestPermission"];
  askUserPrompt?: AgentEffects["askUserPrompt"];
  schedules?: AgentScheduleEffects;
  modelAttempts?: VykorAgentOptions["modelAttempts"];
  bindToolDispatch?: VykorAgentOptions["bindToolDispatch"];
  toolResults?: VykorAgentOptions["toolResults"];
  readAttachment?: VykorAgentOptions["readAttachment"];
  terminalProviderForSession?(session: SessionRecord): TerminalProvider;
  shellAdmissionForSession?(session: SessionRecord): ShellAdmissionPorts;
  jobArchiveForSession?: VykorAgentOptions["jobArchiveForSession"];
  workflowRepository?: WorkflowRunRepository;
  workflowHost?: WorkflowHost;
  tools?: DaemonToolsProvider;
  toolOverrides?: ToolDefinition[];
  toolDecorators?: VykorAgentOptions["toolDecorators"];
  trustedToolOverrides?: string[];
  /** Process-wide registry so OAuth login/logout can reconnect this Agent's MCP Runtimes. */
  mcpRuntimeRegistry?: McpRuntimeRegistry;
  /**
   * 生产里就是给这个 Agent 建一个投影：把模型吐出的事件写成会话记录，再推给 UI。
   * 要等 Agent 造好才能建（投影要用 agent.id），但 onEvent 在造 Agent 时就得先挂上。
   */
  createEventSink?(
    agent: VykorAgent,
    session: SessionRecord,
  ): AgentEventListener;
}

/**
 * daemon 里「durable session → 内存 Agent」的唯一翻译点。
 *
 * AgentPool 每个 session 调一次 loader；返回的 Agent 已经：
 * - 带上该会话的 cwd / 模型 / 权限 / Job / Terminal
 * - loadHistory 灌过 store 里的 transcript
 * - onEvent 接到投影（字、工具、这次跑完都从这里进会话记录，再推到窗口）
 *
 * 没有 settings 也没有 createAgent 时返回 undefined，AgentPool.configured 就是 false。
 */
export function createDaemonAgentLoader(
  options: DaemonAgentLoaderOptions,
): LoadDaemonAgent | undefined {
  if (
    !options.createAgent &&
    !options.settings &&
    !options.getSettings &&
    !options.getSettingsForCwd
  )
    return undefined;

  const readSessionSettings = async (session: SessionRecord) => {
    const settingsRoot = sessionSettingsRoot(session);
    const storedSettings = await resolveSettingsForSession(options, settingsRoot);
    const configuration = agentConfigurationFromSession(session, storedSettings);
    const settings = storedSettings
      ? settingsForApprovalMode(storedSettings, configuration.approvalMode)
      : undefined;
    return { settingsRoot, storedSettings, configuration, settings };
  };

  return async ({ session, history, parts }) => {
    const { settingsRoot, storedSettings, configuration, settings } = await readSessionSettings(session);
    if (!options.createAgent && !settings)
      throw new Error("Agent settings are not configured");

    // 投影（createEventSink）要等 Agent 造好才有。造的过程中事件可能已经来了，不能丢。
    // pendingEvents：投影还没好时的纸箱
    // eventSink：准备好的投影
    // sinkBinding：正在把纸箱倒给投影；倒完之前，新事件先等着，别插队
    let eventSink: AgentEventListener | undefined;
    let sinkBinding: Promise<void> | undefined;
    const pendingEvents: Parameters<AgentEventListener>[0][] = [];

    // 没接线权限宿主时一律拒绝，避免工具在 daemon 里默认放行写操作。
    const requestPermission =
      options.requestPermission ??
      (async () => ({
        status: "denied" as const,
        reason: "Daemon permission host is not configured",
      }));
    const askUserPrompt =
      options.askUserPrompt ??
      (async () => {
        throw new Error("Daemon question host is not configured");
      });
    const executionSession = (scope: { sessionId: string; cwd: string }): SessionRecord => {
      const owner = options.getSession
        ? options.getSession(scope.sessionId)
        : scope.sessionId === session.id ? session : undefined;
      if (!owner) throw new Error(`Execution session not found: ${scope.sessionId}`);
      if (resolve(owner.cwd) !== resolve(scope.cwd)) throw new Error("Execution session cwd mismatch");
      return owner;
    };
    const tools = (await options.tools?.({ session, settings })) ?? [];
    const modelMetadata = settings
      ? await options.prepareModelMetadata?.(settings, session)
      : undefined;
    let executionEnvironment: ExecutionEnvironmentHandle | undefined;
    const acquireExecutionEnvironment: DefaultNodeAgentOptions["executionEnvironment"] = options.acquireEnvironment
      ? async (scope) => {
          const owner = executionSession(scope);
          const acquired = await options.acquireEnvironment!(owner, scope.settings);
          if (scope.sessionId === session.id) executionEnvironment = acquired;
          return acquired;
        }
      : undefined;
    const requestConfigurationStore = createDaemonRequestConfigurationStore({
      session,
      settings,
      getSession: options.getSession,
      getSettingsForCwd: options.getSettingsForCwd
        ? () => options.getSettingsForCwd!(settingsRoot)
        : undefined,
      onSettingsReloadError: options.onSettingsReloadError,
    });
    let declaredEfforts: string[] | undefined;
    try {
      declaredEfforts = await (
        modelMetadata?.resolveReasoningEfforts ??
        options.resolveReasoningEfforts
      )?.({
        provider: configuration.provider,
        model: configuration.model ?? session.model,
      });
    } catch {
      declaredEfforts = undefined;
    }
    const chosenEffort = configuration.effort;
    const reasoningEffort =
      chosenEffort && declaredEfforts?.includes(chosenEffort)
        ? chosenEffort
        : undefined;
    const agentOptions: DefaultNodeAgentOptions = {
      executionOwner: options.executionOwner,
      workflowHost: options.workflowHost,
      jobArchiveForSession: options.jobArchiveForSession,
      ...(options.onRunCapabilities
        ? { onRunCapabilities: options.onRunCapabilities }
        : {}),
      ...(settings ? { settings } : {}),
      cwd: session.cwd,
      projectSkillRoot: options.projectSkillRoot?.(session),
      memoryRoot: settingsRoot,
      mcpSettingsRoot: settingsRoot,
      sessionId: session.id,
      ...(options.mcpRuntimeRegistry
        ? { mcpRuntimeRegistry: options.mcpRuntimeRegistry }
        : {}),
      ...(options.executionSurface
        ? { executionSurface: options.executionSurface }
        : {}),
      ...(acquireExecutionEnvironment
        ? { executionEnvironment: acquireExecutionEnvironment, ownsExecutionEnvironment: true }
        : {}),
      ...configuration,
      readApprovalMode: (sessionId) => {
        const current = options.getSession?.(sessionId);
        return current ? readSessionRuntimeConfig(current, {
          approvalMode: normalizeApprovalMode(storedSettings?.permission.mode),
        }).approvalMode : undefined;
      },
      requestConfigurationStore,
      ...(options.getSession
        ? {
            requestConfigurationStoreForSession: (sessionId: string) => {
              const childSession = options.getSession!(sessionId);
              return childSession
                ? createDaemonRequestConfigurationStore({
                    session: childSession,
                    settings,
                    getSession: options.getSession,
                    getSettingsForCwd: options.getSettingsForCwd
                      ? () =>
                          options.getSettingsForCwd!(
                            sessionSettingsRoot(childSession),
                          )
                      : undefined,
                    onSettingsReloadError: options.onSettingsReloadError,
                  })
                : undefined;
            },
          }
        : {}),
      ...(options.resolveReasoningEfforts
        ? {
            resolveReasoningEfforts: async (input) =>
              await options.resolveReasoningEfforts!(input),
          }
        : {}),
      ...(options.resolveModelContextWindow
        ? {
            resolveModelContextWindow: async (input) =>
              await options.resolveModelContextWindow!(input),
          }
        : {}),
      ...(options.resolveModelOutputLimit
        ? {
            resolveModelOutputLimit: async (input) =>
              await options.resolveModelOutputLimit!(input),
          }
        : {}),
      ...modelMetadata,
      ...(options.modelAttempts ? { modelAttempts: options.modelAttempts } : {}),
      ...(options.bindToolDispatch ? { bindToolDispatch: options.bindToolDispatch } : {}),
      ...(options.toolResults ? { toolResults: options.toolResults } : {}),
      ...(options.readAttachment ? { readAttachment: options.readAttachment } : {}),
      reasoningEffort,
      capabilityOverrides: {
        ...(options.schedules ? { schedules: options.schedules } : {}),
        ...(options.terminalProviderForSession ? { terminal: (scope: { sessionId: string; cwd: string }) => options.terminalProviderForSession!(executionSession(scope)) } : {}),
        ...(options.shellAdmissionForSession ? { backgroundShell: (scope: { sessionId: string; cwd: string }) => options.shellAdmissionForSession!(executionSession(scope)) } : {}),
        ...(options.workflowRepository
          ? { workflowRepository: options.workflowRepository }
          : {}),
      },
      effects: { requestPermission, askUserPrompt } as AgentEffectOverrides,
      ...(tools.length > 0 ? { tools } : {}),
      ...(options.toolOverrides
        ? { toolOverrides: options.toolOverrides }
        : {}),
      ...(options.toolDecorators
        ? { toolDecorators: options.toolDecorators }
        : {}),
      ...(options.trustedToolOverrides
        ? { trustedToolOverrides: options.trustedToolOverrides }
        : {}),
      ...(options.createEventSink
        ? {
            // 窗口上的字从这里来：事件 → 投影 → 会话记录 → 推给 UI。
            // 失败会打断这次跑；不是旁路看看就算了。
            onEvent: async (event) => {
              if (!eventSink) {
                pendingEvents.push(event);
                return;
              }
              await sinkBinding;
              await eventSink(event);
            },
          }
        : {}),
    };
    const hosted = options.createAgent
      ? await options.createAgent({
          session,
          history,
          parts,
          options: agentOptions,
        })
      : await (async () => {
          const node = await createDefaultNodeAgent({
            ...agentOptions,
          });
          return { agent: node, host: node.host };
        })();
    const agent = hosted.agent;
    const loadHistory = async ({ session, history, parts }: LoadDaemonAgentContext, settings?: Settings) => {
      const attachmentContent = await options.restoreHistoryAttachments?.({
        session, history, settings,
        availableTools: (hosted.host?.inspect().tools ?? []).map(tool => tool.name),
      });
      agent.loadHistory(buildAgentTranscript(history, parts, attachmentContent).messages);
    };
    try {
      // 重启 daemon / 热加载 session 时，内存 Agent 是空的；必须先灌历史再对外暴露，
      // 否则下一句 prompt 会丢上下文。
      await loadHistory({ session, history, parts }, settings);
      // Agent 有了，投影才能建。先把纸箱里攒的事件按顺序喂给它。
      eventSink = options.createEventSink?.(agent, session);
      if (eventSink && pendingEvents.length > 0) {
        const sink = eventSink;
        sinkBinding = (async () => {
          for (const event of pendingEvents) await sink(event);
          pendingEvents.length = 0;
        })();
        await sinkBinding;
        sinkBinding = undefined;
      }
      if (!options.createAgent && settings?.sandbox?.enabled === false) {
        if (
          executionEnvironment?.workspace.kind === "local" &&
          executionEnvironment.workspace.hostRoot ===
            executionEnvironment.workspace.executionRoot
        ) {
          localAgentWorkspaces.set(
            agent,
            executionEnvironment.workspace.executionRoot,
          );
        } else if (
          !executionEnvironment &&
          settings?.agentEnvironment?.kind !== "wsl"
        ) {
          localAgentWorkspaces.set(agent, session.cwd);
        }
      }
      return {
        agent,
        host: hosted.host,
        async restoreHistory(context) {
          const { settings } = await readSessionSettings(context.session);
          await loadHistory(context, settings);
        },
      };
    } catch (error) {
      try {
        await agent.close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Daemon Agent initialization and cleanup failed: ${session.id}`,
        );
      }
      throw error;
    }
  };
}

function createDaemonRequestConfigurationStore(input: {
  session: SessionRecord;
  settings: Settings | undefined;
  getSession?: (sessionId: string) => SessionRecord | undefined;
  getSettingsForCwd?: (cwd: string) => Promise<Settings> | Settings;
  onSettingsReloadError?: (sessionId: string, error: unknown) => void;
}): AgentRequestConfigurationReader {
  let lastValidSettings = input.settings;
  let lastReportedError: string | undefined;
  const read = async () => {
    const session = input.getSession?.(input.session.id) ?? input.session;
    const defaults = Array.isArray(session.metadata.runtimeDefaultFields)
      ? session.metadata.runtimeDefaultFields
      : [];
    const followsDefaultEffort = defaults.includes("effort");
    const followsDefaultMaxTurns = defaults.includes("maxTurns");
    const followsDefaultSystemPrompt = defaults.includes("systemPrompt");
    if (input.getSettingsForCwd) {
      try {
        const loaded = await input.getSettingsForCwd(session.cwd);
        if (
          followsDefaultMaxTurns &&
          (!Number.isSafeInteger(loaded.maxTurns) || loaded.maxTurns < 0)
        ) {
          throw new RangeError(
            "settings.maxTurns must be a non-negative safe integer (0 means unlimited)",
          );
        }
        if (
          loaded.fastMode !== undefined &&
          typeof loaded.fastMode !== "boolean"
        ) {
          throw new Error("settings.fastMode must be a boolean");
        }
        if (
          loaded.systemPrompt !== undefined &&
          typeof loaded.systemPrompt !== "string"
        ) {
          throw new Error("settings.systemPrompt must be a string");
        }
        lastValidSettings = loaded;
        lastReportedError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastReportedError) {
          input.onSettingsReloadError?.(session.id, error);
          lastReportedError = message;
        }
      }
    }
    const runtime = readSessionRuntimeConfig(session, {
      provider: input.settings?.provider,
      baseUrl: defaultBaseUrlForSession(session, input.settings),
      apiFormat: input.settings?.apiFormat,
      effort: followsDefaultEffort
        ? lastValidSettings?.effort
        : input.settings?.effort,
      maxTurns: followsDefaultMaxTurns
        ? lastValidSettings?.maxTurns
        : input.settings?.maxTurns,
    });
    const rawRuntime = session.metadata.runtime;
    const effortCleared =
      rawRuntime !== null &&
      typeof rawRuntime === "object" &&
      !Array.isArray(rawRuntime) &&
      (rawRuntime as Record<string, unknown>).effort === "";
    const baseUrlCleared =
      rawRuntime !== null &&
      typeof rawRuntime === "object" &&
      !Array.isArray(rawRuntime) &&
      (rawRuntime as Record<string, unknown>).baseUrl === "";
    const systemPromptCleared =
      rawRuntime !== null &&
      typeof rawRuntime === "object" &&
      !Array.isArray(rawRuntime) &&
      (rawRuntime as Record<string, unknown>).systemPrompt === "";
    return {
      revision: readSessionRuntimeRevision(session.metadata),
      configuration: {
        model: runtime.model,
        ...(runtime.provider ? { provider: runtime.provider } : {}),
        ...(baseUrlCleared
          ? { baseUrl: "" }
          : runtime.baseUrl
            ? { baseUrl: runtime.baseUrl }
            : {}),
        ...(runtime.apiFormat ? { apiFormat: runtime.apiFormat } : {}),
        ...(followsDefaultEffort && lastValidSettings?.effort !== undefined
          ? { effort: lastValidSettings.effort }
          : effortCleared
            ? { effort: "" }
            : runtime.effort !== undefined
              ? { effort: runtime.effort }
              : {}),
        ...(followsDefaultMaxTurns && lastValidSettings?.maxTurns !== undefined
          ? { maxTurns: lastValidSettings.maxTurns }
          : runtime.maxTurns !== undefined
            ? { maxTurns: runtime.maxTurns }
            : {}),
        ...(followsDefaultSystemPrompt
          ? { systemPrompt: undefined }
          : systemPromptCleared
            ? { systemPrompt: "" }
            : runtime.systemPrompt !== undefined
              ? { systemPrompt: runtime.systemPrompt }
              : {}),
        settingsPrompt: lastValidSettings?.systemPrompt,
        ...(lastValidSettings?.fastMode !== undefined
          ? { fastMode: lastValidSettings.fastMode }
          : {}),
      },
    };
  };
  return { read };
}

function defaultBaseUrlForSession(
  session: SessionRecord,
  settings: Settings | undefined,
): string | undefined {
  const selectedProvider = readSessionRuntimeConfig(session).provider;
  return selectedProvider && selectedProvider !== settings?.provider
    ? undefined
    : settings?.baseUrl;
}

/** 项目级设置优先于进程级，再退回构造时传入的静态 settings。 */
async function resolveSettingsForSession(
  options: DaemonAgentLoaderOptions,
  cwd: string,
): Promise<Settings | undefined> {
  return (
    (await options.getSettingsForCwd?.(cwd)) ??
    options.getSettings?.() ??
    options.settings
  );
}

/**
 * 把 session.metadata.runtime 和全局 settings 合成 Agent 配置。
 * 会话上存过的 model / permissionMode 覆盖默认值，这样换模型不用重建整个 daemon。
 */
function agentConfigurationFromSession(
  session: SessionRecord,
  settings: Settings | undefined,
): Partial<VykorAgentOptions> {
  const runtime = readSessionRuntimeConfig(session, {
    provider: settings?.provider,
    baseUrl: defaultBaseUrlForSession(session, settings),
    apiFormat: settings?.apiFormat,
    approvalMode: normalizeApprovalMode(settings?.permission?.mode),
    maxTurns: settings?.maxTurns,
    sessionMode: "direct",
    pluginsEnabled: settings?.plugins?.enabled ?? true,
  });
  const configuration: Partial<VykorAgentOptions> = {
    model: runtime.model,
    provider: runtime.provider,
    baseUrl: runtime.baseUrl,
    apiFormat: runtime.apiFormat,
    permissionMode: runtime.permissionMode,
    approvalMode: runtime.approvalMode,
    workMode: runtime.workMode,
    systemPrompt: runtime.systemPrompt,
    maxTurns: runtime.maxTurns,
    hostToolCeiling: runtime.allowedTools,
    disallowedTools: runtime.disallowedTools,
    effort: runtime.effort,
    // The persistent master switch is a ceiling: session metadata may disable
    // plugins, but an old session cannot re-enable them globally.
    pluginsEnabled:
      (settings?.plugins?.enabled ?? true) && (runtime.pluginsEnabled ?? true),
  };
  if (!session.parentId && runtime.sessionMode === "coordinator") {
    // coordinator 模式换一套编排 prompt + 工具白名单（Agent/Job*/Workflow），
    // 会话自己的 systemPrompt 降级成「额外说明」附录，避免盖掉协调者角色。
    configuration.systemPrompt = coordinatorSystemPrompt({
      settings,
      cwd: session.cwd,
      sessionPrompt: configuration.systemPrompt,
      hostToolCeiling:
        configuration.hostToolCeiling ?? settings?.permission.allowedTools,
    });
    configuration.roleAllowedTools = getCoordinatorTools();
  }
  return configuration;
}

function coordinatorSystemPrompt(options: {
  settings: Settings | undefined;
  cwd: string;
  sessionPrompt: string | undefined;
  hostToolCeiling: string[] | undefined;
}): string {
  const sections = [getCoordinatorSystemPrompt()];
  const mcpClients = Object.keys(options.settings?.mcpServers ?? {})
    .sort()
    .map((name) => ({ name }));
  const context = getCoordinatorUserContext(
    mcpClients,
    join(options.cwd, PROJECT_CONFIG_DIR_NAME, "scratchpad"),
    {
      enabled: true,
      hostToolCeiling: options.hostToolCeiling,
    },
  );
  if (context.workerToolsContext?.trim()) {
    sections.push(`## Runtime Context\n\n${context.workerToolsContext.trim()}`);
  }
  if (options.sessionPrompt?.trim()) {
    sections.push(
      `## Additional Session Instructions\n\n${options.sessionPrompt.trim()}`,
    );
  }
  return sections.join("\n\n");
}
