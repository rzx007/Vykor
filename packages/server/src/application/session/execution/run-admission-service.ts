import { randomUUID } from "node:crypto";
import { assertPromptMetadataAllowed } from "@vykor/domain-contracts/inputs";
import type { PromptAttachment as AdmitPromptAttachmentInput, SessionUserInputItem } from "@vykor/domain-contracts/inputs";
import type { AttachmentLimits } from "@vykor/domain-contracts/attachments";
import type { ScheduledRunRecord } from "@vykor/domain-contracts/schedules";
import type { ReplaceTranscriptMessageInput } from "@vykor/services";
import type { SessionInputRecord, SessionRunRecord } from "@vykor/domain-contracts/sessions";
import {
  AttachmentError,
  normalizePromptAttachments,
  promptAttachmentFingerprint,
} from "@vykor/services";
import { jsonEqual, normalizeTraceId, withoutTraceId } from "../../support.js";
import { admitPromptWork, inputItems, personalMemorySourceForPrompt, validateOutputSchemaRequest, outputSchemaMetadata, readStoredOutputSchema } from "./run-admission-work.js";
import { readCompletionCheckCommand } from "./completion-check-command.js";
import { readSkillInstallRequest } from "@vykor/domain-contracts/inputs";
import { SessionApplicationError } from "../session-application-error.js";

import type { SessionObservationGrant } from "./session-observation-grant.js";
import type { ComputerPromptAuthorization } from "../../computer-tools/computer-tool.js";

function hasPluginCapability(items: readonly SessionUserInputItem[]): boolean {
  return items.some(
    (item) =>
      item.type === "capability" || (item.type === "skill" && item.source === "plugin"),
  );
}

export interface AdmitPromptInput {
  /** Supplied by the scheduler, outside the request's metadata. */
  scheduledRun?: Pick<ScheduledRunRecord, "id" | "taskId" | "scheduledFor">;
  /** Trusted route supplies the request fingerprint and rechecks the grant before committing. */
  ordinaryAdmission?: { fingerprint: string; assertCurrent(): void; bindHandoff?(runId: string): void };
  pluginAppContexts?: import("../plugins/plugin-app-inputs.js").PluginAppConversationRequest[];
  id?: string;
  delivery?: "queue" | "steer";
  expectedActiveRunId?: string;
  observationTargetSessionId?: string;
  /** Set only by the ordinary queued HTTP prompt route. */
  allowSessionLookup?: true;
  /** Supplied by the ordinary chat request or edit route after transport parsing. */
  interactiveChat?: true;
  /** Live host authorization, never deserialized or stored with the Run. */
  assertPersonalMemorySource?(): void;
  outputSchema?: Record<string, unknown>;
  items: SessionUserInputItem[];
  content?: string;
  metadata?: Record<string, unknown>;
  runMetadata?: Record<string, unknown>;
  traceId?: string;
  attachments?: AdmitPromptAttachmentInput[];
}

export interface AdmitPromptResult {
  input: SessionInputRecord;
  run?: SessionRunRecord;
  queue_state?: "running" | "queued";
}

export interface RunAdmissionSessionQueries {
  getSession(sessionId: string): { id: string; cwd: string; status: string } | null | undefined;
}

export interface RunAdmissionConversationTransactions {
  admitPrompt(
    input: {
      id?: string;
      sessionId: string;
      delivery?: "queue" | "steer";
      items: SessionUserInputItem[];
      content?: string;
      attachments?: AdmitPromptAttachmentInput[];
      metadata?: Record<string, unknown>;
    },
    options?: { attachmentLimits?: AttachmentLimits; ordinaryAdmission?: { fingerprint: string; runId?: string } },
  ): SessionInputRecord;
  admitPromptWithRun(
    input: {
      prompt: {
        id?: string;
        sessionId: string;
        delivery?: "queue" | "steer";
        items: SessionUserInputItem[];
        content?: string;
        attachments?: AdmitPromptAttachmentInput[];
        metadata?: Record<string, unknown>;
      };
      run?: { id?: string; metadata?: Record<string, unknown> };
    },
    options?: { attachmentLimits?: AttachmentLimits; ordinaryAdmission?: { fingerprint: string; runId?: string } },
  ): { input: SessionInputRecord; run: SessionRunRecord };
  replaceTranscriptAndAdmitPrompt(input: {
    transcript: { sessionId: string; messages: ReplaceTranscriptMessageInput[] };
    admission: {
      prompt: {
        id?: string;
        sessionId: string;
        delivery?: "queue" | "steer";
        items: SessionUserInputItem[];
        attachments?: AdmitPromptAttachmentInput[];
        metadata?: Record<string, unknown>;
      };
      run?: { id?: string; metadata?: Record<string, unknown> };
    };
    createRun?: boolean;
  }): { input: SessionInputRecord; run?: SessionRunRecord; transcript: unknown };
  replaceLatestPromptWithAdmission(input: {
    sessionId: string;
    sourceMessageId: string;
    admission: {
      prompt: {
        id?: string;
        sessionId: string;
        delivery?: "queue" | "steer";
        items: SessionUserInputItem[];
        attachments?: AdmitPromptAttachmentInput[];
        metadata?: Record<string, unknown>;
      };
      run?: { id?: string; metadata?: Record<string, unknown> };
    };
    createRun?: boolean;
  }): { input: SessionInputRecord; run?: SessionRunRecord; transcript: unknown };
  getInput(inputId: string): SessionInputRecord | null | undefined;
}

export interface RunAdmissionRunOperations {
  createRun(input: {
    id?: string;
    sessionId: string;
    inputId?: string;
    metadata?: Record<string, unknown>;
  }): SessionRunRecord;
  getRun(runId: string): SessionRunRecord | null | undefined;
  findRunByInput(inputId: string): SessionRunRecord | null | undefined;
  createReplayRun(
    inputId: string,
    input: { id?: string; metadata?: Record<string, unknown> },
  ): SessionRunRecord;
  updateRun(runId: string, patch: Partial<SessionRunRecord>): SessionRunRecord;
  appendEvent?(event: {
    type: string;
    sessionId: string;
    payload?: Record<string, unknown>;
  }): void;
  transaction?<T>(work: () => T): T;
}

export interface RunAdmissionRuntimeQueue {
  enqueueRun(run: SessionRunRecord, inputId: string): "running" | "queued";
  activeRunId?(sessionId: string): string | undefined;
  runState?(sessionId: string, runId: string): "running" | "queued" | undefined;
  steer(
    sessionId: string,
    input: {
      id: string;
      content: string;
      inputItems: readonly SessionUserInputItem[];
      delivery: "steer";
      traceId?: string;
      metadata?: Record<string, unknown>;
      allowsNativeImageGeneration?: true;
    },
    options?: { expectedActiveRunId?: string },
  ):
    | { merged: false }
    | {
        merged: true;
        activeRunId: string;
        delivery: Promise<{ sessionId?: string; inputId?: string; runId: string }>;
      };
  hasRuntime: boolean;
  hasWork?(sessionId: string): boolean;
}

export interface RunAdmissionEvents {
  checkpoint(): number;
  publishSince(checkpoint: number): void;
}

export interface RunAdmissionGoalControl {
  userWorkSettled?(sessionId: string, failed: boolean): Promise<void>;
  checkExecution?(goalId: string, objectiveVersion: number): void;
  getCurrentGoal?(sessionId: string): { id: string; status: string; objectiveVersion: number } | undefined;
  getGoal?(goalId: string): { id: string; status: string; objectiveVersion: number } | undefined;
  startGoalRun?(goalId: string, objectiveVersion: number, runId: string, continuation: boolean): boolean;
  pendingPermissionId?(sessionId: string): string | undefined;
  waitForApproval?(goalId: string, objectiveVersion: number, permissionRequestId: string): void;
  markGoalContinuation?(runId: string, status: "cancelled"): void;
  hasUserWork?(sessionId: string): boolean;
  cancelGoalRuns?(sessionId: string, goalId: string, reason: string, queuedOnly?: boolean): string[];
}

export interface RunAdmissionMaterializer {
  materializeSteerInput?(
    sessionId: string,
    items: readonly SessionUserInputItem[],
    runId: string,
  ): Promise<string | undefined>;
}

export interface RunAdmissionServiceOptions {
  createObservationGrant?(sourceSessionId: string, targetSessionId: string, afterSeq: number): SessionObservationGrant;
  materializePluginAppContexts?(sessionId: string, value: unknown): Promise<{ items: SessionUserInputItem[]; assertCurrent(): void }>;
  sessionQueries?: RunAdmissionSessionQueries;
  conversationTransactions: RunAdmissionConversationTransactions;
  runOperations: RunAdmissionRunOperations;
  runtimeQueue: RunAdmissionRuntimeQueue;
  events: RunAdmissionEvents;
  attachmentLimits?: AttachmentLimits;
  goals?: RunAdmissionGoalControl;
  materializer?: RunAdmissionMaterializer;
  assertReady?: () => void;
}

/**
 * 负责 Prompt 准入、生命周期编排与派发：
 * 将用户输入转化为持久化的 Input / Run 实体，并提交给运行车道队列排队或合并。
 */
export class RunAdmissionService {
  private accepting = true;
  private readonly pendingAdmissions = new Map<
    string,
    {
      sessionId: string;
      delivery: "queue" | "steer";
      items: SessionUserInputItem[];
      attachmentFingerprint: string;
      expectedActiveRunId?: string;
      observationTargetSessionId?: string;
      pluginAppContexts?: import("../plugins/plugin-app-inputs.js").PluginAppConversationRequest[];
      metadata: Record<string, unknown>;
      promise: Promise<AdmitPromptResult>;
    }
  >();

  constructor(private readonly options: RunAdmissionServiceOptions) {}

  private readonly preparingUserInputs = new Map<string, Set<Promise<boolean>>>();
  private readonly personalMemorySources = new Map<string, { assertCurrent(): void; claimed?: true }>();

  takePersonalMemorySource(runId: string): (() => void) | undefined {
    const source = this.personalMemorySources.get(runId);
    if (!source || source.claimed) return;
    source.claimed = true;
    return () => {
      if (this.personalMemorySources.get(runId) !== source) throw new Error("This Run can no longer edit personal memory. Submit a new message.");
      source.assertCurrent();
    };
  }

  private bindPersonalMemorySource(runId: string, source: () => void): void {
    for (const id of this.personalMemorySources.keys()) {
      const status = this.options.runOperations.getRun(id)?.status;
      if (status !== "pending" && status !== "running") this.personalMemorySources.delete(id);
    }
    this.personalMemorySources.set(runId, { assertCurrent: source });
  }

  releasePersonalMemorySource(runId: string): void {
    this.personalMemorySources.delete(runId);
  }

  /** Snapshot only submissions that preceded this resume, not later user input. */
  captureUserInputPreparation(sessionId: string): Promise<boolean> | undefined {
    const pending = this.preparingUserInputs.get(sessionId);
    return pending && Promise.all([...pending]).then(results => results.every(Boolean));
  }

  /** Cover the outer plugin/context preparation as well as the final admission. */
  async withUserInputPreparation<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const pending = this.preparingUserInputs.get(sessionId) ?? new Set<Promise<boolean>>();
    const result = work();
    const preparation = result.then(() => true, () => false);
    pending.add(preparation);
    this.preparingUserInputs.set(sessionId, pending);
    let failed = false;
    try { return await result; }
    catch (error) { failed = true; throw error; }
    finally {
      pending.delete(preparation);
      if (!pending.size) this.preparingUserInputs.delete(sessionId);
      void this.options.goals?.userWorkSettled?.(sessionId, failed).catch(() => {});
    }
  }

  private assertReady(): void {
    this.options.assertReady?.();
  }

  stop(): void {
    this.accepting = false;
    this.personalMemorySources.clear();
  }

  isAccepting(): boolean {
    return this.accepting;
  }

  hasPendingAdmission(sessionId: string): boolean {
    return this.preparingUserInputs.has(sessionId) || [...this.pendingAdmissions.values()].some(
      (entry) => entry.sessionId === sessionId,
    );
  }

  dispatchPersistedRun(runId: string): "running" | "queued" | undefined {
    if (!this.accepting) throw new Error("Session run engine is stopping");
    const run = this.options.runOperations.getRun(runId);
    if (!run?.inputId) throw new Error(`Session run not found: ${runId}`);
    const existingState = this.options.runtimeQueue.runState?.(run.sessionId, runId);
    if (existingState) return existingState;
    if (run.status !== "pending") return undefined;
    if (typeof run.metadata.goalId === "string" && typeof run.metadata.goalObjectiveVersion === "number")
      this.options.goals?.checkExecution?.(run.metadata.goalId, run.metadata.goalObjectiveVersion);
    return this.options.runtimeQueue.enqueueRun(run, run.inputId);
  }

  isRunQueuedOrRunning(runId: string): boolean {
    const run = this.options.runOperations.getRun(runId);
    return Boolean(run && this.options.runtimeQueue.runState?.(run.sessionId, runId));
  }

  recoverRejectedSteer(
    sessionId: string,
    input: { id?: string; traceId?: string },
  ): string {
    if (!input.id) throw new Error("Rejected steer is missing its durable input id");
    const admitted = this.options.conversationTransactions.getInput(input.id);
    if (!admitted || admitted.sessionId !== sessionId) {
      throw new Error(`Rejected steer input was not found: ${input.id}`);
    }
    const existing = this.options.runOperations.findRunByInput(admitted.id);
    if (existing?.inputId === admitted.id) return existing.id;
    const before = this.options.events.checkpoint();
    const traceId =
      normalizeTraceId(input.traceId) ??
      normalizeTraceId(admitted.metadata.traceId) ??
      randomUUID();
    const run = this.options.runOperations.createRun({
      sessionId,
      inputId: admitted.id,
      metadata: {
        traceId, recoveredFromSteer: true,
        ...(typeof admitted.metadata.pluginId === "string" ? { pluginId: admitted.metadata.pluginId } : {}),
      },
    });
    this.options.events.publishSince(before);
    this.options.runtimeQueue.enqueueRun(run, admitted.id);
    return run.id;
  }

  prepareRunExecution(runId: string): boolean {
    const run = this.options.runOperations.getRun(runId);
    if (!run) throw new Error(`Session run not found: ${runId}`);
    const isUserRun = !run.metadata.goalRunKind || run.metadata.goalRunKind === "user";
    const permissionId = !isUserRun ? this.options.goals?.pendingPermissionId?.(run.sessionId) : undefined;
    if (!isUserRun && (this.options.goals?.hasUserWork?.(run.sessionId) || permissionId)) {
      this.options.runOperations.updateRun(run.id, { status: "interrupted", error: "用户消息优先" });
      this.options.goals?.markGoalContinuation?.(run.id, "cancelled");
      if (permissionId && typeof run.metadata.goalId === "string" && typeof run.metadata.goalObjectiveVersion === "number")
        this.options.goals?.waitForApproval?.(run.metadata.goalId, run.metadata.goalObjectiveVersion, permissionId);
      return false;
    }
    const goal = isUserRun
      ? this.options.goals?.getCurrentGoal?.(run.sessionId)
      : typeof run.metadata.goalId === "string"
        ? this.options.goals?.getGoal?.(run.metadata.goalId)
        : undefined;
    if (!isUserRun && !goal) {
      this.options.runOperations.updateRun(run.id, { status: "interrupted", error: "目标已不存在" });
      return false;
    }
    if (!goal || (goal.status !== "active" && isUserRun)) return true;
    const objectiveVersion = isUserRun ? goal.objectiveVersion : run.metadata.goalObjectiveVersion;
    if (typeof objectiveVersion === "number") this.options.goals?.checkExecution?.(goal.id, objectiveVersion);
    if (
      typeof objectiveVersion !== "number" ||
      !this.options.goals?.startGoalRun?.(
        goal.id,
        objectiveVersion,
        run.id,
        run.metadata.goalRunKind === "continuation",
      )
    ) {
      this.options.runOperations.updateRun(run.id, { status: "interrupted", error: "目标已暂停或版本已变化" });
      return false;
    }
    if (isUserRun) {
      this.options.runOperations.updateRun(run.id, {
        metadata: { goalId: goal.id, goalObjectiveVersion: objectiveVersion, goalRunKind: "user" },
      });
    }
    return true;
  }

  persistGoalRun(
    sessionId: string,
    input: AdmitPromptInput,
  ): { input: SessionInputRecord; run: SessionRunRecord } {
    assertPromptMetadataAllowed(input, { allowGoalMetadata: true });
    if (!this.accepting) throw new Error("Session run engine is stopping");
    if (!this.options.runtimeQueue.hasRuntime) throw new Error("请先配置模型，再启动目标");
    if (typeof input.runMetadata?.goalId === "string" && typeof input.runMetadata.goalObjectiveVersion === "number")
      this.options.goals?.checkExecution?.(input.runMetadata.goalId, input.runMetadata.goalObjectiveVersion);
    return this.persistPromptWithRun(sessionId, input);
  }

  /** Save an accepted Goal answer/change while a budget prevents any Run. */
  persistGoalInput(sessionId: string, input: AdmitPromptInput): SessionInputRecord {
    assertPromptMetadataAllowed(input, { allowGoalMetadata: true });
    input = validateOutputSchemaRequest(input);
    return this.options.conversationTransactions.admitPrompt({
      id: input.id, sessionId, delivery: "queue", items: input.items, content: input.content,
      attachments: normalizePromptAttachments(input.attachments), metadata: outputSchemaMetadata(input.metadata, input.outputSchema),
    }, this.options.attachmentLimits ? { attachmentLimits: this.options.attachmentLimits } : undefined);
  }

  /** 同步保存普通排队输入；调用方提交事务后再处理优先级与派发。 */
  persistQueuedPrompt(
    sessionId: string,
    input: AdmitPromptInput,
  ): { input: SessionInputRecord; run: SessionRunRecord } {
    assertPromptMetadataAllowed(input);
    this.assertReady();
    if (!this.accepting) throw new Error("Session run engine is stopping");
    if (input.delivery === "steer") {
      throw new Error("Steered prompts cannot create their owning run during admission");
    }
    if (!this.options.runtimeQueue.hasRuntime) throw new Error("请先配置模型，再发送消息");
    const traceId =
      normalizeTraceId(input.traceId) ??
      normalizeTraceId(input.metadata?.traceId) ??
      randomUUID();
    return this.persistPromptWithRun(sessionId, {
      ...input,
      items: inputItems(input),
      metadata: { ...(input.metadata ?? {}), traceId },
      runMetadata: { ...(input.runMetadata ?? {}), traceId },
    });
  }

  prioritizeUserInput(sessionId: string): void {
    const goal = this.options.goals?.getCurrentGoal?.(sessionId);
    if (goal?.status === "active") {
      this.options.goals?.cancelGoalRuns?.(sessionId, goal.id, "用户消息优先", true);
    }
  }

  private persistPromptWithRun(
    sessionId: string,
    input: AdmitPromptInput,
  ): { input: SessionInputRecord; run: SessionRunRecord } {
    input = validateOutputSchemaRequest(input);
    return this.options.conversationTransactions.admitPromptWithRun(
      {
        prompt: {
          id: input.id,
          sessionId,
          delivery: "queue",
          items: input.items,
          content: input.content,
          attachments: normalizePromptAttachments(input.attachments),
          metadata: outputSchemaMetadata(input.metadata, input.outputSchema),
        },
        run: { id: undefined, metadata: outputSchemaMetadata(input.runMetadata, input.outputSchema) },
      },
      this.options.attachmentLimits ? { attachmentLimits: this.options.attachmentLimits } : undefined,
    );
  }

  replaceTranscriptAndAdmitPrompt(
    sessionId: string,
    messages: ReplaceTranscriptMessageInput[],
    input: Omit<AdmitPromptInput, "delivery">,
  ): AdmitPromptResult {
    assertPromptMetadataAllowed(input);
    input = validateOutputSchemaRequest(input);
    if (!this.accepting) throw new Error("Session run engine is stopping");
    const traceId =
      normalizeTraceId(input.traceId) ??
      normalizeTraceId(input.metadata?.traceId) ??
      randomUUID();
    const metadata = { ...outputSchemaMetadata(input.metadata, input.outputSchema), traceId };
    const runMetadata = { ...outputSchemaMetadata(input.runMetadata, input.outputSchema), traceId };
    const before = this.options.events.checkpoint();
    const admitted = this.options.conversationTransactions.replaceTranscriptAndAdmitPrompt({
      transcript: { sessionId, messages },
      admission: {
        prompt: {
          id: input.id,
          sessionId,
          delivery: "queue",
          items: inputItems(input),
          attachments: input.attachments,
          metadata,
        },
        run: { metadata: runMetadata },
      },
      createRun: this.options.runtimeQueue.hasRuntime,
    });
    this.options.events.publishSince(before);
    if (!admitted.run) return { input: admitted.input };
    return {
      input: admitted.input,
      run: admitted.run,
      queue_state: this.options.runtimeQueue.enqueueRun(admitted.run, admitted.input.id),
    };
  }

  replaceLatestPrompt(
    sessionId: string,
    sourceMessageId: string,
    input: Omit<AdmitPromptInput, "delivery">,
  ): AdmitPromptResult {
    assertPromptMetadataAllowed(input);
    input = validateOutputSchemaRequest(input);
    if (!this.accepting) throw new Error("Session run engine is stopping");
    const traceId =
      normalizeTraceId(input.traceId) ??
      normalizeTraceId(input.metadata?.traceId) ??
      randomUUID();
    const metadata = { ...outputSchemaMetadata(input.metadata, input.outputSchema), traceId };
    const before = this.options.events.checkpoint();
    const admitted = this.options.conversationTransactions.replaceLatestPromptWithAdmission({
      sessionId,
      sourceMessageId,
      admission: {
        prompt: {
          id: input.id,
          sessionId,
          delivery: "queue",
          items: inputItems(input),
          attachments: input.attachments,
          metadata,
        },
        run: { metadata: { ...outputSchemaMetadata(input.runMetadata, input.outputSchema), traceId,
          ...(input.interactiveChat ? { nativeImageChat: true } : {}),
        } },
      },
      createRun: this.options.runtimeQueue.hasRuntime,
    });
    const personalMemorySource = personalMemorySourceForPrompt(input);
    if (admitted.run && personalMemorySource) this.bindPersonalMemorySource(admitted.run.id, personalMemorySource);
    this.options.events.publishSince(before);
    if (!admitted.run) return { input: admitted.input };
    return {
      input: admitted.input,
      run: admitted.run,
      queue_state: this.options.runtimeQueue.enqueueRun(admitted.run, admitted.input.id),
    };
  }

  replayInput(
    inputId: string,
    input: { id?: string; outputSchema?: Record<string, unknown>; metadata?: Record<string, unknown>; traceId?: string },
  ): AdmitPromptResult {
    assertPromptMetadataAllowed(input);
    input = validateOutputSchemaRequest(input);
    if (!this.accepting) throw new Error("Session run engine is stopping");
    const sourceInput = this.options.conversationTransactions.getInput(inputId);
    if (!sourceInput) throw new Error(`Session input not found: ${inputId}`);
    if (typeof sourceInput.metadata.steerTargetRunId === "string") {
      throw new SessionApplicationError(409, "Restore the follow-up as a draft to send it to a new Run");
    }
    const outputSchema = readStoredOutputSchema(sourceInput.metadata, this.options.runOperations.findRunByInput(sourceInput.id)?.metadata);
    if (input.outputSchema !== undefined && !jsonEqual(input.outputSchema, outputSchema)) {
      throw new SessionApplicationError(400, "Replay must preserve the original output schema contract");
    }
    const existing = input.id ? this.options.runOperations.getRun(input.id) : undefined;
    const traceId =
      normalizeTraceId(input.traceId) ??
      normalizeTraceId(input.metadata?.traceId) ??
      randomUUID();
    const before = this.options.events.checkpoint();
    const run = this.options.runOperations.createReplayRun(inputId, {
      id: input.id,
      metadata: { ...outputSchemaMetadata(input.metadata, outputSchema), traceId },
    });
    this.options.events.publishSince(before);
    if (existing || run.status !== "pending") {
      return {
        input: sourceInput,
        run,
        ...(run.status === "running" ? { queue_state: "running" as const } : {}),
        ...(run.status === "pending" ? { queue_state: "queued" as const } : {}),
      };
    }
    return {
      input: sourceInput,
      run,
      queue_state: this.options.runtimeQueue.enqueueRun(run, sourceInput.id),
    };
  }

  preparePrompt(sessionId: string, input: AdmitPromptInput, computer?: ComputerPromptAuthorization): Promise<AdmitPromptResult | { completion: Promise<AdmitPromptResult> }> {
    assertPromptMetadataAllowed(input);
    input = validateOutputSchemaRequest(input);
    const scheduledRun = input.scheduledRun;
    if (scheduledRun) {
      const origin = { source: "scheduled_task", scheduledTaskId: scheduledRun.taskId, scheduledRunId: scheduledRun.id };
      input = {
        ...input,
        metadata: { ...input.metadata, ...origin, scheduledFor: scheduledRun.scheduledFor },
        runMetadata: { ...input.runMetadata, ...origin },
      };
    }
    computer?.assertCurrent();
    readCompletionCheckCommand(inputItems(input), input.delivery === "steer" ? "steer" : undefined);
    if (input.delivery === "steer" && readSkillInstallRequest(inputItems(input))) {
      throw new SessionApplicationError(409, "安装技能需要单独运行，请选择排队。");
    }
    if (input.expectedActiveRunId !== undefined && (!input.expectedActiveRunId.trim() || input.delivery !== "steer")) {
      throw new SessionApplicationError(400, "expectedActiveRunId requires steer delivery");
    }
    this.assertReady();
    if (!this.accepting) {
      return Promise.reject(new Error("Session run engine is stopping"));
    }
    if (input.delivery === "steer" && input.observationTargetSessionId !== undefined) {
      throw new SessionApplicationError(409, "observe-session requires a queued Run");
    }
    if (input.delivery === "steer" && hasPluginCapability(inputItems(input))) {
      return Promise.reject(new Error("session_capability_requires_queued_run"));
    }
    const prioritize = () => {
      if (!input.runMetadata?.goalId) this.prioritizeUserInput(sessionId);
    };
    if (input.observationTargetSessionId === undefined && input.expectedActiveRunId === undefined) prioritize();
    const admit = () => admitPromptWork(
      this.options, sessionId, input, prioritize, computer, {
        bind: (runId, source) => this.bindPersonalMemorySource(runId, source),
        revoke: runId => this.releasePersonalMemorySource(runId),
      },
    );
    if (!input.id) return admit();

    const attachments = normalizePromptAttachments(input.attachments);
    const delivery =
      attachments.length > 0 && input.delivery === "steer"
        ? "queue"
        : (input.delivery ?? "queue");
    const attachmentFingerprint = promptAttachmentFingerprint(attachments);
    const metadata = withoutTraceId(outputSchemaMetadata(input.metadata, input.outputSchema));
    const pending = this.pendingAdmissions.get(input.id);
    if (pending) {
      if (
        pending.sessionId !== sessionId ||
        pending.delivery !== delivery ||
        pending.expectedActiveRunId !== input.expectedActiveRunId ||
        pending.observationTargetSessionId !== input.observationTargetSessionId ||
        !jsonEqual(pending.items, inputItems(input)) ||
        pending.attachmentFingerprint !== attachmentFingerprint ||
        !jsonEqual(pending.pluginAppContexts, input.pluginAppContexts) ||
        !jsonEqual(pending.metadata, metadata)
      ) {
        throw new AttachmentError(
          "prompt_id_conflict",
          `Prompt id is already used: ${input.id}`,
        );
      }
      return Promise.resolve({ completion: pending.promise });
    }
    const prepared = admit();
    let failed = false;
    const promise = prepared.then(result => "completion" in result ? result.completion : result).catch(error => {
      failed = true;
      throw error;
    }).finally(() => {
      if (this.pendingAdmissions.get(input.id!)?.promise === promise) {
        this.pendingAdmissions.delete(input.id!);
        if (!input.runMetadata?.goalId)
          void this.options.goals?.userWorkSettled?.(sessionId, failed).catch(() => {});
      }
    });
    this.pendingAdmissions.set(input.id, {
      sessionId,
      delivery,
      items: inputItems(input),
      attachmentFingerprint,
      expectedActiveRunId: input.expectedActiveRunId,
      observationTargetSessionId: input.observationTargetSessionId,
      pluginAppContexts: input.pluginAppContexts,
      metadata,
      promise,
    });
    void promise.catch(() => {});
    return prepared.then(result => "completion" in result ? { completion: promise } : result);
  }
}
