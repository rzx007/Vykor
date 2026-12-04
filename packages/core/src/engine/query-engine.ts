import { createToolExecutionContext } from "./tools/tool-execution-context";
import { projectInstructionProgress, projectInstructionState, protectedProjectInstructionBlocks } from "./tools/project-instructions";
import { createTurnRequest, composeTurnPrompt, appendSystemGuidance } from "./turn-context";
import { runModelAttempt, type ModelAttemptResult } from "./model/model-attempt-runner";
import { isModelAttemptControlFailure } from "./model/model-attempt-control";
import { randomUUID } from "node:crypto";
import { isAgentExecutionLimitError } from "@vykor/agent-contracts";

import type {
  Message,
  ToolUseBlock,
  UsageSnapshot,
  ContentBlock,
  MemoryImageSource,
  ModelAttemptFinishedEvent,
  StreamMessageParams,
} from "@vykor/agent-contracts";
import type { StreamEvent } from "@vykor/agent-contracts";
import type { QueryEngine as IQueryEngine, QueryEngineOptions, MemoryRetriever, QueryRequestConfiguration } from "../types/runtime";
import type { AgentExecutionContext, StreamingMessageClient, PermissionChecker as IPermissionChecker, HookExecutor as IHookExecutor } from "@vykor/agent-contracts";
import type { MutableToolRegistry as IToolRegistry } from "@vykor/agent-contracts";
import type { ToolContext, ToolDiscovery, ToolDefinition, ToolExecutionResult, ToolResult, ToolUseEndEvent } from "@vykor/agent-contracts";
import {
  CompactService,
  isPromptTooLongError,
  type CompactClient,
  type CompactContextProvider,
  type CompactTrigger,
} from "./compaction/compact-service";
import { CostTracker } from "./usage/cost-tracker";
import { ContextInputMeasurement } from "./usage/context-input-measurement";
import { CompactSummaryValidationError } from "./compaction/compact-summary";
import { ModelRequestFailure } from "@vykor/agent-contracts";
import {
  nextModelRetryDelay,
  normalizeModelRetryPolicy,
  waitForModelRetry,
  type ModelRetryPolicy,
  type RetryCounters,
} from "./model/model-retry";
import { streamBufferedModelWithRetry } from "./model/buffered-model-retry";
import { sanitizeMessageHistory } from "../utils/message-history";
import { executeCheckedTools } from "./tools/checked-tool-execution";
import { completionCheckFailure, createCompletionCheckCall } from "./tools/shell-completion-check";
import { withToolInputReuseHint } from "./tools/tool-input-reuse";
import {
  attemptFinishedEvent,
} from "./model/query-model-attempt";
import { applyToolOutputBudget } from "./tools/query-tool-limits";
import { ToolFailureMemory } from "./tools/tool-failure-memory";
import { decideToolBatchRecovery, RECOVERY_TOOL_TURNS } from "./tools/tool-batch-recovery";
import {
  formatToolResultForModel,
  toolFeedbackFields,
  toolResultReferenceHint,
} from "./tools/tool-result-feedback";
import { isToolResultReader } from "./results/result-reader-identity.js";
import { toolDefinitionIdentity } from "./tools/tool-definition-identity";
import { RunToolDiscovery } from "./tools/tool-discovery";
import {
  capturedToolRegistry,
  runToolRegistry as runToolRegistryForRun,
  toolRegistryForNames,
  toolRegistryView,
  visibleToolRegistry,
} from "./tools/tool-registry";
import {
  applyTrajectoryTracker,
  createTrajectoryLoopControl,
  DefaultTrajectoryTracker,
} from "./trajectory/tracker";

const MAX_COMPACT_OUTPUT_TOKENS = 20_000;
const COMPLETION_REPAIR_TURNS = 4;
const COMPACT_SUMMARIZER_SYSTEM_PROMPT = "You are a conversation summarizer.";
const RECOVERY_FINALIZATION_PROMPT =
  "Stop using tools for this response. Explain the blocker, summarize what was attempted, and state what input or external change is needed to continue.";
const CHILD_FINALIZATION_PROMPT =
  "Stop using tools for this response. This delegated run reached its turn limit. State what was completed, what remains unfinished, and the evidence you have. Do not claim the task is verified.";

type ModelToolImage = { source: MemoryImageSource; isCurrent(): boolean; onPresented?(): void };
const OUTPUT_CONTINUATION_PROMPT =
  "Continue the previous assistant response from where it was cut off. Do not repeat its existing text. Complete the remaining answer.";

function userContentToText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      return "[image]";
    })
    .join("\n");
}

/**
 * Adapt a {@link StreamingMessageClient} into the {@link CompactClient} shape
 * that {@link CompactService} expects for LLM summarization.
 *
 * The summarizer is driven with a single user-role message carrying the
 * compaction prompt, no tools, and a bounded output budget — mirroring the
 * Python `_collect_summary` call (`stream_message(... system_prompt, tools=[],
 * max_tokens=MAX_OUTPUT_TOKENS_FOR_SUMMARY)`). The underlying stream is passed
 * straight through so `CompactService` can aggregate `text_delta` events and
 * surface `error` events as PTL-detectable failures.
 */
function toCompactClient(
  apiClient: StreamingMessageClient,
  model: string,
  options: {
    policy?: Partial<ModelRetryPolicy>;
    onAttemptFinished?: (
      event: ModelAttemptFinishedEvent,
    ) => void | Promise<void>;
    onAttemptStarted?: import("./model/buffered-model-retry").BufferedModelRetryOptions["onAttemptStarted"];
    limits?: import("@vykor/agent-contracts").AgentExecutionLimits;
    scope?: import("@vykor/agent-contracts").AgentRunScope;
    modelAttempts?: import("@vykor/agent-contracts").ModelAttemptGate;
    maxOutputTokens?: number;
    provider?: string;
  } = {},
): CompactClient {
  return {
    submitMessage(
      content: string,
      submitOptions?: { signal?: AbortSignal },
    ): AsyncIterable<StreamEvent> {
      return streamBufferedModelWithRetry(
        apiClient,
        {
          model,
          messages: [{ type: "user", content }],
          system: COMPACT_SUMMARIZER_SYSTEM_PROMPT,
          maxTokens: Math.min(
            MAX_COMPACT_OUTPUT_TOKENS,
            options.maxOutputTokens ?? MAX_COMPACT_OUTPUT_TOKENS,
          ),
          tools: undefined,
          abortSignal: submitOptions?.signal,
        },
        {
          ...(options.policy ? { policy: options.policy } : {}),
          ...(options.onAttemptFinished
            ? { onAttemptFinished: options.onAttemptFinished }
            : {}),
          ...(options.onAttemptStarted
            ? { onAttemptStarted: options.onAttemptStarted }
            : {}),
          ...(options.limits ? { limits: options.limits } : {}),
          scope: options.scope,
          modelAttempts: options.modelAttempts,
          ...(options.provider ? { provider: options.provider } : {}),
          purpose: "compaction",
        },
      );
    },
  };
}

function isTruncatedStopReason(stopReason: string): boolean {
  return stopReason === "max_tokens" || stopReason === "length";
}

export class MaxTurnsExceeded extends Error {
  constructor(
    public readonly maxTurns: number,
    /** The reserved tool-free finalization reply, when one was produced. */
    public readonly finalizationText?: string,
  ) {
    super(`Exceeded maximum agentic turns (${maxTurns})`);
    this.name = "MaxTurnsExceeded";
  }
}

export interface SubmitMessageOptions {
  signal?: AbortSignal;
  execution?: AgentExecutionContext;
}

export class QueryEngine implements IQueryEngine {
  private messages: Message[] = [];
  // Short-lived result access, not a second persistent transcript or plugin storage service.
  private readonly recentToolResults = new Map<
    string,
    {
      runId: string;
      result: ToolExecutionResult;
      bytes: number;
      binding: import("@vykor/agent-contracts").RunToolBinding;
    }
  >();
  private compactService: CompactService;
  private costTracker: CostTracker;
  private readonly contextInputMeasurement = new ContextInputMeasurement();
  private systemPrompt: string | undefined;
  private lastRunPrompt: { systemPrompt: string | undefined } | undefined;
  private lastMemoryReminderText: string | undefined;
  private model: string;
  private maxTurns: number;
  private memoryRetriever?: MemoryRetriever;
  private allowedTools: string[] | null = null;
  private cwd: string;
  private sessionId: string | undefined;
  private reasoningEffort: string | undefined;
  private appliedRequestConfiguration: QueryRequestConfiguration | undefined;
  private readonly trustedOverrides: ReadonlyMap<
    string,
    { identity: symbol; execute: ToolDefinition["execute"] }
  >;

  constructor(
    private apiClient: StreamingMessageClient,
    private toolRegistry: IToolRegistry,
    private permissionChecker: IPermissionChecker,
    private hookExecutor: IHookExecutor,
    private options: QueryEngineOptions = {},
  ) {
    this.trustedOverrides = new Map(
      [...(options.trustedToolOverrides ?? [])].map(([name, definition]) => [
        name,
        {
          identity: toolDefinitionIdentity(definition),
          execute: definition.execute,
        },
      ]),
    );
    this.model = options.model ?? "deepchat-chat";
    this.costTracker = new CostTracker();
    this.compactService = new CompactService(
      options.maxTokens ?? 100_000,
      options.compactKeepRecent ?? 10,
      {
        hookExecutor: this.hookExecutor,
        client: this.createCompactClient(this.apiClient, this.model),
      },
    );
    this.compactService.setProgressCallback(options.compactProgressCallback);
    this.systemPrompt = options.systemPrompt;
    this.maxTurns = options.maxTurns ?? 0;
    this.memoryRetriever = options.memoryRetriever;
    this.cwd = options.cwd ?? process.cwd();
    this.sessionId = options.sessionId;
    this.reasoningEffort = options.reasoningEffort;
  }

  /**
   * 设置/替换 per-turn 记忆检索回调。传入 undefined 可清除（恢复无记忆注入行为）。
   * 详见 {@link MemoryRetriever}。
   */
  setMemoryRetriever(retriever: MemoryRetriever | undefined): void {
    this.memoryRetriever = retriever;
  }

  /** 注册 compact 上下文提供者：compact 时注入附件目录、Session Memory 等结构化上下文。 */
  setCompactContextProvider(fn: CompactContextProvider | undefined): void {
    this.compactService.setCompactContextProvider(fn);
  }

  setAllowedTools(tools: string[] | null): void {
    this.allowedTools = tools;
  }

  setSessionId(sessionId: string | undefined): void {
    this.sessionId = sessionId;
  }

  /**
   * 组合本轮发往 API 的 system 提示。
   *
   * 把常驻 systemPrompt 与本轮检索到的相关记忆（瞬态）拼接，仅用于这一次
   * streamMessage 调用，不写入 this.systemPrompt，也不进入 this.messages。
   * 注入风格参考 Python 的「# Relevant Memories」段（追加在 system 末尾）。
   */
  private composeTurnSystemPrompt(
    memoryContext: string | null,
    systemPrompt = this.systemPrompt,
  ): string | undefined {
    const prompt = composeTurnPrompt(systemPrompt, memoryContext);
    this.lastMemoryReminderText = prompt.memoryReminderText;
    return prompt.systemPrompt;
  }

  /**
   * 提交用户消息并处理与 AI 助手的交互流程，支持流式响应和工具调用。
   * 该方法会将用户消息加入历史记录，执行会话开始钩子，并在最大轮次限制内循环处理 AI 响应。
   * 如果 AI 返回工具调用请求，会自动执行工具并将结果反馈给 AI，直到不再需要工具调用或达到最大轮次。
   *
   * @param content - 用户发送的消息内容
   * @returns 一个异步迭代器，yield 出流式事件（StreamEvent），包括文本增量、工具使用开始/结束、用量信息等
   */
  async *submitMessage(
    content: string | ContentBlock[],
    options: SubmitMessageOptions = {},
  ): AsyncIterable<StreamEvent> {
    const initialRequestConfiguration =
      await this.resolveRequestConfiguration(options);
    const preparedContent = await this.prepareUserContent(
      content,
      options.signal,
      initialRequestConfiguration.client,
    );
    this.messages = sanitizeMessageHistory(this.messages).map((message) =>
      message.type === "tool_result"
        ? { ...message, content: this.budgetToolResultContent(message) }
        : message,
    );
    await this.appendAppliedUserInputs(
      [preparedContent],
      options.execution?.markInputsApplied ? [options.execution.scope.inputId] : [],
      options.execution,
    );

    // per-turn 相关记忆检索：按本轮用户输入选相关记忆，作为瞬态上下文。
    // 仅在本轮（这次 submitMessage）拼进发往 API 的 system，不污染持久历史，
    // 也不改写常驻 systemPrompt。缺省未设 retriever 时该值为 undefined，
    // turnSystemPrompt 退化为 this.systemPrompt，行为与之前完全一致。
    let memoryContext: string | null = null;
    if (this.memoryRetriever) {
      try {
        memoryContext = await this.memoryRetriever(
          userContentToText(preparedContent),
        );
      } catch {
        // retriever failure is non-fatal; continue without memory context
      }
    }
    const contribution = options.execution?.contribution;
    const completionCheckCommand = contribution?.completionCheckCommand;
    const runToolRegistry = runToolRegistryForRun(
      this.toolRegistry,
      this.allowedTools,
      contribution,
      options.execution?.tools,
    );
    const toolDiscovery = RunToolDiscovery.create(
      runToolRegistry,
      this.options.toolDiscovery,
      options.execution?.tools,
    );
    const internalTools = new Set(
      contribution?.tools
        ?.filter((item) => item.permission === "host-internal")
        .map((item) => item.definition.name) ?? [],
    );
    const endRunDefinitions = new Set(
      contribution?.tools
        ?.filter(
          (item) =>
            item.permission === "host-internal" &&
            item.endRunOnSuccess === true,
        )
        .map((item) => item.definition) ?? [],
    );
    if (completionCheckCommand && endRunDefinitions.size > 0) {
      throw new Error("验收命令不能与结构化交付同时开启");
    }

    let turnCount = 0;
    let nextToolImage: { toolUseId: string; image: ModelToolImage } | undefined;
    let repairTurnLimit: number | undefined;
    let repairToolSucceeded = false;
    const failedToolCalls = new ToolFailureMemory();
    const trajectoryTracker =
      this.options.trajectoryTrackerFactory === false
        ? undefined
        : (this.options.trajectoryTrackerFactory?.() ??
          new DefaultTrajectoryTracker());
    const trajectoryControl = createTrajectoryLoopControl();
    let recoveryToolTurnsRemaining: number | null = null;
    let correctionTurns = { invalid_input: 0, precondition: 0 };
    let forceFinalResponse = false;
    let childFinalizing = false;
    let outputContinuations = 0;
    let unverifiedOutput = "";
    let nativeImageStartedForInput: boolean = false;
    let nativeImageOfferedForInput: boolean = false;
    let nativeImageAllowedForInput: boolean = options.execution?.allowsNativeImageGeneration === true;
    const consumeFollowUps = async (closeIfEmpty = false) => {
      const followUp = await this.consumeFollowUps(options, closeIfEmpty);
      if (followUp.accepted) {
        nativeImageStartedForInput = false;
        nativeImageOfferedForInput = false;
        nativeImageAllowedForInput = followUp.allowsNativeImageGeneration === true;
      }
      return followUp;
    };
    const resetOutputContinuation = () => {
      outputContinuations = 0;
      unverifiedOutput = "";
    };
    let preparedNextRequestConfiguration: QueryRequestConfiguration | undefined;
    let acceptedChildFollowUpTurnFloor = 0;

    // The host may freeze a Run-scoped ceiling. It is applied locally to every
    // comparison so request configuration, setMaxTurns and accepted follow-ups
    // can only move the reusable engine's baseline, never this Run's ceiling.
    const hardMaxTurns = options.execution?.hardMaxTurns;
    const maxTurnsLimit = (): number => {
      const configuredLimit = this.maxTurns === 0 ? Infinity : Math.max(this.maxTurns, acceptedChildFollowUpTurnFloor);
      return Math.min(configuredLimit, hardMaxTurns ?? Infinity, repairTurnLimit ?? Infinity);
    };
    const refreshTurnLimit = async () => {
      if (!this.options.resolveRequestConfiguration) return;
      const configuration = await this.resolveRequestConfiguration(options);
      this.applyRequestMaxTurns(configuration.maxTurns);
      return configuration;
    };

    // 执行会话开始时的钩子函数
    if (options.execution?.profile?.executableHooks !== false) {
      await this.hookExecutor.execute("session_start", {});
    }

    turns: while (turnCount < maxTurnsLimit() || forceFinalResponse) {
      // The first request must use the same client that prepared its attachments.
      let followingInput = turnCount > 0 && preparedNextRequestConfiguration !== undefined;
      let requestConfiguration =
        turnCount === 0
          ? initialRequestConfiguration
          : (preparedNextRequestConfiguration ??
            (await this.resolveRequestConfiguration(options)));
      preparedNextRequestConfiguration = undefined;
      this.applyRequestMaxTurns(requestConfiguration.maxTurns);
      if (turnCount >= maxTurnsLimit() && !forceFinalResponse) {
        throw new MaxTurnsExceeded(maxTurnsLimit());
      }
      const childResults = options.execution?.childResults;
      if (childResults) {
        const wait = !followingInput && (forceFinalResponse || turnCount + 1 >= maxTurnsLimit());
        const reports = await childResults.collect({ wait });
        this.messages.push(...reports.map(input => ({ type: "user" as const, content: input.content })));
        if (completionCheckCommand && reports.length) resetOutputContinuation();
        if (wait && childResults.hasPending()) {
          const followUp = await consumeFollowUps();
          if (followUp.accepted) {
            if (completionCheckCommand) resetOutputContinuation();
            followingInput = true;
            requestConfiguration = followUp.requestConfiguration ?? requestConfiguration;
          }
        }
        if (followingInput && childResults.hasPending()) {
          // An accepted instruction needs its request and a report-based finish.
          // Keep that allowance when the host repeats its ordinary configuration.
          acceptedChildFollowUpTurnFloor = Math.max(acceptedChildFollowUpTurnFloor, turnCount + 2);
          requestConfiguration = this.preserveAcceptedFollowUp(requestConfiguration, turnCount + 1)!;
          this.applyRequestMaxTurns(requestConfiguration.maxTurns);
        }
      }
      if (requestConfiguration.contextWindow !== undefined) {
        this.compactService.setContextWindow(
          requestConfiguration.contextWindow,
        );
      }
      if (requestConfiguration.maxOutputTokens !== undefined) {
        this.compactService.setOutputReserve(
          requestConfiguration.maxOutputTokens,
        );
      }
      // Reserve the last request under a frozen child cap for a tool-free
      // partial summary. Do not make an extra request after reaching the cap.
      if (hardMaxTurns !== undefined && turnCount + 1 >= maxTurnsLimit()) {
        childFinalizing = true;
      }
      const forcedFinalTurn = forceFinalResponse || childFinalizing;
      const deferText = Boolean(completionCheckCommand || childResults?.hasPending());
      const continuingOutput = outputContinuations > 0 && !forcedFinalTurn;
      const hostImageTool = runToolRegistry.inspect("ImageGeneration")?.source.kind === "agent"
        ? runToolRegistry.get("ImageGeneration")
        : undefined;
      const checkNativeImagePermission = async (): Promise<boolean> => {
        if (!hostImageTool || this.options.canUseNetwork?.() === false) return false;
        const decision = await this.permissionChecker.checkTool(hostImageTool.name, {}, hostImageTool.inputSchema).catch(() => undefined);
        return decision?.action === "allow" && this.options.canUseNetwork?.() !== false;
      };
      const canOfferNativeImage: boolean = hostImageTool !== undefined && requestConfiguration.client.supportsNativeImageGeneration === true
        && options.execution?.allowsNativeImageGeneration === true && nativeImageAllowedForInput
        && !nativeImageStartedForInput && !forcedFinalTurn && !continuingOutput && !completionCheckCommand
        && endRunDefinitions.size === 0 && !trajectoryControl.hiddenTools.includes(hostImageTool.name)
        && await checkNativeImagePermission();
      const hiddenTools: readonly string[] = hostImageTool && (canOfferNativeImage || nativeImageOfferedForInput)
        ? [...trajectoryControl.hiddenTools, hostImageTool.name]
        : trajectoryControl.hiddenTools;
      const requestToolRegistry =
        toolDiscovery?.requestRegistry(
          hiddenTools,
          forcedFinalTurn,
        ) ??
        toolRegistryForNames(
          runToolRegistry,
          forcedFinalTurn
            ? []
            : runToolRegistry
                .getAll()
                .filter(
                  (tool) => !hiddenTools.includes(tool.name),
                )
                .map((tool) => tool.name),
        );
      const tools = requestToolRegistry.getAll();
      const runSystemPrompt = requestConfiguration.systemPromptForTools
        ? await requestConfiguration.systemPromptForTools(tools)
        : (requestConfiguration.systemPrompt ??
          (this.options.systemPromptForTools
            ? await this.options.systemPromptForTools(
                tools,
                options.execution?.tools,
              )
            : options.execution?.tools &&
                this.options.systemPromptForRun
              ? await this.options.systemPromptForRun(
                  options.execution.tools,
                )
              : this.systemPrompt));
      this.lastRunPrompt = { systemPrompt: runSystemPrompt };
      const discoveryGuidance =
        toolDiscovery && requestToolRegistry.has(toolDiscovery.searchToolName)
          ? `Additional authorized tool definitions are deferred. Use ${toolDiscovery.searchToolName} to find relevant tools by task or exact name. Selected definitions become callable in the next model request, not in the search batch. Search does not grant permissions. Do not scan installation directories or unpack plugin archives to discover tools.`
          : undefined;
      const baseSystemPrompt = this.composeTurnSystemPrompt(
        memoryContext,
        discoveryGuidance
          ? appendSystemGuidance(runSystemPrompt, discoveryGuidance)
          : runSystemPrompt,
      );
      const turnSystemPrompt = contribution?.systemGuidance
        ? appendSystemGuidance(baseSystemPrompt, contribution.systemGuidance)
        : baseSystemPrompt;
      const budgetSystem = hardMaxTurns !== undefined && !forcedFinalTurn
        ? appendSystemGuidance(turnSystemPrompt,
            `本次运行含当前轮还剩 ${maxTurnsLimit() - turnCount} 轮，其中最后 1 轮只用于无工具收尾。请据此安排必要检查；最终区分已有证据、尚未验证的事项和阻碍。`)
        : turnSystemPrompt;
      const recoverySystem = forcedFinalTurn
        ? appendSystemGuidance(
            budgetSystem,
            childFinalizing
              ? CHILD_FINALIZATION_PROMPT
              : RECOVERY_FINALIZATION_PROMPT,
          )
        : budgetSystem;
      const trajectorySystem = trajectoryControl.guidance
        ? appendSystemGuidance(recoverySystem, trajectoryControl.guidance)
        : recoverySystem;
      const system = continuingOutput
        ? appendSystemGuidance(trajectorySystem, OUTPUT_CONTINUATION_PROMPT)
        : trajectorySystem;
      const continuedDraft: Message | undefined = continuingOutput && unverifiedOutput
        ? { type: "assistant", phase: "final_answer", content: unverifiedOutput }
        : undefined;
      const requestHistory = () => continuedDraft ? [...this.messages, continuedDraft] : this.messages;
      const toolImage = nextToolImage;
      nextToolImage = undefined;
      const modelHistory = (includeImage: boolean): Message[] => {
        const messages = requestHistory();
        if (!includeImage || !toolImage?.image.isCurrent()) return messages;
        for (let index = messages.length - 1; index >= 0; index--) {
          const result = messages[index];
          if (result?.type !== "tool_result" || result.toolUseId !== toolImage.toolUseId) continue;
          const projected = [...messages];
          projected[index] = { ...result, content: [...result.content, { type: "image", source: toolImage.image.source }] };
          return projected;
        }
        return messages;
      };
      // 历史以外的输入也占用上下文：使用本轮实际系统提示和可见工具定义。
      const inputTokenOverhead = this.compactService.estimateTokens([
        { type: "system", content: system ?? "" },
        { type: "system", content: tools.length ? JSON.stringify(tools.map(tool => ({
          name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        }))) : "" },
        ...(continuedDraft ? [continuedDraft] : []),
      ]);
      const buildRequest = (includeImage = false) => createTurnRequest({
        model: requestConfiguration.model,
        messages: modelHistory(includeImage),
        system,
        tools,
        maxOutputTokens: requestConfiguration.maxOutputTokens,
        reasoningEffort: requestConfiguration.reasoningEffort,
        supportsImageInput: requestConfiguration.supportsImageInput,
      });
      const measuredInputTokens = this.contextInputMeasurement.estimate(
        buildRequest(true), requestConfiguration, requestHistory(),
        messages => this.compactService.estimateTokens(messages),
      );
      await this.compactHistory(requestConfiguration, options, "auto", inputTokenOverhead, measuredInputTokens);
      this.appliedRequestConfiguration = requestConfiguration;
      if (this.options.resolveRequestConfiguration) {
        await options.execution?.emit({
          type: "domain.event",
          data: {
            name: "request.configuration",
            payload: {
              revision: requestConfiguration.revision,
              model: requestConfiguration.model,
              ...(requestConfiguration.provider
                ? { provider: requestConfiguration.provider }
                : {}),
              ...(requestConfiguration.effort !== undefined
                ? { effort: requestConfiguration.effort }
                : {}),
            },
          },
        });
      }
      const policy = normalizeModelRetryPolicy(this.options.modelRetry);
      const generationId = randomUUID();
      const retryCounters: RetryCounters = { request: 0, stream: 0, total: 0 };
      let recoveryDeadlineAt: number | undefined;
      let attempt = 1;
      let contextRecoveryAttempted = false;

      let assistantText = "";
      let toolUses: ToolUseBlock[] = [];
      let checkingCompletion = false;
      let stopReason = "end_turn";

      let request = buildRequest();
      let inputBoundary = this.contextInputMeasurement.capture(request, requestConfiguration, requestHistory());
      let imagePrepared = false;
      let imageInAttempt = false;
      const prepareRequest: (() => Promise<StreamMessageParams>) | undefined = toolImage || canOfferNativeImage ? async () => {
        const allowImageGeneration = canOfferNativeImage && await checkNativeImagePermission();
        nativeImageOfferedForInput ||= allowImageGeneration;
        let prepared = request;
        if (toolImage && !imagePrepared && toolImage.image.isCurrent()) {
          imagePrepared = true;
          prepared = buildRequest(true);
          inputBoundary = this.contextInputMeasurement.capture(prepared, requestConfiguration, requestHistory());
          imageInAttempt = prepared.messages.some(message => message.type === "tool_result"
            && message.toolUseId === toolImage.toolUseId
            && message.content.some(block => block.type === "image" && block.source === toolImage.image.source));
          if (imageInAttempt) prepared = { ...prepared, isEphemeralImageCurrent: toolImage.image.isCurrent };
        }
        return allowImageGeneration ? { ...prepared, allowImageGeneration: true as const } : prepared;
      } : undefined;

      // 网络重试冻结请求；接口明确报超长时，仅允许压缩后重建请求一次。
      // 临时窗口图像仅在首个实际调用前附上，重试沿用无图的请求。
      while (true) {
        imageInAttempt = false;
        yield { type: "generation_started", generationId, attempt };

        const modelAttempt: ModelAttemptResult = yield* runModelAttempt({
          deferText,
          client: requestConfiguration.client,
          request,
          prepareRequest,
          generationId, attempt, policy, recoveryDeadlineAt,
          purpose: forcedFinalTurn ? "finalization" : "generation",
          provider: requestConfiguration.provider,
          signal: options.signal, execution: options.execution,
          settleUsage: (usage, incomplete) => this.settleModelAttempt(usage, incomplete),
        });
        assistantText = modelAttempt.text;
        const assistantReasoning = modelAttempt.reasoning;
        const assistantReasoningReplay = modelAttempt.reasoningReplay;
        const assistantReasoningSegments = modelAttempt.reasoningSegments;
        const assistantPhase = modelAttempt.phase;
        const attemptToolUses = modelAttempt.toolUses;
        const attemptUsage = modelAttempt.usage;
        const attemptFailed = modelAttempt.failure;
        const clientInvoked = modelAttempt.clientInvoked;
        nativeImageStartedForInput ||= modelAttempt.nativeImageStarted;
        stopReason = modelAttempt.stopReason;
        if (attemptFailed) {
          this.settleModelAttempt(attemptUsage, clientInvoked);
          yield attemptFinishedEvent(
            generationId,
            attempt,
            options.signal?.aborted ? "interrupted" : "failed",
            attemptUsage,
            clientInvoked ? undefined : true,
          );

          if (options.signal?.aborted) throw options.signal.reason;
          // The provider may already have fulfilled or charged for the image.
          if (modelAttempt.nativeImageStarted) throw attemptFailed;
          if (!contextRecoveryAttempted && attemptFailed.info.kind === "invalid_request"
            && isPromptTooLongError(attemptFailed)) {
            contextRecoveryAttempted = true;
            const before = this.compactService.estimateTokens(this.messages);
            await this.compactHistory(requestConfiguration, options, "reactive", inputTokenOverhead);
            if (this.compactService.estimateTokens(this.messages) < before) {
              request = buildRequest();
              inputBoundary = this.contextInputMeasurement.capture(request, requestConfiguration, requestHistory());
              attempt++;
              continue;
            }
            throw attemptFailed;
          }
          if (!attemptFailed.info.retryable) throw attemptFailed;

          if (recoveryDeadlineAt === undefined) {
            recoveryDeadlineAt = Date.now() + policy.recoveryBudgetMs;
          }
          const now = Date.now();
          const delay = nextModelRetryDelay({
            failure: attemptFailed.info,
            counters: retryCounters,
            policy,
            now,
            deadlineAt: recoveryDeadlineAt,
            random: Math.random(),
          });
          if (delay === undefined) throw attemptFailed;

          if (attemptFailed.info.phase === "request") retryCounters.request++;
          else retryCounters.stream++;
          retryCounters.total++;

          yield {
            type: "model_retry",
            generationId,
            attempt,
            retryNumber: retryCounters.total,
            maxRetries: policy.maxTotalRetries,
            reason: attemptFailed.info.kind,
            nextRetryAt: now + delay,
            recoveryDeadlineAt,
          };
          await waitForModelRetry(delay, options.signal);
          attempt++;
          continue;
        }

        if (clientInvoked && imageInAttempt && toolImage?.image.isCurrent()) toolImage.image.onPresented?.();
        // Settle before yielding buffered output: cancellation at those yields
        // must not strand a request whose provider has already returned.
        toolUses = attemptToolUses;
        this.settleModelAttempt(attemptUsage, false);
        this.contextInputMeasurement.record(inputBoundary, attemptUsage);
        if (forcedFinalTurn && toolUses.length > 0) {
          // A provider can still emit a tool call when tools were omitted.
          // Reject it before recording an unexecuted call as committed history.
          yield attemptFinishedEvent(
            generationId,
            attempt,
            "failed",
            attemptUsage,
          );
          if (childFinalizing) throw new MaxTurnsExceeded(maxTurnsLimit());
          throw new ModelRequestFailure(
            "模型在停止工具调用后仍返回了工具请求，本次请求未执行",
            { kind: "protocol", phase: "stream", retryable: false },
          );
        }
        yield attemptFinishedEvent(
          generationId,
          attempt,
          "completed",
          attemptUsage,
        );

        if (childResults?.hasPending() && (toolUses.length === 0 || toolUses.some(call =>
          [...endRunDefinitions].some(definition => definition.name === call.name)))) {
          const reports = await childResults!.collect({ wait: true });
          this.messages.push(...reports.map(input => ({ type: "user" as const, content: input.content })));
          if (completionCheckCommand) await refreshTurnLimit();
          const canContinue = !completionCheckCommand || turnCount + 1 < maxTurnsLimit();
          if (!canContinue && (reports.length || childResults!.hasPending())) {
            throw new MaxTurnsExceeded(maxTurnsLimit());
          }
          const followUp = canContinue ? await consumeFollowUps() : undefined;
          if (reports.length || followUp?.accepted) {
            if (completionCheckCommand) resetOutputContinuation();
            turnCount++;
            preparedNextRequestConfiguration = this.preserveAcceptedFollowUp(followUp?.requestConfiguration, turnCount);
            this.applyRequestMaxTurns(preparedNextRequestConfiguration?.maxTurns);
            continue turns;
          }
        }
        const pendingCheckCommand = toolUses.length === 0 ? completionCheckCommand : undefined;
        if (pendingCheckCommand && !isTruncatedStopReason(stopReason)) {
          if (forcedFinalTurn) throw new Error("运行已到达停止限制，未完成验收");
          if (!["stop", "end_turn", "stop_sequence"].includes(stopReason)) {
            throw new Error(`模型未正常结束（${stopReason}），未完成验收`);
          }
          await refreshTurnLimit();
          if (turnCount + 1 < maxTurnsLimit()) {
            const followUp = await consumeFollowUps();
            if (followUp.accepted) {
              resetOutputContinuation();
              turnCount++;
              preparedNextRequestConfiguration = this.preserveAcceptedFollowUp(followUp.requestConfiguration, turnCount);
              continue turns;
            }
          }
          if (repairTurnLimit !== undefined && !repairToolSucceeded) {
            throw new Error("验收未通过，返工期间没有新的成功工具结果");
          }
          checkingCompletion = true;
          toolUses = [createCompletionCheckCall(requestToolRegistry, pendingCheckCommand)];
        }
        const holdReply = Boolean(pendingCheckCommand || (completionCheckCommand && assistantPhase === "final_answer"));
        const committedText = holdReply ? "" : assistantText;
        if (deferText && committedText) yield { type: "text_delta", delta: committedText, ...(assistantPhase ? { phase: assistantPhase } : {}) };

        for (const progress of modelAttempt.progress) yield progress;
        for (const toolUse of toolUses) {
          yield { type: "tool_use_start", toolUse };
        }

        // 如果助手有文本、思考内容或工具调用，则将其添加到消息历史中
        if (committedText || toolUses.length > 0 || (!holdReply && assistantReasoning)) {
          this.messages.push({
            type: "assistant",
            content: committedText,
            phase:
              holdReply ? "commentary" :
                (assistantPhase ?? (toolUses.length > 0 ? "commentary" : "final_answer")),
            toolUses: toolUses.length > 0 ? toolUses : undefined,
            ...(assistantReasoning ? { reasoning: assistantReasoning } : {}),
            ...(assistantReasoningReplay
              ? { reasoningReplay: assistantReasoningReplay }
              : {}),
            ...(assistantReasoningSegments.length > 0
              ? { reasoningSegments: assistantReasoningSegments }
              : {}),
          });
        }

        // Tool-free completion is emitted after the boundary decision, so a
        // terminal truncation notice still precedes its completion event.
        if (toolUses.length > 0) yield { type: "complete", stopReason };
        forceFinalResponse = false;
        break;
      }

      if (toolUses.length > 0) {
        if (!checkingCompletion) resetOutputContinuation();
        // 执行所有请求的工具调用，并将结果作为工具结果消息加入历史记录
        const recoveringAtTurnStart = recoveryToolTurnsRemaining !== null;
        const modelImages = new Map<string, ModelToolImage>();
        const { results, fatalFailure, discoveryBlockedCalls, mcpProxyTargets } =
          await this.executeTools(
            toolUses,
            options.signal,
            options.execution,
            {
              model: requestConfiguration.model,
              ...(requestConfiguration.provider
                ? { provider: requestConfiguration.provider }
                : {}),
              ...(requestConfiguration.apiFormat
                ? { apiFormat: requestConfiguration.apiFormat }
                : {}),
            },
            checkingCompletion ? undefined : failedToolCalls,
            requestToolRegistry,
            internalTools,
            toolDiscovery,
            generationId,
            modelImages,
          );
        const deliveredResults: ToolUseEndEvent[] = [];
        const preparedResults = results.map((original, i) => {
          const toolUse = toolUses[i]!;
          const tool = requestToolRegistry.get(toolUse.name);
          const image = modelImages.get(toolUse.id);
          if (image && !original.isError) nextToolImage = { toolUseId: toolUse.id, image };
          const rawResult = withToolInputReuseHint(
            tool,
            toolUse,
            original,
            this.messages,
          );
          const result = {
            ...rawResult,
            content: formatToolResultForModel(
              rawResult,
              contribution?.exposeToolResultIds,
            ),
          };
          return { rawResult, result, modelResult: { ...result, content: this.budgetToolResultContent(result) } };
        });
        const ruleProgress = projectInstructionProgress(preparedResults.map(prepared => prepared.modelResult));
        for (let i = 0; i < preparedResults.length; i++) {
          const toolUse = toolUses[i]!;
          const tool = requestToolRegistry.get(toolUse.name);
          const { rawResult, result, modelResult } = preparedResults[i]!;
          const recoveryGuard = result.metadata?.recoveryGuard;
          // A rejected retry never ran, and its failure is already recorded. Re-recording it
          // would refresh the record to the current evidence revision, which silently voids
          // the "new evidence unlocks a retry" contract whenever the evidence arrives earlier
          // in the same batch — leaving the recovered call blocked and burning the recovery
          // budget until the engine forces a blocker report.
          // An unloaded definition has not failed at execution. Search can make
          // the identical direct/proxy call valid on the very next request.
          // The host also records this for an invoked proxy whose outer outcome is unknown.
          const awaitingDefinition = discoveryBlockedCalls.has(toolUse.id);
          const awaitingProjectRules = ruleProgress.has(result.toolUseId);
          if (
            !checkingCompletion &&
            !awaitingDefinition &&
            !awaitingProjectRules &&
            result.isError &&
            !toolUse.inputError &&
            !recoveryGuard &&
            (!tool || tool.safeToRetry !== true)
          ) {
            failedToolCalls.recordFailure(toolUse.name, toolUse.input);
          }
          if (recoveryGuard) {
            recoveryToolTurnsRemaining ??= RECOVERY_TOOL_TURNS;
          } else if (!result.isError || awaitingProjectRules) {
            failedToolCalls.noteEvidence();
          }
          this.messages.push({
            type: "tool_result",
            toolUseId: result.toolUseId,
            content: modelResult.content,
            isError: result.isError,
            ...toolFeedbackFields(result),
            ...(result.resultRef ? { resultRef: result.resultRef } : {}),
            ...(result.hostProjectInstructionKeys ? { hostProjectInstructionKeys: result.hostProjectInstructionKeys } : {}),
          });
          // Keep the model-only result formatting out of host-facing events for
          // retained plugin results. Ordinary results keep their existing
          // feedback blocks for consumers that rely on execution details.
          const mcpProxyTarget = mcpProxyTargets.get(toolUse);
          deliveredResults.push({
            type: "tool_use_end", toolUseId: result.toolUseId,
            ...(mcpProxyTarget ? { mcpProxyTarget } : {}),
            result: rawResult.metadata?.toolResultReadable === true || rawResult.resultRef
              ? rawResult
              : result,
          });
        }
        // Save the complete batch before a consumer can close this generator on delivery failure.
        yield* deliveredResults;
        if (fatalFailure) throw fatalFailure.error;
        // Cancellation still owes every committed call its full result, in model order.
        options.signal?.throwIfAborted();
        options.execution?.scope?.signal.throwIfAborted();
        if (checkingCompletion) {
          const failure = completionCheckFailure(results[0]!);
          await refreshTurnLimit();
          const canContinue = turnCount + 1 < maxTurnsLimit();
          if (failure) {
            if (!failure.repairable || repairTurnLimit !== undefined || !canContinue) {
              throw new Error(failure.message);
            }
            repairTurnLimit = turnCount + 1 + COMPLETION_REPAIR_TURNS;
          }
          const followUp = canContinue ? await consumeFollowUps(!failure) : undefined;
          if (failure || followUp?.accepted) {
            resetOutputContinuation();
            turnCount++;
            preparedNextRequestConfiguration = this.preserveAcceptedFollowUp(followUp?.requestConfiguration, turnCount);
            continue;
          }
          options.execution?.closeSteering();
          const finalText = unverifiedOutput + assistantText;
          if (finalText) {
            this.messages.push({ type: "assistant", phase: "final_answer", content: finalText });
            yield { type: "text_delta", phase: "final_answer", delta: finalText };
          }
          yield { type: "complete", stopReason };
          return;
        }
        if (repairTurnLimit !== undefined && results.some(result => !result.isError && result.executionState === "completed")) {
          repairToolSucceeded = true;
        }
        if (
          [...endRunDefinitions].some(
            (definition) =>
              runToolRegistry.get(definition.name) === definition &&
              results.some(
                (result, index) =>
                  toolUses[index]?.name === definition.name &&
                  !result.isError &&
                  result.executionState === "completed",
              ),
          )
        ) {
          options.execution?.closeSteering();
          return;
        }
        const recovery = decideToolBatchRecovery({
          results,
          projectInstructionProgress: ruleProgress,
          correctionTurns,
          recoveryToolTurnsRemaining,
          recoveringAtTurnStart,
          observeTrajectory: () => {
            // Single removable integration point for trajectory decisions.
            applyTrajectoryTracker(
              trajectoryTracker,
              {
                calls: toolUses.map((toolUse, index) => ({
                  toolUse,
                  result: results[index]!,
                  projectInstructionProgress: ruleProgress.has(results[index]!.toolUseId),
                })),
              },
              trajectoryControl,
            );
            return trajectoryControl.forceFinal;
          },
        });
        correctionTurns = recovery.correctionTurns;
        recoveryToolTurnsRemaining = recovery.recoveryToolTurnsRemaining;
        if (recovery.forceFinalResponse) forceFinalResponse = true;
        turnCount++;
        if (this.options.resolveRequestConfiguration) await refreshTurnLimit();
        if (turnCount >= maxTurnsLimit()) {
          options.execution?.closeSteering();
          throw new MaxTurnsExceeded(
            maxTurnsLimit(),
            childFinalizing && assistantText ? assistantText : undefined,
          );
        }
        preparedNextRequestConfiguration = this.preserveAcceptedFollowUp(
          (await consumeFollowUps()).requestConfiguration,
          turnCount,
        );
        continue;
      }

      // 无工具调用：若 turn 边界有 follow-up，则继续同一 submitMessage
      if (this.options.resolveRequestConfiguration) {
        preparedNextRequestConfiguration = await refreshTurnLimit();
      }
      if (turnCount + 1 >= maxTurnsLimit()) {
        options.execution?.closeSteering();
        if (completionCheckCommand) throw new Error("回复在验收前被截断，未完成验收");
        if (isTruncatedStopReason(stopReason)) {
          const notice = this.appendOutputTruncationNotice();
          assistantText += notice;
          yield { type: "text_delta", delta: notice };
        }
        yield { type: "complete", stopReason };
        // The reserved child finalization is never a success signal: it only
        // leaves committed text for the caller to treat as an incomplete result.
        if (childFinalizing) {
          throw new MaxTurnsExceeded(
            maxTurnsLimit(),
            assistantText ? assistantText : undefined,
          );
        }
        return;
      }
      const canContinueOutput = isTruncatedStopReason(stopReason)
        && !forcedFinalTurn && outputContinuations < 2;
      // Automatic continuation must leave steering open for input arriving in
      // the next segment. A real follow-up always wins at this boundary.
      const followUp = await consumeFollowUps(!canContinueOutput);
      if (followUp.accepted) {
        yield { type: "complete", stopReason };
        resetOutputContinuation();
        turnCount++;
        preparedNextRequestConfiguration = this.preserveAcceptedFollowUp(
          followUp.requestConfiguration,
          turnCount,
        );
        continue;
      }
      if (canContinueOutput) {
        if (completionCheckCommand) unverifiedOutput += assistantText;
        yield { type: "complete", stopReason };
        options.signal?.throwIfAborted();
        options.execution?.scope.signal.throwIfAborted();
        outputContinuations++;
        turnCount++;
        continue;
      }
      if (isTruncatedStopReason(stopReason)) {
        if (completionCheckCommand) throw new Error("回复在验收前被截断，未完成验收");
        yield { type: "text_delta", delta: this.appendOutputTruncationNotice() };
      }
      yield { type: "complete", stopReason };
      return;
    }

    throw new MaxTurnsExceeded(maxTurnsLimit());
  }

  private appendOutputTruncationNotice(): string {
    const notice = "\n\n⚠️ *回复已被截断：本轮输出长度达到上限。可发送「继续」让模型接着写完。*";
    const last = this.messages.at(-1);
    if (last?.type === "assistant") last.content += notice;
    else this.messages.push({ type: "assistant", content: notice, phase: "final_answer" });
    return notice;
  }

  private async consumeFollowUps(
    options: SubmitMessageOptions,
    closeIfEmpty = false,
  ): Promise<{
    accepted: boolean;
    requestConfiguration?: QueryRequestConfiguration;
    allowsNativeImageGeneration?: true;
  }> {
    const followUps = await (options.execution?.takeSteeredInputs({
      closeIfEmpty,
    }) ?? []);
    if (followUps.length === 0) return { accepted: false };
    const requestConfiguration =
      await this.resolveRequestConfiguration(options);
    const preparedFollowUps = await Promise.all(
      followUps.map((input) =>
        this.prepareUserContent(
          input.content,
          options.signal,
          requestConfiguration.client,
        ),
      ),
    );
    await this.appendAppliedUserInputs(
      preparedFollowUps, followUps.flatMap(input => input.id ? [input.id] : []), options.execution,
    );
    return {
      accepted: true,
      requestConfiguration,
      ...(followUps.every(input => input.allowsNativeImageGeneration === true) ? { allowsNativeImageGeneration: true } : {}),
    };
  }

  private async appendAppliedUserInputs(
    contents: (string | ContentBlock[])[],
    inputIds: string[],
    execution: SubmitMessageOptions["execution"],
  ): Promise<void> {
    const start = this.messages.length;
    this.messages.push(...contents.map(content => ({ type: "user" as const, content })));
    try {
      await execution?.markInputsApplied?.(inputIds);
    } catch (error) {
      this.messages.length = start;
      throw error;
    }
  }

  private prepareUserContent(
    content: string | ContentBlock[],
    signal?: AbortSignal,
    client = this.apiClient,
  ): Promise<string | ContentBlock[]> {
    return (
      client.prepareUserContent?.(content, { signal }) ??
      Promise.resolve(content)
    );
  }

  private async resolveRequestConfiguration(
    options: SubmitMessageOptions,
  ): Promise<QueryRequestConfiguration> {
    const configuration: QueryRequestConfiguration = this.options
      .resolveRequestConfiguration
      ? await this.options.resolveRequestConfiguration({
          signal: options.signal,
          tools: options.execution?.tools,
        })
      : {
          revision: 0,
          model: this.model,
          client: this.apiClient,
          ...(this.reasoningEffort
            ? { reasoningEffort: this.reasoningEffort }
            : {}),
        };
    const cap = options.execution?.profile?.maxOutputTokens;
    if (cap === undefined) return configuration;
    if (!Number.isSafeInteger(cap) || cap <= 0)
      throw new RangeError("Run output limit must be a positive safe integer");
    return {
      ...configuration,
      maxOutputTokens: Math.min(configuration.maxOutputTokens ?? cap, cap),
    };
  }

  private applyRequestMaxTurns(maxTurns: number | undefined): void {
    if (maxTurns === undefined) return;
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) {
      throw new RangeError("maxTurns must be a non-negative safe integer (0 means unlimited)");
    }
    this.maxTurns = maxTurns;
  }

  private preserveAcceptedFollowUp(
    configuration: QueryRequestConfiguration | undefined,
    nextTurnCount: number,
  ): QueryRequestConfiguration | undefined {
    if (!configuration) return undefined;
    const maxTurns = configuration.maxTurns ?? this.maxTurns;
    // Steering has already accepted this input; let its request finish if the limit just fell.
    return maxTurns > 0 && maxTurns <= nextTurnCount
      ? { ...configuration, maxTurns: nextTurnCount + 1 }
      : configuration;
  }

  private async compactHistory(
    configuration: QueryRequestConfiguration,
    options: SubmitMessageOptions,
    trigger: CompactTrigger,
    inputTokenOverhead: number,
    measuredInputTokens?: number,
  ): Promise<void> {
    this.compactService.setClient(this.createCompactClient(
      configuration.client, configuration.model, options.execution,
      configuration.provider, configuration.maxOutputTokens,
    ));
    this.compactService.setHookExecutor(
      options.execution?.profile?.executableHooks === false ? undefined : this.hookExecutor,
    );
    this.compactService.setProgressCallback((event) => options.execution?.emit({
      type: "domain.event",
      data: { name: "context_compaction", payload: event as unknown as Record<string, unknown> },
    }));
    try {
      this.messages = await this.compactService.autoCompact(
        this.messages, trigger, options.signal, inputTokenOverhead, measuredInputTokens,
      );
    } catch (error) {
      if (isAgentExecutionLimitError(error) || isModelAttemptControlFailure(error)) throw error;
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof CompactSummaryValidationError) throw error;
      if (trigger === "reactive") throw error;
      // 保留自动压缩失败时继续当前请求的既有行为。
    } finally {
      this.compactService.setHookExecutor(this.hookExecutor);
      this.compactService.setProgressCallback(this.options.compactProgressCallback);
      this.compactService.setClient(this.createCompactClient(
        configuration.client, configuration.model, undefined,
        configuration.provider, configuration.maxOutputTokens,
      ));
    }
    this.messages = sanitizeMessageHistory(this.messages);
  }

  /**
   * 每次实际请求恰好结算一次用量：已知快照累加一次，未知/不完整标记保留。
   * 不把适配器每次请求的累计快照重复相加。
   */
  private settleModelAttempt(
    usage: UsageSnapshot | undefined,
    incomplete: boolean,
  ): void {
    if (usage) this.costTracker.addUsage(usage);
    if (incomplete || usage?.metering?.completeness !== "complete")
      this.costTracker.markUsageIncomplete();
  }

  getHistory(): Message[] {
    return [...this.messages];
  }

  getAppliedRequestConfiguration(): QueryRequestConfiguration | undefined {
    return this.appliedRequestConfiguration;
  }

  /**
   * Runtime-owned prompt source for context-usage accounting.
   * The reminder is the exact transient suffix used by the latest submitted turn.
   */
  getContextUsagePromptSource(): {
    systemPrompt?: string;
    memoryReminderText?: string;
  } {
    const systemPrompt = this.lastRunPrompt
      ? this.lastRunPrompt.systemPrompt
      : this.systemPrompt;
    return {
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(this.lastMemoryReminderText
        ? { memoryReminderText: this.lastMemoryReminderText }
        : {}),
    };
  }

  /**
   * 用于手动调用压缩消息历史，以控制上下文长度
   */
  async compact(): Promise<void> {
    this.contextInputMeasurement.clear();
    // 手动维护可能发生在模型或客户端切换后，不能沿用上次运行的摘要配置。
    const configuration = await this.resolveRequestConfiguration({});
    if (configuration.contextWindow !== undefined) {
      this.compactService.setContextWindow(configuration.contextWindow);
    }
    if (configuration.maxOutputTokens !== undefined) {
      this.compactService.setOutputReserve(configuration.maxOutputTokens);
    }
    this.compactService.setClient(this.createCompactClient(
      configuration.client, configuration.model, undefined,
      configuration.provider, configuration.maxOutputTokens,
    ));
    const microResult = this.compactService.microCompact(this.messages);
    if (
      this.compactService.estimateTokens(microResult) <
      (this.options.maxTokens ?? 100_000)
    ) {
      this.messages = microResult;
      return;
    }
    this.messages = await this.compactService.autoCompact(this.messages);
  }

  clear(): void {
    this.contextInputMeasurement.clear();
    this.messages = [];
    this.costTracker.reset();
    this.lastRunPrompt = undefined;
    this.lastMemoryReminderText = undefined;
  }

  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
  }

  setApiClient(client: StreamingMessageClient): void {
    this.apiClient = client;
    this.compactService.setClient(
      this.createCompactClient(this.apiClient, this.model),
    );
  }

  setModel(model: string): void {
    this.model = model;
    // Keep the summarizer client pointed at the current model.
    this.compactService.setClient(
      this.createCompactClient(this.apiClient, this.model),
    );
  }

  /**
   * 压缩摘要使用独立的辅助重试包装，按次结算用量到同一 CostTracker。
   * 不能把主生成包进这里，避免双层重试或重复计费。
   */
  private createCompactClient(
    client: StreamingMessageClient,
    model: string,
    execution?: AgentExecutionContext,
    provider?: string,
    maxOutputTokens?: number,
  ): CompactClient {
    return toCompactClient(client, model, {
      policy: this.options.modelRetry,
      limits: execution?.limits,
      scope: execution?.scope,
      modelAttempts: execution?.modelAttempts,
      maxOutputTokens:
        execution?.profile?.maxOutputTokens === undefined
          ? maxOutputTokens
          : Math.min(
              execution.profile.maxOutputTokens,
              maxOutputTokens ?? execution.profile.maxOutputTokens,
            ),
      provider,
      onAttemptStarted: async (data) => {
        await execution?.emit({ type: "model.attempt.started", data });
      },
      onAttemptFinished: async (event) => {
        if (event.usage) this.costTracker.addUsage(event.usage);
        if (event.usageStatus !== "complete")
          this.costTracker.markUsageIncomplete();
        await execution?.emit({
          type: "model.attempt.finished",
          data: {
            generationId: event.generationId,
            attempt: event.attempt,
            status: event.status,
            usageStatus: event.usageStatus,
            ...(event.usage ? { usage: event.usage } : {}),
            ...(event.notDispatched
              ? { notDispatched: event.notDispatched }
              : {}),
          },
        });
        if (event.usage)
          await execution?.emit({
            type: "usage.updated",
            data: { usage: event.usage },
          });
      },
    });
  }

  setMaxTurns(max: number): void {
    this.maxTurns = max;
  }

  loadMessages(messages: Message[]): void {
    this.contextInputMeasurement.clear();
    this.messages = [...messages];
  }

  getTotalUsage(): UsageSnapshot {
    return this.costTracker.getTotal();
  }

  /**
   * 执行一组工具调用请求，并在执行前进行权限检查、钩子拦截及用户确认。
   *
   * 每项调用按组顺序检查权限；致命错误停止未启动调用，等待已启动调用结算。
   * 对于允许执行的工具，会在执行前后触发相应的生命周期钩子（pre_tool_use 和 post_tool_use）。
   * 最终返回与输入顺序对应的完整结果和首个致命错误。
   *
   * @param toolUses - 需要执行的工具调用块数组，包含工具名称、输入参数等信息。
   * @returns 完整结果与首个致命错误（若有）；调用者先保存结果再传播错误。
   */
  private async executeTools(
    toolUses: ToolUseBlock[],
    signal?: AbortSignal,
    execution?: AgentExecutionContext,
    requestConfiguration?: ToolContext["requestConfiguration"],
    failedToolCalls?: ToolFailureMemory,
    toolRegistry: IToolRegistry = visibleToolRegistry(
      this.toolRegistry,
      this.allowedTools,
    ),
    internalTools: ReadonlySet<string> = new Set(),
    toolDiscovery?: RunToolDiscovery,
    generationId?: string,
    modelImages?: Map<string, ModelToolImage>,
  ): Promise<{
    results: ToolExecutionResult[];
    fatalFailure?: { error: unknown };
    discoveryBlockedCalls: ReadonlySet<string>;
    mcpProxyTargets: ReadonlyMap<ToolUseBlock, string>;
  }> {
    const discoveryBlockedCalls = new Set<string>();
    const mcpProxyTargets = new Map<ToolUseBlock, string>();
    const checkedMcpResults = new WeakMap<ToolResult, { call: ToolUseBlock; name: string }>();
    const catalogNames = toolDiscovery?.getEligibleNames() ?? new Set<string>();
    const projectInstructions = projectInstructionState(this.messages, async path =>
      (await this.permissionChecker.checkTool("Read", { file_path: path })).action === "allow");
    const outcome = await executeCheckedTools({
      captureToolExecution: this.options.captureToolExecution,
      toolUses,
      generationId,
      toolRegistry,
      messages: this.messages,
      permissionChecker: this.permissionChecker,
      hookExecutor: this.hookExecutor,
      signal,
      execution,
      timeoutMs: this.options.toolTimeoutMs,
      internalTools,
      failedToolCalls,
      observeToolReturn: (toolUse, result) => {
        const target = checkedMcpResults.get(result);
        // A proxy must return the actual checked result of its own call.
        if (target?.call === toolUse) mcpProxyTargets.set(toolUse, target.name);
      },
      createToolContext: (toolUse, toolAttemptId, control) => {
        const context = this.createToolContext(
          toolUse,
          toolAttemptId,
          toolRegistry,
          {
            signal,
            execution,
            requestConfiguration,
            projectInstructions,
            toolDiscovery: toolUse.name === toolDiscovery?.searchToolName ? toolDiscovery : undefined,
            onUnexposedTool: name => {
              if (catalogNames.has(name)) discoveryBlockedCalls.add(toolUse.id);
            },
            onMcpProxyResult: (result, name) => checkedMcpResults.set(result, { call: toolUse, name }),
            ...control,
          },
        );
        if (modelImages && internalTools.has(toolUse.name)) {
          context.attachModelImage = (source, isCurrent, onPresented) => { modelImages.set(toolUse.id, { source, isCurrent, onPresented }); };
        }
        return context;
      },
      isTrustedSummary: (toolUse, definition) =>
        this.isTrustedSummary(toolUse, definition, toolRegistry, execution),
    });
    if (toolDiscovery)
      outcome.results = outcome.results.map((result) => {
        if (
          !toolRegistry.has(result.toolName) &&
          catalogNames.has(result.toolName)
        )
          discoveryBlockedCalls.add(result.toolUseId);
        return discoveryBlockedCalls.has(result.toolUseId)
          ? {
              ...result,
              recoveryHint: `Use ${toolDiscovery.searchToolName} to discover authorized tools, then call a returned tool in the next request.`,
            }
          : result;
      });
    outcome.results = await this.retainToolResults(outcome.results, execution, error => { outcome.fatalFailure ??= { error }; });
    return { ...outcome, discoveryBlockedCalls, mcpProxyTargets };
  }

  /** Executes one captured tool without requesting a model or changing conversation history. */
  async executeTool(
    toolUse: ToolUseBlock,
    options: {
      signal?: AbortSignal;
      execution: AgentExecutionContext;
      onResult?: (result: ToolExecutionResult) => Promise<void>;
    },
  ): Promise<ToolExecutionResult> {
    const execution = options.execution;
    const toolRegistry = capturedToolRegistry(execution.tools ?? new Map());
    const signal = AbortSignal.any([
      execution.scope.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    let { results, fatalFailure } = await executeCheckedTools({
      captureToolExecution: this.options.captureToolExecution,
      toolUses: [{ ...toolUse }],
      toolRegistry,
      messages: [],
      permissionChecker: this.permissionChecker,
      hookExecutor: this.hookExecutor,
      signal,
      execution,
      timeoutMs: this.options.toolTimeoutMs,
      createToolContext: (call, attemptId, control) =>
        this.createToolContext(
          call,
          attemptId,
          toolRegistry,
          { signal, execution, ...control },
        ),
      isTrustedSummary: (call, definition) =>
        this.isTrustedSummary(call, definition, toolRegistry, execution),
    });
    const result = (await this.retainToolResults(results, execution, error => { fatalFailure ??= { error }; }))[0]!;
    try {
      await options.onResult?.(result);
    } catch (error) {
      if (fatalFailure) throw new AggregateError([fatalFailure.error, error], "Tool result delivery and execution lifecycle failed");
      throw error;
    }
    if (fatalFailure) throw fatalFailure.error;
    return result;
  }

  private async retainToolResults(
    results: ToolExecutionResult[],
    execution?: AgentExecutionContext,
    onFailure?: (error: unknown) => void,
  ): Promise<ToolExecutionResult[]> {
    const archived: ToolExecutionResult[] = [];
    for (const original of results) {
      // Tool-returned data never establishes an archive capability.
      const { resultRef: _untrusted, ...result } = original;
      const binding = execution?.tools?.get(result.toolName);
      const reader = binding?.source?.kind === "builtin" && isToolResultReader(binding.definition, binding.definitionIdentity);
      if (execution?.toolResults && binding && !reader && result.executionState !== "not_started"
        && result.executionState !== "unknown" && !execution.scope.signal.aborted) {
        try {
          const resultRef = await execution.toolResults.retain(result, binding.source);
          if (!execution.scope.signal.aborted) {
            archived.push({ ...result, resultRef });
            continue;
          }
        } catch (error) {
          // Cancellation revokes the bound archive, but committed results still need delivery.
          if (!execution.scope.signal.aborted) { if (onFailure) onFailure(error); else throw error; }
        }
      }
      archived.push(result);
    }
    if (!execution?.profile?.toolResultReferences) return archived;
    for (const [id, entry] of this.recentToolResults)
      if (entry.runId !== execution.scope.runId)
        this.recentToolResults.delete(id);
    const view = execution.tools;
    if (!view) return archived;
    return archived.map((result) => {
      this.recentToolResults.delete(result.toolUseId);
      if (result.executionState === "not_started") return result;
      const binding = view.get(result.toolName);
      if (!binding) return result;
      const actual = {
        toolUseId: result.toolUseId,
        toolName: result.toolName,
        content: result.content,
        isError: result.isError,
      };
      let json: string;
      try {
        json = JSON.stringify(actual);
      } catch {
        return result;
      }
      const bytes = Buffer.byteLength(json);
      if (bytes > 256_000) return result;
      this.recentToolResults.set(result.toolUseId, {
        runId: execution.scope.runId,
        result: JSON.parse(json),
        bytes,
        binding,
      });
      let size = [...this.recentToolResults.values()].reduce(
        (total, entry) => total + entry.bytes,
        0,
      );
      while (size > 1_000_000 || this.recentToolResults.size > 16) {
        const id = this.recentToolResults.keys().next().value!;
        size -= this.recentToolResults.get(id)!.bytes;
        this.recentToolResults.delete(id);
      }
      return {
        ...result,
        metadata: { ...result.metadata, toolResultReadable: true },
      };
    });
  }

  private budgetToolResultContent(result: Pick<ToolExecutionResult, "content" | "resultRef" | "hostProjectInstructionKeys">): ContentBlock[] {
    const instructions = protectedProjectInstructionBlocks(result);
    const hint = result.resultRef ? toolResultReferenceHint(result.resultRef) : undefined;
    const content = hint?.type === "text"
      ? result.content.filter(block => block.type !== "text" || block.text !== hint.text)
      : result.content;
    const budgeted = applyToolOutputBudget(content.filter(block => !instructions.includes(block)), this.options.toolOutputPolicy);
    return hint ? [...instructions, ...budgeted, hint] : [...instructions, ...budgeted];
  }

  private createToolContext(
    toolUse: ToolUseBlock, toolAttemptId: string, toolRegistry: IToolRegistry,
    options: {
      signal?: AbortSignal;
      execution?: AgentExecutionContext;
      requestConfiguration?: ToolContext["requestConfiguration"];
      toolDiscovery?: ToolDiscovery;
      onUnexposedTool?: (name: string) => void;
      onMcpProxyResult?: (result: ToolResult, name: string) => void;
      reportFatalFailure?: (error: unknown) => void;
      dispatchSignal?: AbortSignal;
      projectInstructions?: ToolContext["projectInstructions"];
    },
  ): ToolContext {
    const { signal, execution, requestConfiguration, toolDiscovery, onUnexposedTool, onMcpProxyResult, reportFatalFailure, dispatchSignal, projectInstructions } = options;
    const context = createToolExecutionContext({
      canUseNetwork: this.options.canUseNetwork?.(),
      cwd: this.cwd, sessionId: this.sessionId, environment: this.options.executionEnvironment,
      toolUse, toolAttemptId, toolRegistry, signal, execution, requestConfiguration, toolDiscovery,
      permissionChecker: this.permissionChecker,
      setPlanMode: this.options.setPlanMode,
      projectInstructions: projectInstructions && this.isTrustedSummary(toolUse, toolRegistry.get(toolUse.name)!, toolRegistry, execution)
        ? projectInstructions : undefined,
      readToolResult: id => {
        const entry = this.recentToolResults.get(id);
        const binding =
          entry && execution?.tools?.get(entry.result.toolName);
        if (
          !execution ||
          !entry ||
          entry.runId !== execution.scope.runId ||
          !binding ||
          binding.source?.kind !== entry.binding.source?.kind ||
          binding.source?.id !== entry.binding.source?.id ||
          binding.definitionIdentity !== entry.binding.definitionIdentity ||
          binding.definition.execute !== entry.binding.definition.execute ||
          (!binding.definitionIdentity &&
            binding.invoke !== entry.binding.invoke)
        )
          return undefined;
        return structuredClone(entry.result);
      },
      invokeTool: async (name, input, options) => {
        if (!toolRegistry.has(name)) {
          onUnexposedTool?.(name);
          return {content: [{type: "text", text: "Unknown or disallowed tool: " + name}],
            isError: true, failureKind: "policy", executionState: "not_started"};
        }
        const isMcpProxyCall = toolUse.name === "McpToolCall"
          && toolRegistry.inspect(toolUse.name)?.source.kind === "builtin"
          && toolRegistry.inspect(name)?.source.kind === "mcp";
        const innerSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          ...(options?.signal ? [options.signal] : []),
        ]);
        const innerExecution = execution
          ? {
              ...execution,
              emit: async (
                event: Parameters<AgentExecutionContext["emit"]>[0],
              ) => {
                // The delegated target is not an additional model-issued tool part.
                if (
                  event.type === "domain.event" &&
                  event.data.name === "tool.lifecycle"
                )
                  return;
                await execution.emit(event);
              },
            }
          : undefined;
        const { results, fatalFailure } = await executeCheckedTools({
          captureToolExecution: this.options.captureToolExecution,
          toolUses: [{ type: "tool_use", id: `nested_${randomUUID()}`, name, input }],
          toolRegistry,
          messages: [],
          permissionChecker: this.permissionChecker,
          hookExecutor: this.hookExecutor,
          signal: innerSignal,
          execution: innerExecution,
          onFatalFailure: reportFatalFailure,
          dispatchSignal,
          timeoutMs:
            options?.deadlineAt === undefined
              ? this.options.toolTimeoutMs
              : Math.max(1, options.deadlineAt - Date.now()),
          createToolContext: (call, attemptId, control) =>
            this.createToolContext(
              call,
              attemptId,
              toolRegistry,
              { signal: innerSignal, execution: innerExecution, requestConfiguration, projectInstructions, ...control },
            ),
          isTrustedSummary: () => false,
        });
        if (fatalFailure && results[0]?.executionState !== "completed") throw fatalFailure.error;
        // A host failure still stops the parent, but cannot erase a returned fact.
        if (fatalFailure) reportFatalFailure?.(fatalFailure.error);
        const [result] = await this.retainToolResults(results, innerExecution, error => reportFatalFailure?.(error));
        if (isMcpProxyCall && result?.mcpResult && !result.isError && result.executionState === "completed") {
          onMcpProxyResult?.(result, name);
        }
        return result!;
      },
    });
    return context;
  }
  private isTrustedSummary(
    toolUse: ToolUseBlock,
    definition: ToolDefinition,
    toolRegistry: IToolRegistry,
    execution?: AgentExecutionContext,
  ): boolean {
    const source = toolRegistry.inspect(toolUse.name)?.source.kind;
    return (
      source === "builtin" ||
      (source === "agent" &&
        this.isTrustedOverride(
          toolUse.name,
          definition,
          execution?.tools,
        ))
    );
  }

  private isTrustedOverride(
    name: string,
    tool: ToolDefinition,
    view?: AgentExecutionContext["tools"],
  ): boolean {
    const approved = this.trustedOverrides.get(name);
    if (!approved) return false;
    if (view) {
      const binding = view.get(name);
      return (
        binding?.definitionIdentity === approved.identity &&
        binding.definition.execute === approved.execute &&
        tool.execute === binding.invoke
      );
    }
    return (
      toolDefinitionIdentity(tool) === approved.identity &&
      tool.execute === approved.execute
    );
  }
}
