import { hostedContextUsageAgent } from "../../context-usage/assemble-session-context-usage.js";
import type { AutoReviewMode } from "@vykor/domain-contracts/approvals";
import { INTERACTIVE_UI_REPLY_FORMAT } from "@vykor/domain-contracts/inputs";
import type { SessionInputRecord, SessionRecord } from "@vykor/domain-contracts/sessions";
import { isOrdinarySessionReadTarget, readSessionModelRetryState, readSessionRuntimeRevision } from "@vykor/domain-contracts/sessions";
import { resolveRunPluginSelection } from "../plugins/session-plugin-selection.js";
import type { ProviderInputCapabilities } from "@vykor/api";
import { PluginPreparationError, type NodeAgentHost } from "@vykor/agent-runtime";
import { buildInteractiveUiPrompt } from "@vykor/prompts";
import {
  createGoalRunContribution,
  type GoalRunBinding,
} from "../../goals/goal-run-contribution.js";
import type { GoalReadSnapshot } from "../../goals/goal-read-tool.js";
import {
  isAgentExecutionLimitError,
  ModelRequestFailure,
  type AgentExecutionLimits,
  type AgentRunToolContribution,
  type ToolDefinition,
} from "@vykor/agent-contracts";
import { type ContentBlock } from "@vykor/agent-contracts";
import { type ModelInputCapabilities } from "@vykor/host-config";
import type { GoalOperations, SessionStore } from "@vykor/services";

import type { ObservabilityEvent } from "../../../shared/observability.js";
import {
  RunInterruptedError,
  type SessionRunWorkContext,
} from "../../../runtime/run-coordinator.js";
import type { AgentPool } from "../../agent/agent-pool.js";
import type { SessionAutoReviewService } from "../../auto-review/session-auto-review-service.js";
import { RunStallWatchdog } from "./run-stall-watchdog.js";
import { readStoredOutputSchema } from "./run-admission-work.js";
import { readCompletionCheckCommand } from "./completion-check-command.js";
import { readSessionObservationGrant, type SessionObservationGrant } from "./session-observation-grant.js";
import type { SessionDiscoveryTool } from "./session-discovery-tool.js";
import { createPersonalMemoryEditTool } from "./personal-memory-tool.js";
import type { SessionPostRunMaintenance } from "../maintenance/session-post-run-maintenance.js";
import type { SessionEventPublisher } from "../transcript/session-event-publisher.js";
import type { SessionTranscriptProjection } from "../transcript/transcript-projection.js";
import type {
  AttachmentRoutingDecision,
  AttachmentRoutingError,
  NativeAttachmentRouteResult,
  RouteAttachmentBatchInput,
} from "../../attachments/routing/attachment-routing-types.js";
import type { SessionAttachmentResources } from "../../attachments/resources/session-attachment-resources.js";
import {
  applyMaterializedSessionInput,
  materializeSessionInput,
  capturedSessionSkillCatalog,
  type SessionInputSkillCatalog,
} from "../interactions/session-input-materializer.js";
import { conversationContextCatalog } from "../transcript/session-conversation-context.js";
import type { ContextUsageCache } from "../../context-usage/context-usage-cache.js";
import type { SessionContextUsageAgent } from "../../context-usage/assemble-session-context-usage.js";
import {
  captureAutoReviewBaseline,
  reviewAutoReview,
  settleUnreviewedAutoReview,
} from "./run-auto-review.js";
import type { SessionWorkspaceChanges } from "./session-workspace-changes.js";
import type { createSkillInstallCommand } from "../../skills/skill-install-command.js";

const ATTACHMENT_LEASE_TTL_MS = 2 * 60 * 1_000;
const ATTACHMENT_LEASE_RENEW_INTERVAL_MS = 30 * 1_000;
const DEFAULT_RUN_STALL_TIMEOUT_MS = 10 * 60 * 1_000;
const DEFAULT_RUN_STALL_CHECK_INTERVAL_MS = 30 * 1_000;

export interface SessionRunExecutorContext {
  data: Pick<
    SessionStore,
    | "conversations"
    | "conversationTransactions"
    | "permissions"
    | "runs"
    | "sessions"
    | "transaction"
  >;
  attachments: Pick<
    SessionStore["attachments"],
    | "acquireAttachmentLeases"
    | "renewAttachmentLeases"
    | "releaseAttachmentLeases"
  >;
  goals: Pick<GoalOperations, "getGoal">;
  createSessionObservationTool?(input: ExecuteSessionRunInput, grant: SessionObservationGrant): ToolDefinition;
  createSessionDiscoveryTool?(input: ExecuteSessionRunInput & { cwd: string }): SessionDiscoveryTool | undefined;
  createSessionHandoffTool?(input: ExecuteSessionRunInput): ToolDefinition | undefined;
  handoffProgress?(sessionId: string): string | undefined;
  createComputerTool?(input: ExecuteSessionRunInput): AgentRunToolContribution | undefined;
  takePersonalMemorySource?(runId: string): (() => void) | undefined;
  releasePersonalMemorySource?(runId: string): void;
  createSkillInstallCommand?(input: SessionInputRecord, session: SessionRecord,
    permitsTool: (tool: ToolDefinition, args: Record<string, unknown>) => Promise<boolean>,
  ): ReturnType<typeof createSkillInstallCommand>;
  isChannelSession?(sessionId: string): boolean;
  checkGoalExecution?(goalId: string, objectiveVersion: number): void;
  checkGoalRunExecution?(
    goalId: string,
    objectiveVersion: number,
    runId: string,
    boundary: string,
    tool?: { toolName: string; toolAttemptId: string },
  ): void;
  readGoalSnapshot?(
    goalId: string,
    objectiveVersion: number,
    runId: string,
  ): Promise<GoalReadSnapshot>;
  submitGoalUpdate?(
    goalId: string,
    objectiveVersion: number,
    runId: string,
    input: Record<string, unknown>,
  ): Promise<{ recorded: true }>;
  agentPool: Pick<
    AgentPool,
    "configured" | "acquireHostedSessionForRun" | "closeIfStale"
  >;
  events: Pick<SessionEventPublisher, "checkpoint" | "publishSince">;
  transcriptProjection: Pick<
    SessionTranscriptProjection,
    "finalizeRunParts" | "projectAttachmentTransformations"
  >;
  resolveCapabilities?(session: SessionRecord): Promise<{
    modelCapabilities: ModelInputCapabilities;
    providerCapabilities: ProviderInputCapabilities;
  }>;
  routeAttachments?(
    input: RouteAttachmentBatchInput,
  ): Promise<NativeAttachmentRouteResult>;
  traceIdForRun(runId: string): string;
  log(event: ObservabilityEvent): void;
  /**
   * Persisted risk-based auto review. Optional so tests and unwired daemons keep
   * running; it is only ever called in its own try/catch and never changes the
   * parent Run's terminal status.
   */
  autoReview?: Pick<
    SessionAutoReviewService,
    "captureBaseline" | "reviewCompletedRun" | "settleUnreviewedRun"
  >;
  resolveAutoReviewMode?(cwd: string): Promise<AutoReviewMode>;
  workspaceChanges?: Pick<SessionWorkspaceChanges, "capture" | "settle">;
  resolveLocalExecutionCwd?(
    agent: Awaited<ReturnType<AgentPool["acquireSession"]>>,
  ): string | undefined;
  postRunMaintenance?: Pick<SessionPostRunMaintenance, "run">;
  attachmentResources?: Pick<SessionAttachmentResources, "materializeRun">;
  attachmentOcrAvailable?: boolean;
  /** Invalidate / refresh session context-usage cache on run terminal states. */
  contextUsageCache?: Pick<ContextUsageCache, "invalidate">;
  refreshContextUsage?: (
    sessionId: string,
    agent: SessionContextUsageAgent,
    skills?: Array<{ name: string; description: string }>,
  ) => Promise<void>;
  /** Read the cwd catalog for hosts that do not provide a captured Run view. */
  resolveSkillCatalog?(
    session: SessionRecord,
  ): Promise<SessionInputSkillCatalog>;
  resolveStandaloneSkills?(session: SessionRecord): Parameters<NodeAgentHost["plugins"]["createRunCapabilityView"]>[1];
  /** 无进展看门狗：超过该时长没有记录更新且没有运行中的任务或工具时中断 run（默认 10 分钟）。 */
  stallTimeoutMs?: number;
  /** 无进展看门狗检查周期（默认 30 秒）。 */
  stallCheckIntervalMs?: number;
}

export interface ExecuteSessionRunInput {
  sessionId: string;
  inputId: string;
  runId: string;
}

/**
 * 把一条已经入队的 durable run 交给内存里的 Agent 真正执行。
 *
 * 调用方是 SessionRunCoordinator：每个 session 一条车道，轮到这条 run 时才会进来。
 * HTTP admitPrompt 此时已经返回 202；这里的 await 只挡住车道，不挡住客户端。
 *
 * 正常终态（completed / failed / interrupted）由 Agent 事件经 DaemonAgentEventProjector
 * 写进 SessionStore。本类成功路径不再 updateRun；catch 只覆盖「agent 还没发出终态事件」
 * 的失败（例如 acquireSession 抛错），避免 run 永远停在 pending。
 */
export class SessionRunExecutor {
  constructor(private readonly context: SessionRunExecutorContext) {}

  private isInteractiveSession(session: SessionRecord): boolean {
    return isOrdinarySessionReadTarget(session) &&
      session.metadata.childId === undefined && session.metadata.origin !== "child_session" &&
      session.metadata.source !== "channel" && session.metadata.externalConversation === undefined &&
      session.metadata.scheduledTask === undefined && !this.context.isChannelSession?.(session.id);
  }

  async execute(
    input: ExecuteSessionRunInput,
    workContext: SessionRunWorkContext,
  ): Promise<void> {
    // 测试或未接线的 daemon：store 里可以有 run，但没有可执行的 agent。
    if (!this.context.agentPool.configured) return;
    const { sessionId, inputId, runId } = input;
    let borrowedAgent: Awaited<ReturnType<AgentPool["acquireHostedSessionForRun"]>> | undefined;
    let releasePluginView: (() => void) | undefined;
    let watchdog: RunStallWatchdog | undefined;
    let cleanupAttachmentResources: (() => Promise<void>) | undefined;
    let cleanupAttachmentLease: (() => void) | undefined;
    try {
      const session = this.context.data.sessions.get(sessionId);
      if (!session) throw new Error(`Session not found: ${sessionId}`);
      const admitted = this.context.data.conversations.getInput(inputId);
      if (!admitted) throw new Error(`Session input not found: ${inputId}`);
      const storedRun = this.context.data.runs.getRun(runId);
      if (!storedRun) throw new Error(`Run not found: ${runId}`);
      // Consume the Desktop grant before preparation can fail. A replay has no matching grant.
      const handoffTool = storedRun.metadata?.sessionHandoffAllowed === true
        ? this.context.createSessionHandoffTool?.(input) : undefined;
      const personalMemorySource = this.context.takePersonalMemorySource?.(runId);
      const outputSchema = readStoredOutputSchema(admitted.metadata, storedRun.metadata);
      workContext.signal.throwIfAborted();
      const hasStructuredContext = admitted.items.some(
        (item) =>
          item.type === "skill" ||
          item.type === "context" ||
          (item.type === "capability" && item.kind === "plugin_agent"),
      );
      const hasExplicitSkills = admitted.items.some(
        (item) => item.type === "skill",
      );

      if (admitted.attachments.length > 0) {
        const acquiredAt = Date.now();
        this.context.attachments.acquireAttachmentLeases({
          assetIds: admitted.attachments.map((reference) => reference.assetId),
          ownerKind: "session_run",
          ownerId: runId,
          timestamp: acquiredAt,
          expiresAt: acquiredAt + ATTACHMENT_LEASE_TTL_MS,
        });
        const renewTimer = setInterval(() => {
          const timestamp = Date.now();
          try {
            this.context.attachments.renewAttachmentLeases({
              ownerKind: "session_run",
              ownerId: runId,
              timestamp,
              expiresAt: timestamp + ATTACHMENT_LEASE_TTL_MS,
            });
          } catch (error) {
            this.context.log({
              level: "error",
              event: "attachment.lease.renew_failed",
              traceId: this.context.traceIdForRun(runId),
              sessionId,
              runId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }, ATTACHMENT_LEASE_RENEW_INTERVAL_MS);
        renewTimer.unref?.();
        cleanupAttachmentLease = () => {
          clearInterval(renewTimer);
          this.context.attachments.releaseAttachmentLeases(
            "session_run",
            runId,
          );
        };
      }

      const goalId =
        typeof storedRun?.metadata?.goalId === "string"
          ? storedRun.metadata.goalId
          : undefined;
      const goalObjectiveVersion =
        typeof storedRun?.metadata?.goalObjectiveVersion === "number"
          ? storedRun.metadata.goalObjectiveVersion
          : undefined;
      let goalBinding: GoalRunBinding | undefined;
      if (goalId) {
        const goal = this.context.goals.getGoal(goalId);
        if (
          !goal ||
          goal.sessionId !== sessionId ||
          goal.objectiveVersion !== goalObjectiveVersion ||
          goal.status !== "active" ||
          goal.currentRunId !== runId
        ) {
          throw new Error("session_goal_run_is_stale");
        }
        goalBinding = {
          goalId: goal.id,
          objectiveVersion: goal.objectiveVersion,
          submitUpdate: (input) =>
            this.context.submitGoalUpdate
              ? this.context.submitGoalUpdate(
                  goal.id,
                  goal.objectiveVersion,
                  runId,
                  input,
                )
              : Promise.reject(new Error("Goal update handler is unavailable")),
          readSnapshot: () =>
            this.context.readGoalSnapshot
              ? this.context.readGoalSnapshot(
                  goal.id,
                  goal.objectiveVersion,
                  runId,
                )
              : Promise.reject(
                  new Error("Goal snapshot reader is unavailable"),
                ),
        };
      }
      const bindLimits = (
        boundRunId: string,
        parent?: AgentExecutionLimits,
      ): AgentExecutionLimits => {
        let starting = Boolean(parent);
        const bound: AgentExecutionLimits = {
          // The child's first check precedes run.started and its durable projection.
          // Authorize that start through the parent, then check the child's own Run.
          check: (boundary, tool) => {
            if (starting && boundary === "run") {
              starting = false;
              return parent!.check("child");
            }
            starting = false;
            return this.context.checkGoalRunExecution
              ? this.context.checkGoalRunExecution(
                  goalBinding!.goalId,
                  goalBinding!.objectiveVersion,
                  boundRunId,
                  boundary,
                  tool,
                )
              : this.context.checkGoalExecution!(
                  goalBinding!.goalId,
                  goalBinding!.objectiveVersion,
                );
          },
          forChildRun: (childRunId) => bindLimits(childRunId, bound),
        };
        return bound;
      };
      const limits =
        goalBinding && this.context.checkGoalExecution
          ? bindLimits(runId)
          : undefined;
      await limits?.check("run");

      // 先拿到实际 Agent，路由才能看见 allow/deny 过滤后的工具和真实宿主能力。
      const preparationTraceId = this.context.traceIdForRun(runId);
      const recordPreparation = (event: string, started: number) => {
        this.context.log({ level: "info", event, sessionId, runId, traceId: preparationTraceId,
          durationMs: Math.round(performance.now() - started) });
      };
      const acquiringAgent = performance.now();
      const hosted = await this.context.agentPool.acquireHostedSessionForRun(sessionId);
      borrowedAgent = hosted;
      const releaseAgent = () => {
        releasePluginView?.();
        releasePluginView = undefined;
        hosted.release();
        borrowedAgent = undefined;
      };
      recordPreparation("session.run.agent_acquired", acquiringAgent);
      const { agent, host } = hosted;
      const skillInstall = storedRun.metadata?.skillArchiveChat === true && !outputSchema && !goalBinding &&
        !storedRun.metadata.recovery && !storedRun.metadata.recoveredAdmission && isOrdinarySessionReadTarget(session) &&
        session.metadata.source !== "channel" && session.metadata.externalConversation === undefined &&
        session.metadata.scheduledTask === undefined && !this.context.isChannelSession?.(sessionId)
        ? this.context.createSkillInstallCommand?.(admitted, session, async (tool, args) =>
          await host?.permitsHostRunTool?.(tool, args) === true)
        : undefined;
      if (skillInstall && !await host?.permitsHostRunTool?.(skillInstall.tool.definition, skillInstall.args)) {
        throw new Error("当前会话的权限设置不允许安装技能。");
      }
      const hadResolvedSelection =
        (storedRun.metadata?.pluginSelection as { status?: string } | undefined)
          ?.status === "resolved";
      let automaticScope: boolean;
      let capabilityView: ReturnType<NodeAgentHost["plugins"]["createRunCapabilityView"]> | undefined;
      try {
        const validatingPlugins = performance.now();
        const selection = await resolveRunPluginSelection({
          session, run: storedRun, input: admitted, plugins: host?.plugins, signal: workContext.signal,
          traceId: this.context.traceIdForRun(runId), limits,
        });
        recordPreparation("session.run.plugin_scope_validated", validatingPlugins);
        this.context.data.runs.updateRun(runId, {
          metadata: { pluginId: selection.pluginId, pluginSelection: selection },
        });
        const pluginId = selection.pluginId ?? undefined;
        const requiredPluginIds = pluginId ? [pluginId] : hadResolvedSelection ? selection.pluginIds ?? [] : [];
        if (requiredPluginIds.length && host?.plugins.waitForPluginMcp) {
          const waitingForMcp = performance.now();
          await host.plugins.waitForPluginMcp(requiredPluginIds, workContext.signal);
          recordPreparation("session.run.required_mcp_wait_finished", waitingForMcp);
        }
        automaticScope = selection.scopeVersion === 2 && selection.source === "auto";
        const view = host?.plugins.createRunCapabilityView(
          automaticScope ? (selection.pluginIds ?? []) : pluginId,
          this.context.resolveStandaloneSkills?.(session),
        );
        if ((pluginId || selection.pluginIds?.length) && !view)
          throw new Error("Plugin capability view is unavailable");
        if (view) releasePluginView = host?.plugins.retainRunView?.(view);
        if (automaticScope && view) {
          const readyIds = (selection.pluginIds ?? []).filter(id => view.pluginIds?.has(id) ?? view.pluginId === id);
          if (readyIds.length !== selection.pluginIds?.length) {
            if (hadResolvedSelection)
              throw new Error("Saved plugin scope could not be prepared; recovery cannot change its plugin scope");
            this.context.data.runs.updateRun(runId, {
              metadata: { pluginSelection: {
                ...selection,
                pluginIds: readyIds,
                candidates: selection.candidates?.filter(candidate => readyIds.includes(candidate.pluginId)),
                reason: readyIds.length ? "matched" : "no_candidates",
              } },
            });
          }
        }
        capabilityView = view;
      } catch (error) {
        // Scope preparation only borrowed the Agent. No turn has been submitted.
        releaseAgent();
        throw error;
      }
      const materialized = hasStructuredContext
        ? materializeSessionInput(
            admitted.items,
            hasExplicitSkills
              ? capabilityView
                ? capturedSessionSkillCatalog(capabilityView)
                : await resolveSkillCatalog(session, this.context.resolveSkillCatalog)
              : { resolvePath: () => undefined },
            conversationContextCatalog(
              {
                getSession: (id) => this.context.data.sessions.get(id),
                listMessages: (id) =>
                  this.context.data.conversations.listMessages(id),
                listMessageParts: (id) =>
                  this.context.data.conversations.listMessageParts(id),
              },
              sessionId,
            ),
            capabilityView,
          )
        : undefined;

      let submittedContent: string | ContentBlock[] =
        materialized?.text ?? admitted.content;
      if (admitted.attachments.length > 0 && !skillInstall) {
        if (
          !this.context.resolveCapabilities ||
          !this.context.routeAttachments
        ) {
          throw new Error("attachment routing is not configured");
        }
        const capabilities = await this.context.resolveCapabilities(session);
        const inspection = host?.inspect();
        const routed = await this.context.routeAttachments({
          text: materialized?.text ?? admitted.content,
          attachments: admitted.attachments,
          ...capabilities,
          availableTools: (inspection?.tools ?? []).map((tool) => tool.name),
          attachmentOcrAvailable: this.context.attachmentOcrAvailable === true,
          signal: workContext.signal,
        });
        submittedContent = routed.content;
        cleanupAttachmentResources =
          await this.context.attachmentResources?.materializeRun({
            sessionId,
            runId,
            decisions: routed.decisions,
          });
        const beforeAttachmentProjection = this.context.events.checkpoint();
        this.context.data.transaction(() => {
          this.context.transcriptProjection.projectAttachmentTransformations({
            sessionId,
            inputId,
            runId,
            input: admitted,
            decisions: routed.decisions,
            status: "completed",
          });
          this.context.data.runs.updateRun(runId, {
            metadata: {
              attachmentRouting: {
                status: "completed",
                decisions: routed.decisions,
              },
            },
          });
        });
        this.context.events.publishSince(beforeAttachmentProjection);
      }

      if (materialized) {
        submittedContent = applyMaterializedSessionInput(
          submittedContent,
          materialized,
        );
      }
      // Capture the git baseline before the Agent runs so post-run changes stay attributable.
      await captureAutoReviewBaseline(
        this.context,
        sessionId,
        runId,
        session.cwd,
        agent,
        workContext.signal,
      );

      let contribution = goalBinding ? await createGoalRunContribution(goalBinding) : undefined;
      const completionCheckCommand = goalBinding ? undefined : readCompletionCheckCommand(admitted.items);
      if (completionCheckCommand !== undefined) {
        contribution = { completionCheckCommand,
          systemGuidance: "本轮已设置用户指定的验收命令，宿主会在你准备交付时执行。交付前说明已做的工作，勿提前声称验收通过。收到验收失败的 Shell 结果时，依据实际输出修复，再准备交付。" };
      }
      if (admitted.metadata.replyPresentation === INTERACTIVE_UI_REPLY_FORMAT) {
        const guidance = buildInteractiveUiPrompt(INTERACTIVE_UI_REPLY_FORMAT);
        contribution = {
          ...contribution,
          systemGuidance: contribution?.systemGuidance ? `${contribution.systemGuidance}\n\n${guidance}` : guidance,
        };
      }
      let preparedCapabilities = capabilityView;
      const observationGrant = readSessionObservationGrant(storedRun);
      const observationTool = observationGrant && this.context.createSessionObservationTool?.(input, observationGrant);
      const discoveryTool = storedRun.metadata.sessionLookupAllowed === true
        ? this.context.createSessionDiscoveryTool?.({ ...input, cwd: session.cwd })
        : undefined;
      const scopedTools: Array<AgentRunToolContribution & { sourceAvailable?(): boolean; keepCommittedResult?: true }> = [];
      if (handoffTool && !goalBinding && !storedRun.metadata.recovery && !storedRun.metadata.recoveredAdmission)
        scopedTools.push({ definition: handoffTool, permission: "host-internal", reportsNotStarted: true });
      if (observationTool) {
        scopedTools.push({ definition: observationTool, permission: "host-internal" });
      }
      if (discoveryTool) {
        scopedTools.push({ definition: discoveryTool, permission: "runtime-confirm-once", sourceAvailable: discoveryTool.sourceAvailable });
      }
      if (personalMemorySource && (!goalBinding || storedRun.metadata.goalRunKind === "user") &&
          !storedRun.metadata.recovery && !storedRun.metadata.recoveredAdmission &&
          !storedRun.metadata.recoveredFromSteer && admitted.delivery === "queue" && storedRun.metadata.source !== "scheduled_task" &&
          this.isInteractiveSession(session)) {
        const revision = readSessionRuntimeRevision(session.metadata);
        const assertSource = () => {
          personalMemorySource();
          workContext.signal.throwIfAborted();
          const current = this.context.data.sessions.get(sessionId);
          const run = this.context.data.runs.getRun(runId);
          if (!current || !this.isInteractiveSession(current) || current.cwd !== session.cwd ||
            current.createdAt !== session.createdAt || current.projectId !== session.projectId ||
            current.status === "closing" || current.status === "archived" ||
            readSessionRuntimeRevision(current.metadata) !== revision ||
            run?.sessionId !== sessionId || run.inputId !== inputId ||
            (run.status !== "pending" && run.status !== "running")) {
            throw new Error("The original conversation is unavailable.");
          }
        };
        scopedTools.push({
          definition: createPersonalMemoryEditTool(input, assertSource, async (tool, args) =>
            await host?.permitsHostRunTool?.(tool, args) === true),
          permission: "runtime-confirm-once",
          reportsNotStarted: true,
          keepCommittedResult: true,
          sourceAvailable: () => {
            try { assertSource(); return true; } catch { return false; }
          },
        });
      }
      const computerTool = this.context.createComputerTool?.(input);
      if (computerTool) scopedTools.push(computerTool);
      if (skillInstall) {
        const name = skillInstall.tool.definition.name;
        if (preparedCapabilities?.tools.has(name)) {
          const tools = new Map(preparedCapabilities.tools);
          tools.delete(name);
          preparedCapabilities = { ...preparedCapabilities, tools };
        }
        contribution = {
          ...contribution,
          tools: [skillInstall.tool],
          command: { toolName: name, input: skillInstall.args },
        };
      }
      for (const { definition: tool, sourceAvailable, beforeDispatch, keepCommittedResult, ...policy } of scopedTools) {
        if (preparedCapabilities?.tools.has(tool.name)) {
          // The host contribution owns this name for the eligible Run.
          const tools = new Map(preparedCapabilities.tools);
          tools.delete(tool.name);
          preparedCapabilities = { ...preparedCapabilities, tools };
        }
        const permitted = async (toolInput?: Record<string, unknown>) =>
          await host?.permitsHostRunTool?.(tool, policy.permission === "runtime-confirm-once" || beforeDispatch ? toolInput : undefined) &&
          (!sourceAvailable || (!workContext.signal.aborted && sourceAvailable()));
        if (await permitted()) {
          const definition: ToolDefinition = {
            ...tool,
            async execute(toolInput, toolContext) {
              if (await permitted(toolInput)) {
                const result = await tool.execute(toolInput, toolContext);
                if (keepCommittedResult || await permitted(toolInput)) return result;
              }
              return {
                isError: true,
                ...(keepCommittedResult ? { executionState: "not_started" as const } : {}),
                content: [{ type: "text", text: `${tool.name} is unavailable under the current tool policy.` }],
              };
            },
          };
          contribution = {
            ...contribution,
            tools: [...(contribution?.tools ?? []), {
              ...policy, definition,
              ...(beforeDispatch ? {
                beforeDispatch: async (toolInput, toolContext) => await permitted(toolInput)
                  ? beforeDispatch(toolInput, toolContext)
                  : `${tool.name} is unavailable under the current tool policy.`,
              } : {}),
            }],
          };
        }
      }

      if (handoffTool && !goalBinding) {
        const referenceText = this.context.handoffProgress?.(sessionId);
        if (referenceText) contribution = { ...contribution, referenceText };
      }
      // 把 store 里已有的 inputId/runId/traceId 传进去，投影层才能把流式事件对上这条 durable run。
      // 不要让 agent 自己再生成一套 id，否则 SSE 里的 run 和 HTTP 回的 run 会对不上。
      const allowsNativeImageGeneration = storedRun.metadata.nativeImageChat === true &&
        this.isInteractiveSession(session) &&
        admitted.metadata.transcriptVisibility !== "hidden" && admitted.metadata.approvalInstructionSource !== "external" &&
        !outputSchema && !goalBinding;
      const run = agent.submitMessage(submittedContent, {
        ...(outputSchema ? { outputContract: { schema: outputSchema } } : {}),
        ...(allowsNativeImageGeneration ? { allowsNativeImageGeneration: true } : {}),
        ...(preparedCapabilities
          ? { preparation: host!.plugins.prepareRun(preparedCapabilities, automaticScope && !hadResolvedSelection) }
          : {}),
        ...(contribution ? { contribution } : {}),
        ...(limits ? { limits } : {}),
        inputItems: admitted.items,
        signal: workContext.signal,
        delivery: admitted.delivery,
        metadata: admitted.metadata,
        ids: {
          inputId,
          runId,
          traceId: this.context.traceIdForRun(runId),
        },
      });

      // 先把活句柄交给 coordinator，排队中的 steer / interrupt 才能打到这次 submitMessage 上。
      // 若在 register 前已经被 abort，coordinator 会立刻 interrupt 这个 handle。
      await workContext.registerHandle(run);

      const stallTimeoutMs =
        this.context.stallTimeoutMs ?? DEFAULT_RUN_STALL_TIMEOUT_MS;
      watchdog = new RunStallWatchdog({
        runId,
        sessionId,
        staleMs: stallTimeoutMs,
        intervalMs:
          this.context.stallCheckIntervalMs ??
          DEFAULT_RUN_STALL_CHECK_INTERVAL_MS,
        readActivity: () => ({
          runUpdatedAt: this.context.data.runs.getRun(runId)?.updatedAt ?? 0,
          taskUpdatedAt: Math.max(
            this.context.data.runs
              .listSessionTasks(sessionId)
              .reduce((latest, task) => Math.max(latest, task.updatedAt), 0),
            this.context.data.conversations
              .listMessages(sessionId)
              .reduce(
                (latest, message) => Math.max(latest, message.updatedAt),
                0,
              ),
          ),
        }),
        hasPendingPermission: () =>
          this.context.data.permissions
            .list({ sessionId })
            .some(
              (request) =>
                request.runId === runId && request.status === "pending",
            ),
        readModelRetryDeadline: () => {
          const metadata = this.context.data.runs.getRun(runId)?.metadata ?? {};
          const retry = readSessionModelRetryState(metadata);
          if (!retry) return undefined;
          return Math.min(retry.nextRetryAt, retry.recoveryDeadlineAt);
        },
        hasRunningChildTask: () =>
          this.context.data.runs
            .listSessionTasks(sessionId)
            .some(
              (task) =>
                Boolean(task.childSessionId) && task.status === "running",
            ),
        hasRunningTool: () => {
          const messageIds = new Set(
            this.context.data.conversations
              .listMessages(sessionId)
              .filter((message) => message.runId === runId)
              .map((message) => message.id),
          );
          return this.context.data.conversations
            .listMessageParts(sessionId)
            .some(
              (part) =>
                messageIds.has(part.messageId) &&
                part.type === "tool" &&
                part.status === "running",
            );
        },
        onStall: () => {
          this.context.data.runs.updateRun(runId, {
            metadata: { stalled: true },
          });
          void run
            .interrupt(
              `运行超过 ${Math.round(stallTimeoutMs / 60_000)} 分钟无进展，已自动终止`,
            )
            .catch((error) =>
              this.context.log({
                level: "warn",
                event: "session.run.stall_interrupt_failed",
                sessionId,
                runId,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
        },
        log: (message) =>
          this.context.log({
            level: "warn",
            event: "session.run.stalled",
            sessionId,
            runId,
            error: message,
          }),
      });
      watchdog.start();

      // 模型回合、工具、JobWait 都在这次 result 里。成功时 projector 已经把 run 标成 completed。
      try {
        await run.result;
      } catch (error) {
        const settled = this.context.data.runs.getRun(runId);
        if (
          error instanceof ModelRequestFailure && agent.state === "idle" &&
          settled?.status === "failed" && typeof settled.metadata.terminalFrameworkEventId === "string" &&
          hosted.restoreHistory
        ) {
          try {
            await hosted.restoreHistory();
            releaseAgent();
          } catch (historyError) {
            this.context.log({
              level: "warn", event: "session.agent.history_restore_failed", sessionId, runId,
              error: historyError instanceof Error ? historyError.message : String(historyError),
            });
          }
        }
        throw error;
      }

      // Auto review runs before memory/personalization maintenance and never overrides
      // the parent Run's completed status on review failure.
      await reviewAutoReview(this.context, {
        sessionId,
        inputId,
        runId,
        cwd: session.cwd,
        agent,
        signal: workContext.signal,
        limits,
      });

      // 只在成功走完之后做记忆/个性化/auto-dream。失败路径不跑，避免半截对话被写进长期记忆。
      await this.context.postRunMaintenance?.run(
        sessionId,
        runId,
        host,
        limits,
      );

      // Run terminal (success): invalidate then rewrite live usage from the same agent
      // before closeIfStale may drop the warm runtime.
      this.context.contextUsageCache?.invalidate(sessionId);
      try {
        await this.context.refreshContextUsage?.(
          sessionId,
          hostedContextUsageAgent(hosted),
          capabilityView && [...capabilityView.skills.values()]
            .map(binding => binding.definition)
            .filter(skill => !skill.disableModelInvocation)
            .map(skill => ({ name: skill.commandName ?? skill.name, description: skill.description })),
        );
      } catch (error) {
        this.context.log({
          level: "warn",
          event: "context.usage.refresh_failed",
          traceId: this.context.traceIdForRun(runId),
          sessionId,
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // Soft settings may have marked this warm agent stale while the run was active.
      releaseAgent();
      await this.context.agentPool.closeIfStale(sessionId);
    } catch (error) {
      // 关闭本次 Run 取得的实例，下次 acquire 从持久记录重建。
      // close 失败不能盖住原始错误；先记日志，再继续结算 run。
      let cleanupError: unknown;
      try {
        await borrowedAgent?.close();
      } catch (closeError) {
        cleanupError = closeError;
      } finally {
        releasePluginView?.();
      }
      const current = this.context.data.runs.getRun(runId);
      if (cleanupError) {
        this.context.log({
          level: "error",
          event: "session.agent.cleanup_failed",
          traceId: this.context.traceIdForRun(runId),
          sessionId,
          runId,
          error:
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError),
        });
      }

      // projector / interrupt 已经写下终态就不要再改：否则会把 completed 覆盖成 failed。
      if (
        current &&
        ["completed", "failed", "interrupted"].includes(current.status)
      ) {
        if (current.status !== "completed")
          settleUnreviewedAutoReview(this.context, sessionId, runId);
        this.context.contextUsageCache?.invalidate(sessionId);
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      const traceId = this.context.traceIdForRun(runId);
      const interrupted =
        error instanceof RunInterruptedError ||
        isAgentExecutionLimitError(error) ||
        workContext.signal.aborted;
      const routingError = attachmentRoutingError(error);
      const before = this.context.events.checkpoint();
      this.context.data.transaction(() => {
        if (routingError) {
          const admitted = this.context.data.conversations.getInput(inputId);
          if (admitted) {
            this.context.transcriptProjection.projectAttachmentTransformations({
              sessionId,
              inputId,
              runId,
              input: admitted,
              decisions: routingError.decisions,
              status: "failed",
              errorCode: routingError.code,
            });
          }
        }
        this.context.transcriptProjection.finalizeRunParts(
          sessionId,
          runId,
          interrupted ? "interrupted" : "failed",
        );
        this.context.data.conversations.appendEvent({
          type: interrupted ? "session.run.interrupted" : "session.run.error",
          sessionId,
          payload: {
            runId,
            traceId,
            error: message,
            ...(routingError ? { errorKind: routingError.code } : {}),
          },
        });
        this.context.data.conversationTransactions.settleActiveRunAttempts(
          runId,
          interrupted ? "cancelled" : "failed",
          message,
        );
        this.context.data.runs.updateRun(runId, {
          status: interrupted ? "interrupted" : "failed",
          error: message,
          ...(error instanceof PluginPreparationError
            ? {
                metadata: {
                  ...current?.metadata,
                  pluginPreparation: {
                    status: "failed",
                    pluginId: error.pluginId,
                    error: message,
                  },
                },
              }
            : {}),
          ...(routingError
            ? {
                metadata: {
                  attachmentRouting: {
                    status: "blocked",
                    code: routingError.code,
                    assetIds: routingError.assetIds,
                    decisions: routingError.decisions,
                  },
                },
              }
            : {}),
        });
      });
      this.context.log({
        level: interrupted ? "warn" : "error",
        event: interrupted ? "session.run.interrupted" : "session.run.failed",
        traceId,
        sessionId,
        runId,
        error: message,
      });
      this.context.events.publishSince(before);
      settleUnreviewedAutoReview(this.context, sessionId, runId);
      // Failed / interrupted terminal: drop stale usage; next usage() may reassemble.
      this.context.contextUsageCache?.invalidate(sessionId);
    } finally {
      this.context.releasePersonalMemorySource?.(runId);
      // Also observe partial effects after a failed/interrupting submit or result.
      // Terminal timestamps were already recorded by the Run owner.
      try {
        await this.context.workspaceChanges?.settle(runId, workContext.signal);
      } catch (error) {
        this.context.log({
          level: "warn",
          event: "workspace_changes.settle_failed",
          runId,
          error: String(error),
        });
      }
      watchdog?.dispose();
      if (cleanupAttachmentResources) {
        try {
          await cleanupAttachmentResources();
        } catch (error) {
          this.context.log({
            level: "error",
            event: "attachment.resources.cleanup_failed",
            traceId: this.context.traceIdForRun(runId),
            sessionId,
            runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (cleanupAttachmentLease) {
        try {
          cleanupAttachmentLease();
        } catch (error) {
          this.context.log({
            level: "error",
            event: "attachment.lease.release_failed",
            traceId: this.context.traceIdForRun(runId),
            sessionId,
            runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
}

async function resolveSkillCatalog(
  session: SessionRecord,
  resolver: SessionRunExecutorContext["resolveSkillCatalog"],
): Promise<SessionInputSkillCatalog> {
  if (!resolver) {
    throw new Error(
      `session_input_skill_catalog_unavailable: cannot validate skills for ${session.cwd}`,
    );
  }
  return await resolver(session);
}

function attachmentRoutingError(
  error: unknown,
): Pick<AttachmentRoutingError, "code" | "assetIds" | "decisions"> | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as Partial<AttachmentRoutingError>;
  if (
    typeof candidate.code !== "string" ||
    !Array.isArray(candidate.assetIds) ||
    !Array.isArray(candidate.decisions)
  ) {
    return undefined;
  }
  return candidate as Pick<
    AttachmentRoutingError,
    "code" | "assetIds" | "decisions"
  >;
}
