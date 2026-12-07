import { readonlyMap } from "@vykor/agent-contracts";
import { bindPreparedToolResults } from "./tool-results.js";
import { createStructuredDelivery, type StructuredDeliveryController } from "./delivery/structured-delivery.js";
import type {
  AgentEffects,
  AppliedInputStateSnapshot,
  AgentEventContext,
  AgentEventInput,
  AgentExecutionContext,
  AgentInputReceipt,
  AgentRunHandle,
  AgentRunResult,
  AgentRunSettlement,
  AgentRunScope,
  AgentSteerInput,
  PreparedAgentRun,
  RunToolBinding,
  StreamEvent,
} from "@vykor/agent-contracts";
import {
  AgentRunNotAcceptingInputError,
  ChildRunTerminationError,
  ModelRequestFailure,
} from "@vykor/agent-contracts";
const randomUUID = () => globalThis.crypto.randomUUID();

import type {
  ChildFailureKind,
  ChildPartialResult,
} from "@vykor/agent-contracts";
import type { ContentBlock } from "@vykor/agent-contracts";
import { MaxTurnsExceeded } from "@vykor/core/engine";

import type { AgentChildManager } from "./children/child-agent.js";
import { abortError, serializeError } from "./agent-errors.js";
import type { AgentEventBus } from "./event-source.js";

export interface FrameworkAgentRunOptions {
  outputContract?: import("@vykor/agent-contracts").AgentOutputContract;
  bindToolDispatch?: import("@vykor/agent-contracts").ToolDispatchCheckFactory;
  agentId: string;
  sessionId: string;
  getHistory: import("@vykor/core/engine").IQueryEngine["getHistory"];
  engine: Pick<
    import("@vykor/core/engine").IQueryEngine,
    "submitMessage" | "getTotalUsage"
  >;
  preparation: import("@vykor/agent-contracts").AgentRunPreparation;
  limits?: AgentExecutionContext["limits"];
  profile?: AgentExecutionContext["profile"];
  contribution?: import("@vykor/agent-contracts").AgentRunContribution;
  tools?: ReadonlyMap<string, import("@vykor/agent-contracts").RunToolBinding>;
  allowsNativeImageGeneration?: true;
  eventBus: AgentEventBus;
  effects: AgentEffects;
  children: AgentChildManager;
  identity?: {
    childId?: string;
    parentSessionId?: string;
    parentRunId?: string;
  };
  content: string | ContentBlock[];
  inputItems?: readonly unknown[];
  ids: { inputId: string; runId: string; traceId: string };
  externalSignal?: AbortSignal;
  hardMaxTurns?: number;
  delivery: "queue" | "steer";
  metadata?: Record<string, unknown>;
  onSettled(
    result: AgentRunResult | undefined,
    toolActivity: FrameworkAgentRunToolActivity | undefined,
  ): void;
}

export interface FrameworkAgentRunToolActivity {
  toolUses: Array<{ id: string; name: string; input: unknown }>;
  toolResults: Array<{ toolUseId: string; isError: boolean | undefined }>;
}

interface PendingSteer {
  input: AgentSteerInput;
  receipt: ReturnType<typeof deferred<AgentInputReceipt>>;
}

/** 把模型输出映射成 AgentEvent，其余事件交给调用方。 */
export function streamEventToAgentEvent(
  event: StreamEvent,
): AgentEventInput | undefined {
  if (event.type === "tool_generation_progress") {
    const { type: _, ...payload } = event;
    return {
      type: "domain.event",
      data: { name: "tool.generation.progress", payload },
    };
  }
  if (event.type === "text_delta") {
    return {
      type: "output.text.delta",
      data: {
        delta: event.delta,
        ...(event.phase ? { phase: event.phase } : {}),
      },
    };
  }
  if (event.type === "reasoning_delta") {
    return {
      type: "output.reasoning.delta",
      data: { delta: event.delta, source: event.source },
    };
  }
  if (event.type === "image_generation_started") {
    const { type: _, ...data } = event;
    return { type: "output.image.started", data };
  }
  if (event.type === "image_generation_completed") {
    const { type: _, ...data } = event;
    return { type: "output.image.completed", data };
  }
  if (event.type === "generation_started") {
    return {
      type: "output.generation.started",
      data: { generationId: event.generationId, attempt: event.attempt },
    };
  }
  if (event.type === "model_retry") {
    return {
      type: "model.retry.scheduled",
      data: {
        generationId: event.generationId,
        attempt: event.attempt,
        retryNumber: event.retryNumber,
        maxRetries: event.maxRetries,
        reason: event.reason,
        nextRetryAt: event.nextRetryAt,
        recoveryDeadlineAt: event.recoveryDeadlineAt,
      },
    };
  }
  if (event.type === "model_attempt_finished") {
    return {
      type: "model.attempt.finished",
      data: {
        generationId: event.generationId,
        attempt: event.attempt,
        status: event.status,
        usageStatus: event.usageStatus,
        ...(event.usage ? { usage: event.usage } : {}),
        ...(event.notDispatched ? { notDispatched: event.notDispatched } : {}),
      },
    };
  }
  return undefined;
}

export class FrameworkAgentRun implements AgentRunHandle {
  private readonly delivery?: StructuredDeliveryController;
  readonly id: string;
  readonly inputId: string;
  readonly sessionId: string;
  readonly traceId: string;
  readonly started: Promise<AgentInputReceipt>;
  readonly result: Promise<AgentRunResult>;
  readonly settled: Promise<AgentRunSettlement>;
  cleanupUnconfirmed?: { readonly message: string };
  active = true;

  private readonly controller = new AbortController();
  private readonly steered: PendingSteer[] = [];
  private readonly pendingSteers = new Set<PendingSteer>();
  private readonly toolActivity: FrameworkAgentRunToolActivity = {
    toolUses: [],
    toolResults: [],
  };
  private readonly start = deferred<AgentInputReceipt>();
  private readonly settlement = deferred<AgentRunSettlement>();
  private readonly invocations = new Set<Promise<void>>();
  private acceptingInput = true;
  private readonly acceptedInputIds = new Set<string>();
  private appliedInputState: AppliedInputStateSnapshot = { revision: 0, inputIds: [] };
  private externalAbort?: () => void;
  private cleanupRecovery?: () => Promise<void>;
  private cleanupRetry?: Promise<void>;
  private childResultWait?: AbortController;

  constructor(private readonly options: FrameworkAgentRunOptions) {
    this.delivery = options.outputContract ? createStructuredDelivery(options.outputContract) : undefined;
    this.id = options.ids.runId;
    this.inputId = options.ids.inputId;
    this.sessionId = options.sessionId;
    this.traceId = options.ids.traceId;
    this.started = this.start.promise;
    this.settled = this.settlement.promise;
    if (options.externalSignal) {
      this.externalAbort = () =>
        this.controller.abort(
          options.externalSignal!.reason ?? "Run interrupted",
        );
      if (options.externalSignal.aborted) this.externalAbort();
      else
        options.externalSignal.addEventListener("abort", this.externalAbort, {
          once: true,
        });
    }
    this.result = Promise.resolve()
      .then(() => this.execute());
    void this.started.catch(() => {});
    void this.result.catch(() => {});
  }

  async steer(input: AgentSteerInput): Promise<AgentInputReceipt> {
    if (!this.active || !this.acceptingInput)
      throw new AgentRunNotAcceptingInputError(this.id);
    const accepted = {
      ...input,
      id: input.id ?? `input_${randomUUID()}`,
      traceId: input.traceId ?? randomUUID(),
      delivery: "steer" as const,
    };
    const receipt = deferred<AgentInputReceipt>();
    void receipt.promise.catch(() => {});
    const pending = { input: accepted, receipt };
    this.steered.push(pending);
    this.pendingSteers.add(pending);
    this.childResultWait?.abort("New parent input");
    return await receipt.promise;
  }

  async interrupt(reason?: string): Promise<void> {
    if (!this.controller.signal.aborted)
      this.controller.abort(reason ?? "Run interrupted");
    if (this.cleanupRecovery) {
      const retry = this.cleanupRetry ?? this.cleanupRecovery();
      this.cleanupRetry = retry;
      try { await retry; }
      finally { if (this.cleanupRetry === retry) this.cleanupRetry = undefined; }
    }
    await this.settled;
  }

  private async execute(): Promise<AgentRunResult> {
    let releaseCapabilities: (() => void | Promise<void>) | undefined;
    let output = "";
    // Only text that survived a successful `complete` may be reported as an
    // unfinished result; retries and in-flight fragments never reach it.
    let committedOutput = "";
    let stopReason: string | undefined;
    let currentGenerationId: string | undefined;
    let generationOutputStart = 0;
    let outcome!: AgentRunSettlement["result"];
    let failure: { error: unknown } | undefined;
    let terminal: AgentEventInput | undefined;
    const scope: AgentRunScope = {
      agentId: this.options.agentId,
      sessionId: this.sessionId,
      inputId: this.inputId,
      runId: this.id,
      cwd: this.options.children.cwd,
      traceId: this.traceId,
      signal: this.controller.signal,
    };
    const childResults = this.options.children.createResultCollector?.(scope);

    try {
      await this.emit({
        type: "input.accepted",
        data: {
          content: this.options.content,
          ...(this.options.inputItems
            ? { inputItems: this.options.inputItems }
            : {}),
          delivery: this.options.delivery,
          ...(this.options.metadata ? { metadata: this.options.metadata } : {}),
        },
      });
      this.acceptedInputIds.add(this.inputId);
      await this.options.limits?.check("run");
      const prepared = await this.options.preparation.prepare(scope);
      releaseCapabilities = prepared.release;
      this.controller.signal.throwIfAborted();
      const preparedExecution = this.createExecutionContext(scope, prepared.run, childResults);
      const finalTools = preparedExecution.tools;
      const afterStart = prepared.afterStart?.bind(prepared);
      await this.emit(
        { type: "run.started", data: { tracksAppliedInputs: true } },
        {},
        afterStart && (() => afterStart(finalTools)),
      );
      this.controller.signal.throwIfAborted();
      // Reliable Run projection must create the durable record before archive authorization.
      const execution: AgentExecutionContext = {
        ...preparedExecution,
        checkToolDispatch: preparedExecution.bindToolDispatch?.(scope, finalTools),
        toolResults: await bindPreparedToolResults(prepared.run, finalTools),
      };
      this.controller.signal.throwIfAborted();
      this.start.resolve({
        sessionId: this.sessionId,
        inputId: this.inputId,
        runId: this.id,
      });
      for await (const event of this.options.engine.submitMessage(
        this.options.content,
        {
          signal: this.controller.signal,
          execution,
        },
      )) {
        // Cancellation still owes full results for calls committed before the abort.
        const committedSettlement =
          event.type === "tool_use_end" &&
          this.toolActivity.toolUses.some(
            (call) => call.id === event.toolUseId,
          ) &&
          !this.toolActivity.toolResults.some(
            (result) => result.toolUseId === event.toolUseId,
          );
        if (
          this.controller.signal.aborted &&
          event.type !== "model_attempt_finished" &&
          !committedSettlement
        ) {
          throw abortError(this.controller.signal);
        }
        if (event.type === "generation_started") {
          if (event.generationId !== currentGenerationId) {
            currentGenerationId = event.generationId;
            generationOutputStart = output.length;
          } else {
            // 同一生成的新尝试：丢弃上一次尝试已追加的残缺文字。
            output = output.slice(0, generationOutputStart);
          }
        } else if (event.type === "text_delta") {
          output += event.delta;
        } else if (event.type === "complete") {
          stopReason = event.stopReason;
          committedOutput = output;
        }
        await this.projectStreamEvent(event);
      }
      if (this.controller.signal.aborted)
        throw abortError(this.controller.signal);
      this.acceptingInput = false;
      this.rejectPendingSteers();
      const delivery = this.delivery?.requireReceipt();
      if (delivery && !output) output = delivery.summary;
      terminal = {
        type: "run.completed",
        data: { output, ...(stopReason ? { stopReason } : {}), ...(delivery ? { delivery: structuredClone(delivery) } : {}) },
      };
      outcome = {
        status: "completed",
        output,
        history: this.options.getHistory(),
        usage: this.options.engine.getTotalUsage(),
        ...(delivery ? { delivery } : {}),
      };
    } catch (error) {
      this.acceptingInput = false;
      this.rejectPendingSteers();
      this.start.reject(error);
      failure = { error };
      const interrupted = this.controller.signal.aborted;
      const detail = childFailureData(this.options.identity, this.options.externalSignal, error, this.sessionId, this.id, committedOutput);
      outcome = {
        status: interrupted && detail.failureKind !== "timeout" ? "interrupted" : "failed",
        output: (detail.partialResult?.text ?? committedOutput) || (interrupted && detail.failureKind !== "timeout" ? "" : serializeError(error).message),
        error: serializeError(error).message,
        ...detail,
      };
      terminal = {
        type: outcome.status === "interrupted" ? "run.interrupted" : "run.failed",
        data: { error: serializeError(error), output: outcome.output, ...detail },
      };
    } finally {
      // The query's abort/timeout race can finish before the invocation does.
      // Cleanup is part of the same barrier; a rejected cleanup never confirms stop.
      while (this.invocations.size) await Promise.allSettled([...this.invocations]);
      childResults?.release();
    }
    const finish = async (): Promise<AgentRunResult> => {
      // A prior execution failure remains primary. A provisional success can
      // still be cancelled while invocation/cleanup drains. Settled is immutable.
      if (outcome.status === "completed" && this.controller.signal.aborted) {
        const error = abortError(this.controller.signal);
        const detail = childFailureData(this.options.identity, this.options.externalSignal, error, this.sessionId, this.id, committedOutput);
        outcome = { status: detail.failureKind === "timeout" ? "failed" : "interrupted", output: detail.partialResult?.text ?? (detail.failureKind === "timeout" ? serializeError(error).message : ""), error: serializeError(error).message, ...detail };
        failure = { error };
        terminal = { type: outcome.status === "failed" ? "run.failed" : "run.interrupted", data: { error: serializeError(error), output: outcome.output, ...detail } };
      }
      this.active = false;
      this.acceptingInput = false;
      if (this.externalAbort && this.options.externalSignal) this.options.externalSignal.removeEventListener("abort", this.externalAbort);
      this.settlement.resolve(Object.freeze({ result: Object.freeze(outcome), stoppedAt: Date.now() }));
      let observerError: unknown;
      try { this.options.onSettled(outcome.status === "completed" ? outcome as AgentRunResult : undefined, outcome.status === "completed" ? this.snapshotToolActivity() : undefined); }
      catch (error) { observerError = error; }
      if (terminal) await this.emit(terminal);
      if (failure) throw failure.error;
      if (observerError) process.emitWarning(`Run settled observer failed: ${String(observerError)}`);
      return outcome as AgentRunResult;
    };
    try { await releaseCapabilities?.(); }
    catch (error) {
      const cleaned = deferred<void>();
      this.cleanupUnconfirmed = { message: serializeError(error).message };
      // An explicit later stop/close can confirm the original cleanup. This
      // resumes only cleanup and terminal saving, never the model or tools.
      this.cleanupRecovery = async () => {
        await releaseCapabilities?.();
        this.cleanupRecovery = undefined;
        this.cleanupUnconfirmed = undefined;
        cleaned.resolve();
      };
      await cleaned.promise;
    }
    return await finish();
  }

  private createExecutionContext(
    scope: AgentRunScope,
    run: PreparedAgentRun,
    childResults: ReturnType<AgentChildManager["createResultCollector"]> | undefined,
  ): AgentExecutionContext & { tools: ReadonlyMap<string, RunToolBinding> } {
    const selectedTools = this.options.tools;
    const baseTools = selectedTools
      ? readonlyMap(
          [...run.tools].filter(
            ([name, binding]) =>
              selectedTools.get(name)?.definitionIdentity ===
                binding.definitionIdentity &&
              selectedTools.get(name)?.definition.execute ===
                binding.definition.execute,
          ),
        )
      : readonlyMap(run.tools);
    if (this.delivery && (baseTools.has("SubmitResult") || [run.contribution, this.options.contribution].some(item => item?.tools?.some(tool => tool.definition.name === "SubmitResult"))))
      throw new Error("SubmitResult is reserved for this Run's structured delivery contract");
    const contribution = mergeContribution(mergeContribution(run.contribution, this.options.contribution), this.delivery?.contribution);
    const contributedNames = new Set<string>();
    for (const item of contribution?.tools ?? []) {
      if (baseTools.has(item.definition.name) || contributedNames.has(item.definition.name)) throw new Error(`Run tool conflicts with an existing tool: ${item.definition.name}`);
      contributedNames.add(item.definition.name);
    }
    const tools = readonlyMap([...baseTools, ...(contribution?.tools ?? []).map(item => [item.definition.name, { definition: item.definition, invoke: item.definition.execute, source: { kind: "agent" as const } }] as const)]);
    // The factory is host authority to bind a scope; tools receive only the bound store.
    const { bindToolResults: _provider, toolResults: _prebound, bindToolDispatch: _dispatch, ...capabilities } = run;
    const bindToolDispatch = this.options.bindToolDispatch ?? run.bindToolDispatch;
    const limits = this.options.limits ?? run.limits;
    return {
      scope,
      ...capabilities,
      allowsNativeImageGeneration: this.options.identity?.childId || this.options.identity?.parentRunId || this.delivery
        ? undefined
        : this.options.allowsNativeImageGeneration,
      bindToolDispatch,
      limits,
      profile:
        this.options.profile || run.profile
          ? {
              ...run.profile,
              ...this.options.profile,
              toolResultReferences:
                run.profile?.toolResultReferences ??
                this.options.profile?.toolResultReferences,
            }
          : undefined,
      contribution,
      tools,
      ...(this.options.hardMaxTurns !== undefined
        ? { hardMaxTurns: this.options.hardMaxTurns }
        : {}),
      effects: {
        ...this.options.effects,
        requestPermission: (request, context) => this.options.effects.requestPermission(request, {
          ...context,
          appliedInputState: context.appliedInputState ?? this.getAppliedInputState(),
        }),
      },
      children: this.options.children.createController(
        { ...scope, limits, bindToolDispatch },
        tools,
      ),
      ...(childResults ? { childResults: {
        hasPending: () => childResults.hasPending() || this.invocations.size > 0,
        collect: async ({ wait }: { wait: boolean }) => {
          if (wait && this.steered.length) return [];
          if (!wait && this.invocations.size) return [];
          const controller = new AbortController();
          this.childResultWait = controller;
          const signal = AbortSignal.any([scope.signal, controller.signal]);
          let abort!: () => void;
          try {
            signal.throwIfAborted();
            if (this.invocations.size) await Promise.race([
              // A timed-out invocation can still be admitting a child.
              (async () => { while (this.invocations.size) await Promise.allSettled([...this.invocations]); })(),
              new Promise<never>((_, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
              }),
            ]);
            return await childResults.collect({ wait, signal });
          } catch (error) {
            if (scope.signal.aborted) throw abortError(scope.signal);
            if (controller.signal.aborted) return [];
            throw error;
          } finally {
            signal.removeEventListener("abort", abort);
            if (this.childResultWait === controller) this.childResultWait = undefined;
          }
        },
      } } : {}),
      emit: (event) => this.emit(event),
      observe: (event) => this.options.eventBus.observe(event, {
        agentId: this.options.agentId, sessionId: this.sessionId, inputId: this.inputId,
        runId: this.id, traceId: this.traceId, ...this.options.identity,
      }),
      getAppliedInputState: () => this.getAppliedInputState(),
      markInputsApplied: ids => this.markInputsApplied(ids),
      takeSteeredInputs: (options) => this.takeSteeredInputs(options),
      closeSteering: () => {
        this.acceptingInput = false;
      },
      observeInvocation: settled => {
        this.invocations.add(settled);
        void settled.finally(() => this.invocations.delete(settled)).catch(() => {});
      },
    };
  }

  private async takeSteeredInputs(
    options: { closeIfEmpty?: boolean } = {},
  ): Promise<AgentSteerInput[]> {
    while (this.steered[0]?.input.signal?.aborted) {
      const cancelled = this.steered.shift()!;
      this.pendingSteers.delete(cancelled);
      cancelled.receipt.reject(new AgentRunNotAcceptingInputError(this.id));
    }
    const pending = this.steered.splice(0, 1);
    if (pending.length === 0 && options.closeIfEmpty)
      this.acceptingInput = false;
    const inputs: AgentSteerInput[] = [];
    try {
      for (const { input } of pending) {
        await this.emit(
          {
            type: "input.accepted",
            data: {
              content: input.content,
              ...(input.inputItems ? { inputItems: input.inputItems } : {}),
              delivery: "steer",
              ...(input.metadata ? { metadata: input.metadata } : {}),
            },
          },
          { inputId: input.id, traceId: input.traceId },
        );
        this.acceptedInputIds.add(input.id!);
        inputs.push(input);
      }
    } catch (error) {
      const rejected = new AgentRunNotAcceptingInputError(this.id);
      for (const item of pending) item.receipt.reject(rejected);
      throw error;
    } finally {
      for (const item of pending) this.pendingSteers.delete(item);
    }
    for (const { input, receipt } of pending) {
      receipt.resolve({
        sessionId: this.sessionId,
        inputId: input.id!,
        runId: this.id,
      });
    }
    return inputs;
  }

  private getAppliedInputState(): AppliedInputStateSnapshot {
    return { revision: this.appliedInputState.revision, inputIds: [...this.appliedInputState.inputIds] };
  }

  private async markInputsApplied(ids: readonly string[]): Promise<void> {
    this.controller.signal.throwIfAborted();
    const previous = this.appliedInputState;
    const newIds = [...new Set(ids)].filter(id => !previous.inputIds.includes(id));
    if (newIds.length === 0) return;
    if (newIds.some(id => !this.acceptedInputIds.has(id))) {
      throw new Error("Applied input does not belong to this run");
    }
    const next = { revision: previous.revision + 1, inputIds: [...previous.inputIds, ...newIds] };
    await this.emit({ type: "input.applied", data: next });
    this.appliedInputState = next;
    for (const id of newIds) this.acceptedInputIds.delete(id);
  }

  private rejectPendingSteers(): void {
    const error = new AgentRunNotAcceptingInputError(this.id);
    for (const pending of this.pendingSteers) pending.receipt.reject(error);
    this.pendingSteers.clear();
    this.steered.splice(0);
  }

  private async projectStreamEvent(event: StreamEvent): Promise<void> {
    const mapped = streamEventToAgentEvent(event);
    if (mapped) {
      await this.emit(mapped);
      // Runtime derives a single usage.updated from the settlement event so the
      // server never double-counts the same attempt's cost.
      if (event.type === "model_attempt_finished" && event.usage) {
        await this.emit({
          type: "usage.updated",
          data: { usage: event.usage },
        });
      }
      return;
    }
    if (event.type === "complete") {
      await this.emit({
        type: "output.turn.completed",
        data: { stopReason: event.stopReason },
      });
    } else if (event.type === "tool_use_start") {
      this.toolActivity.toolUses.push({
        id: event.toolUse.id,
        name: event.toolUse.name,
        input: event.toolUse.input,
      });
      await this.emit({
        type: "tool.started",
        data: { toolUse: event.toolUse },
      });
    } else if (event.type === "tool_use_end") {
      this.toolActivity.toolResults.push({
        toolUseId: event.toolUseId,
        isError: event.result.isError,
      });
      await this.emit({
        type: "tool.completed",
        data: {
          toolUseId: event.toolUseId,
          ...(event.mcpProxyTarget ? { mcpProxyTarget: event.mcpProxyTarget } : {}),
          result: event.result,
        },
      });
    } else if (event.type === "error") {
      throw event.error;
    }
  }

  private snapshotToolActivity(): FrameworkAgentRunToolActivity {
    return {
      toolUses: this.toolActivity.toolUses.map((toolUse) => ({ ...toolUse })),
      toolResults: this.toolActivity.toolResults.map((toolResult) => ({
        ...toolResult,
      })),
    };
  }

  private async emit(
    event: AgentEventInput,
    override: Partial<AgentEventContext> = {},
    afterSinks?: () => void | Promise<void>,
  ): Promise<void> {
    await this.options.eventBus.emit(event, {
      agentId: this.options.agentId,
      sessionId: this.sessionId,
      inputId: this.inputId,
      runId: this.id,
      traceId: this.traceId,
      ...this.options.identity,
      ...override,
    }, afterSinks);
  }
}

const MAX_CHILD_PARTIAL_TEXT = 12_000;

/**
 * Terminal detail for a child Run only. Root runs never carry it, and the
 * source is always a trusted error type or a typed abort marker.
 */
function childFailureData(
  identity: FrameworkAgentRunOptions["identity"],
  externalSignal: AbortSignal | undefined,
  error: unknown,
  sessionId: string,
  runId: string,
  committedOutput: string,
): { failureKind?: ChildFailureKind; partialResult?: ChildPartialResult } {
  if (!identity?.childId) return {};
  const termination = externalSignal?.reason;
  const failureKind: ChildFailureKind =
    error instanceof MaxTurnsExceeded
      ? "max_turns"
      : termination instanceof ChildRunTerminationError
        ? termination.failureKind
        : error instanceof ModelRequestFailure
          ? "model_error"
          : "unknown";
  const finalizationText =
    error instanceof MaxTurnsExceeded ? error.finalizationText : undefined;
  const text =
    finalizationText && finalizationText.length > 0
      ? finalizationText
      : committedOutput;
  if (!text) return { failureKind };
  const truncated = text.length > MAX_CHILD_PARTIAL_TEXT;
  return {
    failureKind,
    partialResult: {
      version: 1,
      childSessionId: sessionId,
      runId,
      source:
        finalizationText && finalizationText.length > 0
          ? "limit_finalization"
          : "committed_assistant_text",
      text: truncated ? text.slice(0, MAX_CHILD_PARTIAL_TEXT) : text,
      truncated,
    },
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mergeContribution(
  a?: import("@vykor/agent-contracts").AgentRunContribution,
  b?: import("@vykor/agent-contracts").AgentRunContribution,
): import("@vykor/agent-contracts").AgentRunContribution | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    ...a,
    ...b,
    systemGuidance: [a.systemGuidance, b.systemGuidance]
      .filter(Boolean)
      .join("\n\n"),
    tools: [...(a.tools ?? []), ...(b.tools ?? [])],
  };
}
