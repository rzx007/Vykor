import type { ToolAppOriginProjector } from "./tool-app-origin-projector.js";
import type { VykorAgent } from "@vykor/agent-runtime";
import { isAgentExecutionLimitError } from "@vykor/agent-contracts";
import type { AgentChildResult, AgentChildSpawnInput, AgentEvent, StreamEvent } from "@vykor/agent-contracts";
import type {
  ChildFailureKind,
  ChildPartialResult,
} from "@vykor/agent-contracts";
import type { ContentBlock } from "@vykor/agent-contracts";
import {
  type SessionStore,
} from "@vykor/services";
import { patchSessionRuntimeMetadata, readSessionRuntimeConfig } from "../session/configuration/runtime-configuration.js";
import { readSessionModelUsage } from "@vykor/domain-contracts/sessions";
import { parseSessionInputItems } from "@vykor/domain-contracts/inputs";
import type { SessionInputRecord } from "@vykor/domain-contracts/sessions";

import type { ObservabilityEvent } from "../../shared/observability.js";
import type { LiveChildAgentDirectory } from "./live-child-agent-directory.js";
import type { ComputerRunAccess } from "../computer-tools/computer-tool.js";
import type { SessionEventPublisher } from "../session/transcript/session-event-publisher.js";
import type { ActiveTranscriptProjectionState, SessionTranscriptProjection } from "../session/transcript/transcript-projection.js";
import { isRecord, jsonEqual, withoutTraceId } from "../support.js";
import {
  decodeDaemonAgentSettlement,
  projectionSettlementInput,
  recoverProjectionSettlements,
} from "./projection-settlement-recovery.js";

import { childTaskResultPatch } from "./child-task-result.js";

interface ChildProjectionState {
  childId: string;
  sessionId: string;
  parentSessionId: string;
  parentRunId?: string;
  prompt: string;
  runId?: string;
  taskId: string;
}

interface PendingEventSettlement {
  event: AgentEvent;
  action: "retry-projection" | "compensate-child";
  cause: unknown;
}

export interface DaemonAgentEventProjectorContext {
  projectorId: string;
  rootSessionId: string;
  rootAgent: VykorAgent;
  store: Pick<SessionStore,
    "conversations" | "conversationTransactions" | "incrementalOutput" | "runs" | "sessions" | "goals" |
    "createProjectionSettlement" | "failProjectionSettlement" | "getProjectionSettlement" |
    "getSessionTask" | "listProjectionSettlements" | "markProjectionSettlementRetrying" |
    "resolveProjectionSettlement" | "transaction" | "updateSessionTask"
  >;
  transcriptProjection: SessionTranscriptProjection;
  liveChildren: Pick<LiveChildAgentDirectory, "register" | "unregister">;
  events: Pick<SessionEventPublisher, "checkpoint" | "publish" | "publishSince">;
  log(event: ObservabilityEvent): void;
  toolAppOrigins?: ToolAppOriginProjector;
  prepareComputerScreenshot?: ComputerRunAccess["prepareResultScreenshot"];
}

/**
 * 把 Agent 的 onEvent 事件写成会话记录，再推给窗口。
 *
 * 每个会话一条投影，从 daemon 的 AgentPool.onEvent 挂上来。
 * 事件来源：模型吐字、工具调用、子 Agent 活塞、用户消息、会话生命周期。
 * 投影目标：会话记录、会话状态、执行投影、会话日志、观测事件。
 */
export class DaemonAgentEventProjector {
  private readonly transcripts = new Map<string, ActiveTranscriptProjectionState>();
  private readonly children = new Map<string, ChildProjectionState>();
  private lastAppliedSequence = 0;

  constructor(private readonly context: DaemonAgentEventProjectorContext) { }

  async apply(event: AgentEvent): Promise<void> {
    await this.reconcileDurableSettlements(event);
    if (event.sequence <= this.lastAppliedSequence) return;
    try {
      await this.project(event);
      this.lastAppliedSequence = event.sequence;
    } catch (error) {
      if (isAgentExecutionLimitError(error)) throw error;
      let recovered = false;
      if (event.context.childId) {
        const settlement: PendingEventSettlement = {
          event,
          action: isTerminalProjection(event) ? "retry-projection" : "compensate-child",
          cause: error,
        };
        recovered = await this.persistAndSettle(settlement, error);
      }
      if (recovered) return;
      throw error;
    }
  }

  private async project(event: AgentEvent): Promise<void> {
    switch (event.type) {
      case "model.attempt.started":
        if (event.data.purpose === "plugin_selection" && event.context.runId) this.projectAtomicEvent(() => {
          const run = this.context.store.runs.getRun(event.context.runId!);
          if (!run || !["pending", "running"].includes(run.status)) return;
          const duplicate = this.context.store.conversations.listEvents({ sessionId: run.sessionId }).some(item =>
            item.type === "session.model.attempt.started" && item.payload.runId === run.id
            && item.payload.generationId === event.data.generationId && item.payload.attempt === event.data.attempt);
          if (duplicate) return;
          this.context.store.runs.updateRun(run.id, { metadata: { pluginSelection: { status: "selecting", source: "auto" } } });
          this.context.store.conversations.appendEvent({ type: "session.model.attempt.started", sessionId: run.sessionId,
            payload: { runId: run.id, ...event.data } });
        });
        return;
      case "child.created":
        await this.projectChildCreated(event);
        return;
      case "child.closed":
        await this.projectChildClosed(event);
        return;
      case "child.suspended":
      case "child.resumed":
        this.appendRuntimeEvent(event, { childId: event.data.childId, childSessionId: event.data.sessionId });
        return;
      case "input.accepted":
        this.projectInput(event);
        return;
      case "input.applied": {
        const { runId, sessionId, inputId } = event.context;
        const run = runId ? this.context.store.runs.getRun(runId) : undefined;
        const { inputIds, revision } = event.data;
        const previous = run?.metadata.appliedInputState as { revision: number; inputIds: string[] } | undefined;
        const transcript = this.transcripts.get(runId ?? "");
        const added = inputIds.slice(previous?.inputIds.length ?? 0);
        const projected = new Set(this.context.store.conversations.listMessages(sessionId)
          .filter(message => message.role === "user" && message.runId === runId)
          .map(message => message.inputId));
        if (!run || run.sessionId !== sessionId || run.status !== "running" ||
            !added.length || inputIds[0] !== inputId || run.inputId !== inputId || revision !== (previous?.revision ?? 0) + 1 ||
            previous?.inputIds.some((id, index) => inputIds[index] !== id) ||
            new Set(inputIds).size !== inputIds.length || !transcript) {
          throw new Error("Applied inputs do not match their active run");
        }
        const snapshot = snapshotTranscript(transcript);
        try {
          this.projectAtomicEvent(() => {
            for (const id of added) {
              const input = this.context.store.conversations.getInput(id);
              if (input?.sessionId !== sessionId) throw new Error("Applied input does not belong to its session");
              if (id === inputId || projected.has(id)) continue;
              const queued = this.context.store.runs.findRunByInput(id);
              const promotion = queued?.metadata.promotion;
              if (queued?.sessionId === sessionId && queued.status === "pending" &&
                  isRecord(promotion) && promotion.kind === "steering" && promotion.activeRunId === runId && promotion.accepted === true) {
                this.context.store.runs.updateRun(queued.id, {
                  status: "interrupted",
                  error: "Queued prompt was promoted into the active run",
                  metadata: { promotion: { ...promotion, kind: "steered", promotedAt: Date.now() } },
                });
              } else if (input.metadata.steerTargetRunId !== runId) {
                throw new Error("Applied input does not belong to its active run");
              }
              this.context.transcriptProjection.projectSteeredInputs(transcript, [input]);
            }
            this.context.store.runs.updateRun(run.id, { metadata: { appliedInputState: { revision, inputIds } } });
          });
        } catch (error) {
          restoreTranscript(transcript, snapshot);
          throw error;
        }
        return;
      }
      case "run.started":
        await this.startRun(event);
        return;
      case "output.text.delta":
        this.projectStream(event, {
          type: "text_delta",
          delta: event.data.delta,
          ...(event.data.phase ? { phase: event.data.phase } : {}),
        });
        return;
      case "output.reasoning.delta":
        this.projectStream(event, {
          type: "reasoning_delta",
          delta: event.data.delta,
          source: event.data.source,
        });
        return;
      case "output.turn.completed":
        this.projectStream(event, { type: "complete", stopReason: event.data.stopReason });
        this.noteChildTurnActivity(event);
        return;
      case "output.generation.started":
        this.projectGenerationStarted(event);
        return;
      case "output.image.started":
      case "output.image.completed": {
        const { sessionId, runId, inputId, childId } = event.context;
        const state = runId ? this.transcripts.get(runId) : undefined;
        const run = runId ? this.context.store.runs.getRun(runId) : undefined;
        if (childId || !state || !run || state.sessionId !== sessionId || state.inputId !== inputId ||
            run.sessionId !== sessionId || run.inputId !== inputId || run.status !== "running" ||
            run.metadata.interruption !== undefined) return;
        this.projectStream(event, event.type === "output.image.started"
          ? { type: "image_generation_started", ...event.data }
          : { type: "image_generation_completed", ...event.data });
        return;
      }
      case "model.retry.scheduled":
        this.projectModelRetry(event);
        return;
      case "model.attempt.finished":
        this.projectModelAttemptFinished(event);
        return;
      case "tool.started":
        this.context.toolAppOrigins?.started(event);
        this.projectStream(event, { type: "tool_use_start", toolUse: event.data.toolUse }, {
          hostImageGeneration: this.context.toolAppOrigins?.isHostImageGeneration(event) === true,
        });
        return;
      case "tool.completed":
        this.projectStream(event, {
          type: "tool_use_end",
          toolUseId: event.data.toolUseId,
          result: event.data.result,
        }, {
          toolAppOrigin: await this.context.toolAppOrigins?.completed(event),
          hostImageGeneration: this.context.toolAppOrigins?.isHostImageGeneration(event) === true,
        });
        return;
      case "usage.updated":
        this.projectUsage(event);
        return;
      case "domain.event": {
        if (event.data.name === "tool.generation.progress") {
          this.projectToolGeneration(event);
          return;
        }
        if (event.data.name === "tool.lifecycle") {
          this.projectToolLifecycle(event);
          return;
        }
        if (event.data.name === "request.configuration") {
          this.projectRequestConfiguration(event);
        }
        let beforeAppend: (() => void) | undefined;
        if (event.data.name === "context_compaction") {
          const phase = event.data.payload?.phase;
          if (phase === "compact_start" || phase === "compact_end" || phase === "compact_failed") {
            const presentationPhase = phase === "compact_start" ? "started" : phase === "compact_end" ? "completed" : "failed";
            beforeAppend = () => {
              const message = this.context.store.conversations.createMessage({
                sessionId: event.context.sessionId,
                role: "system",
                metadata: { presentation: { kind: "context_compaction", phase: presentationPhase } },
              });
              this.context.store.conversations.upsertMessagePart({
                sessionId: event.context.sessionId,
                messageId: message.id,
                type: "text",
                status: "completed",
                text: presentationPhase === "started" ? "正在压缩上下文" : presentationPhase === "completed" ? "已压缩上下文" : "上下文压缩失败",
              });
            };
          }
        }
        this.appendRuntimeEvent(event, {
          name: event.data.name,
          payload: event.data.payload ?? {},
        }, "agent.domain.event", beforeAppend);
        return;
      }
      case "permission.requested":
      case "permission.resolved":
        this.appendRuntimeEvent(event, { ...event.data });
        return;
      case "run.completed":
      case "run.failed":
      case "run.interrupted":
        await this.finishRun(event);
        return;
    }
  }

  private async projectChildCreated(event: Extract<AgentEvent, { type: "child.created" }>): Promise<void> {
    const { childId, sessionId, spawn, cwd, worktree, parentRequestConfiguration } = event.data;
    const parent = this.context.store.sessions.get(event.context.sessionId);
    if (!parent) throw new Error(`Parent session not found for child ${childId}: ${event.context.sessionId}`);
    if (parent.status === "closing" || parent.status === "archived") {
      throw new Error(`Parent session is not accepting child agents: ${parent.id}`);
    }
    const existing = this.context.store.sessions.get(sessionId);
    if (
      existing &&
      (existing.parentId !== parent.id || existing.cwd !== cwd || existing.metadata.childId !== childId)
    ) {
      throw new Error(`Child session identity conflict: ${sessionId}`);
    }

    if (!existing) {
      const before = this.context.events.checkpoint();
      const parentRuntime = readSessionRuntimeConfig(parent);
      const model = spawn.model ?? parentRequestConfiguration?.model ?? parentRuntime.model;
      const runtimePatch = {
        ...parentRuntime,
        ...parentRequestConfiguration,
        sessionMode: "direct" as const,
        model,
        ...(spawn.systemPrompt !== undefined ? { systemPrompt: spawn.systemPrompt } : {}),
        approvalMode: spawn.approvalMode ?? (spawn.permissionMode === "default" && parentRuntime.approvalMode === "full_access"
          ? "ask" as const : parentRuntime.approvalMode),
        workMode: parentRuntime.workMode === "plan" || spawn.workMode === "plan" || spawn.permissionMode === "plan" ? "plan" as const : "execute" as const,
        ...(spawn.allowedTools !== undefined ? { allowedTools: spawn.allowedTools } : {}),
        ...(spawn.disallowedTools !== undefined ? { disallowedTools: spawn.disallowedTools } : {}),
        ...(spawn.maxTurns !== undefined ? { maxTurns: spawn.maxTurns } : {}),
        ...(isRuntimeEffort(spawn.effort) ? { effort: spawn.effort } : {}),
      };
      this.context.store.sessions.create({
        id: sessionId,
        parentId: parent.id,
        cwd,
        model,
        title: `${spawn.agent}@${spawn.team ?? "default"}`,
        agent: spawn.agent,
        metadata: patchSessionRuntimeMetadata({
          ...spawn.metadata,
          ...(parent.metadata.desktop ? { desktop: parent.metadata.desktop } : {}),
          team: spawn.team ?? "default",
          isolate: spawn.isolate,
          childId,
          ...(worktree ? { worktree } : {}),
        }, runtimePatch),
      });
      this.context.events.publishSince(before);
    }

    let taskId = this.context.store.runs.getSessionTask(childId)?.id;
    if (!taskId) {
      taskId = childId;
      const before = this.context.events.checkpoint();
      this.context.store.runs.createSessionTask({ id: childId, sessionId: parent.id, childSessionId: sessionId, type: "agent", description: spawn.description, cwd,
        metadata: { origin: "child_session", agent: spawn.agent, executionBackend: "child_agent", runtimeExecutionId: childId } });
      this.context.events.publishSince(before);
    }
    const delegationMetadata = childDelegationMetadata(spawn);
    if (delegationMetadata) {
      const before = this.context.events.checkpoint();
      this.context.store.runs.updateSessionTask(taskId, { metadata: delegationMetadata });
      this.context.events.publishSince(before);
    }
    this.context.liveChildren.register(sessionId, childId, this.context.rootAgent);
    this.children.set(childId, { childId, sessionId, parentSessionId: parent.id, parentRunId: event.context.runId, prompt: spawn.prompt, taskId });
  }

  private async projectChildClosed(event: Extract<AgentEvent, { type: "child.closed" }>): Promise<void> {
    const state = this.children.get(event.data.childId);
    await this.completeChildCloseProjection(event, state);
  }

  /**
   * After a child model turn is projected, advance a small counter on the parent
   * Task so an existing JobWait wakes while the child is still running. Only the
   * cursor is copied: no model text, tool input or tool output reaches the parent.
   */
  private noteChildTurnActivity(event: Extract<AgentEvent, { type: "output.turn.completed" }>): void {
    const childId = event.context.childId;
    if (!childId) return;
    const child = this.children.get(childId);
    if (!child) return;
    // Only the child's current Run may move its parent-task cursor; a late
    // event from a superseded Run must not overwrite newer progress.
    const runId = event.context.runId;
    if (!runId || child.runId !== runId) return;
    const task = this.context.store.runs.getSessionTask(child.taskId);
    if (!task) return;
    const previous = isRecord(task.metadata.childActivity) ? task.metadata.childActivity : undefined;
    if (previous?.lastEventId === event.id) return;
    const turns = typeof previous?.turns === "number" && Number.isSafeInteger(previous.turns)
      ? previous.turns
      : 0;
    const before = this.context.events.checkpoint();
    this.context.store.runs.updateSessionTask(child.taskId, {
      metadata: {
        childActivity: {
          runId,
          turns: turns + 1,
          lastEventId: event.id,
        },
      },
    });
    this.context.events.publishSince(before);
  }

  private projectInput(event: Extract<AgentEvent, { type: "input.accepted" }>): void {
    const sessionId = event.context.sessionId;
    const inputId = required(event.context.inputId, "inputId", event.type);
    const content = contentToText(event.data.content);
    const originalItems = event.data.inputItems === undefined
      ? undefined : parseSessionInputItems(event.data.inputItems);
    const metadata: Record<string, unknown> = {
      ...event.data.metadata,
      ...(event.context.traceId ? { traceId: event.context.traceId } : {}),
    };
    const runId = event.context.runId;
    const transcript = runId ? this.transcripts.get(runId) : undefined;
    const transcriptSnapshot = transcript ? snapshotTranscript(transcript) : undefined;
    try {
      this.projectAtomicEvent(() => {
        let input = this.context.store.conversations.getInput(inputId);
        if (!input) {
          input = this.context.store.conversationTransactions.admitPrompt({
            id: inputId,
            sessionId,
            delivery: event.data.delivery,
            items: originalItems ?? [{ type: "text", text: content }],
            metadata,
          });
        } else {
          const sameInput = originalItems
            ? jsonEqual(input.items, originalItems)
            : input.content === content;
          const promotion = isRecord(metadata.promotion) ? metadata.promotion : undefined;
          const queuedRun = typeof promotion?.queuedRunId === "string"
            ? this.context.store.runs.getRun(promotion.queuedRunId)
            : undefined;
          const executingRun =
            input.attachments?.length && runId
              ? this.context.store.runs.getRun(runId)
              : undefined;
          const attachmentRouting = isRecord(executingRun?.metadata.attachmentRouting)
            ? executingRun.metadata.attachmentRouting
            : undefined;
          const routedAttachmentExecution =
            executingRun?.sessionId === sessionId &&
            executingRun.inputId === inputId &&
            attachmentRouting?.status === "completed";
          // The executor turns selected structured skills into one model-facing
          // instruction immediately before submit.  The durable input retains
          // its readable $name markers, so the projector must not mistake that
          // intentional adapter text for an input-id collision.
          const structuredSkillExecution = originalItems !== undefined && sameInput;
          const baseMetadata = { ...metadata };
          delete baseMetadata.promotion;
          const queuedPromptPromotion =
            input.sessionId === sessionId &&
            sameInput &&
            input.delivery === "queue" &&
            event.data.delivery === "steer" &&
            promotion?.kind === "queued_prompt" &&
            promotion.expectedActiveRunId === runId &&
            queuedRun?.sessionId === sessionId &&
            queuedRun.inputId === inputId &&
            queuedRun.status === "pending" &&
            jsonEqual(withoutTraceId(input.metadata), withoutTraceId(baseMetadata));
          if (queuedPromptPromotion && isRecord(queuedRun.metadata?.promotion) &&
              queuedRun.metadata.promotion.kind === "steering" &&
              queuedRun.metadata.promotion.activeRunId === runId) {
            this.context.store.runs.updateRun(queuedRun.id, {
              metadata: { promotion: { ...queuedRun.metadata.promotion, accepted: true } },
            });
          }
          if (typeof input.metadata.steerTargetRunId === "string" && input.metadata.steerTargetRunId !== runId) {
            throw new Error(`Agent input target mismatch: ${inputId}`);
          }
          if (
            !queuedPromptPromotion &&
            (
              input.sessionId !== sessionId ||
              (originalItems !== undefined && !sameInput) ||
              (!routedAttachmentExecution && !structuredSkillExecution && input.content !== content) ||
              input.delivery !== event.data.delivery ||
              !jsonEqual(withoutTraceId(input.metadata), withoutTraceId(metadata))
            )
          ) {
            throw new Error(`Agent input identity conflict: ${inputId}`);
          }
        }

        // Bound inputs become transcript messages when they enter model history.
        // Until then the admitted Input and the promotion reservation drive feedback.
        if (transcript && event.data.delivery === "steer" && input.metadata.steerTargetRunId === undefined &&
            !(isRecord(metadata.promotion) && metadata.promotion.kind === "queued_prompt")) {
          this.context.transcriptProjection.projectSteeredInputs(transcript, [input]);
        }
      });
    } catch (error) {
      if (transcript && transcriptSnapshot) restoreTranscript(transcript, transcriptSnapshot);
      throw error;
    }
  }

  private async startRun(event: Extract<AgentEvent, { type: "run.started" }>): Promise<void> {
    const sessionId = event.context.sessionId;
    const runId = required(event.context.runId, "runId", event.type);
    const inputId = required(event.context.inputId, "inputId", event.type);
    const input = this.context.store.conversations.getInput(inputId);
    if (!input) throw new Error(`Agent run input not found: ${inputId}`);
    const childBinding = this.childRunBinding(event);
    const assertBinding = (existing: ReturnType<SessionStore["runs"]["getRun"]>) => {
      if (!existing || !event.context.childId) return;
      if ((existing.metadata.parentRunId !== undefined || existing.status !== "pending") && existing.metadata.parentRunId !== childBinding.parentRunId)
        throw new Error(`Agent parent run identity conflict: ${runId}`);
      if ((existing.metadata.goalId !== undefined || existing.metadata.goalObjectiveVersion !== undefined)
        && (existing.metadata.goalId !== childBinding.goalId || existing.metadata.goalObjectiveVersion !== childBinding.goalObjectiveVersion))
        throw new Error(`Agent goal identity conflict: ${runId}`);
    };
    assertBinding(this.context.store.runs.getRun(runId));
    if (this.transcripts.has(runId)) {
      await this.bindChildTaskRun(event, runId);
      return;
    }

    const before = this.context.events.checkpoint();
    const transcript = this.context.store.transaction(() => {
      const existing = this.context.store.runs.getRun(runId);
      if (!existing) {
        this.context.store.runs.createRun({
          id: runId,
          sessionId,
          inputId,
          metadata: {
            ...(event.context.traceId ? { traceId: event.context.traceId } : {}),
            ...childBinding,
          },
        });
      } else if (existing.sessionId !== sessionId || existing.inputId !== inputId) {
        throw new Error(`Agent run identity conflict: ${runId}`);
      } else if (existing.status === "completed" || existing.status === "failed" || existing.status === "interrupted") {
        throw new Error(`Agent run is already terminal: ${runId}`);
      }
      this.context.store.runs.updateRun(runId, { status: "running", metadata: {
        ...childBinding,
        ...(event.type === "run.started" && event.data.tracksAppliedInputs ? { appliedInputState: { revision: 0, inputIds: [] } } : {}),
      } });
      const existingAttempts = this.context.store.runs.listRunAttempts(runId);
      if (existingAttempts.length === 0) {
        const session = this.context.store.sessions.get(sessionId);
        if (!session) throw new Error(`Agent run session not found: ${sessionId}`);
        const runtime = readSessionRuntimeConfig(session);
        const attempt = this.context.store.runs.createRunAttempt({
          id: `attempt_${runId}_1`,
          runId,
          sequence: 1,
          provider: runtime.provider,
          model: runtime.model,
        });
        this.context.store.runs.updateRunAttempt(attempt.id, { status: "running" });
      }
      return this.context.transcriptProjection.beginRun(sessionId, inputId, runId, input);
    });
    this.transcripts.set(runId, transcript);
    this.context.log({
      level: "info",
      event: "session.run.started",
      traceId: event.context.traceId,
      sessionId,
      runId,
    });
    this.context.events.publishSince(before);

    await this.bindChildTaskRun(event, runId);
  }

  private childRunBinding(event: AgentEvent): Record<string, unknown> {
    if (!event.context.childId || !event.context.parentRunId) return {};
    const parent = this.context.store.runs.getRun(event.context.parentRunId);
    if (!parent || parent.sessionId !== event.context.parentSessionId) throw new Error("Child parent Run not found or mismatched");
    const metadata: Record<string, unknown> = { parentRunId: parent.id };
    if (parent.metadata.ordinarySessionPrompt === true) metadata.ordinarySessionPrompt = true;
    if (parent.metadata.goalId !== undefined) {
      const goal = typeof parent.metadata.goalId === "string" ? this.context.store.goals.getGoal(parent.metadata.goalId) : undefined;
      if (!goal || goal.status !== "active" || parent.metadata.goalObjectiveVersion !== goal.objectiveVersion)
        throw new Error("Child Goal is stopped or objective version changed");
      metadata.goalId = goal.id;
      metadata.goalObjectiveVersion = goal.objectiveVersion;
    }
    return metadata;
  }

  private async bindChildTaskRun(event: AgentEvent, runId: string): Promise<void> {
    if (!event.context.childId) return;
    const child = this.children.get(event.context.childId);
    if (child) {
      child.runId = runId;
      this.bindChildTask(child.taskId, runId);
    }
  }

  private projectStream(event: AgentEvent, stream: StreamEvent, trusted?: Parameters<SessionTranscriptProjection["projectStreamEvent"]>[2]): void {
    const runId = required(event.context.runId, "runId", event.type);
    const state = this.transcripts.get(runId);
    if (!state) throw new Error(`Transcript projection not started for run: ${runId}`);
    const stateSnapshot = snapshotTranscript(state);
    const direct =
      (stream.type === "text_delta" &&
        this.context.transcriptProjection.hasOpenTextPart(state) &&
        state.activeReasoningPartId === undefined) ||
      (stream.type === "reasoning_delta" &&
        state.activeReasoningPartId !== undefined &&
        state.activeReasoningSource === stream.source);
    const before = direct ? undefined : this.context.events.checkpoint();
    let applied: ReturnType<SessionTranscriptProjection["projectStreamEvent"]>;
    const project = () => {
      const result = trusted
        ? this.context.transcriptProjection.projectStreamEvent(state, stream, trusted)
        : this.context.transcriptProjection.projectStreamEvent(state, stream);
      if (stream.type === "tool_use_start") {
        this.clearToolGeneration(runId, (entry) => entry.toolUseId !== stream.toolUse.id);
      }
      return result;
    };
    try {
      applied = direct
        ? project()
        : this.context.store.transaction(project);
    } catch (error) {
      restoreTranscript(state, stateSnapshot);
      throw error;
    }
    if (stream.type === "tool_use_start") {
      this.context.log({
        level: "info",
        event: "session.tool.started",
        traceId: event.context.traceId,
        sessionId: event.context.sessionId,
        runId,
        toolName: stream.toolUse.name,
      });
    } else if (stream.type === "tool_use_end") {
      this.context.log({
        level: stream.result.isError ? "warn" : "info",
        event: "session.tool.completed",
        traceId: event.context.traceId,
        sessionId: event.context.sessionId,
        runId,
        toolName: applied.completedToolName,
        ...(stream.result.isError ? { error: "tool returned an error" } : {}),
      });
    }
    if (before !== undefined) this.context.events.publishSince(before);
    if (applied.liveEvent) this.context.events.publish(applied.liveEvent);
  }

  private projectGenerationStarted(event: Extract<AgentEvent, { type: "output.generation.started" }>): void {
    const runId = required(event.context.runId, "runId", event.type);
    const state = this.transcripts.get(runId);
    const activeRun = this.context.store.runs.getRun(runId);
    if (!state || !activeRun || activeRun.status !== "running" || activeRun.sessionId !== event.context.sessionId) return;
    const stateSnapshot = state ? snapshotTranscript(state) : undefined;
    try {
      this.projectAtomicEvent(() => {
        if (state) {
          const run = this.context.store.runs.getRun(runId);
          if (!run || run.status !== "running" || run.sessionId !== event.context.sessionId) return;
          if (state.generationId === event.data.generationId &&
            (state.generationAttempt ?? 0) >= event.data.attempt) return;
          this.context.transcriptProjection.beginGeneration(
            state,
            event.data.generationId,
            event.data.attempt,
          );
          const started = this.context.store.conversations.listEvents({ sessionId: run.sessionId }).some(candidate =>
            candidate.type === "session.model.attempt.started" && candidate.payload.runId === runId && candidate.payload.generationId === event.data.generationId && candidate.payload.attempt === event.data.attempt);
          if (!started) {
            const attempt = this.context.store.runs.listRunAttempts(runId).filter(candidate => candidate.status === "pending" || candidate.status === "running").at(-1);
            this.context.store.conversations.appendEvent({ type: "session.model.attempt.started", sessionId: run.sessionId, payload: {
              runId, generationId: event.data.generationId, attempt: event.data.attempt,
              ...(attempt?.provider ? { provider: attempt.provider } : {}), ...(attempt?.model ? { model: attempt.model } : {}),
            } });
          }
        }
        this.clearToolGeneration(runId);
        const run = this.context.store.runs.getRun(runId);
        if (run && run.metadata.modelRetry !== undefined) {
          this.context.store.runs.updateRun(runId, { metadata: { modelRetry: null } });
        }
      });
    } catch (error) {
      if (state && stateSnapshot) restoreTranscript(state, stateSnapshot);
      throw error;
    }
  }

  private projectAtomicEvent(work: () => void): void {
    const before = this.context.events.checkpoint();
    this.context.store.transaction(work);
    this.context.events.publishSince(before);
  }

  private clearToolGeneration(runId: string, keep?: (entry: Record<string, unknown>) => boolean): void {
    const run = this.context.store.runs.getRun(runId);
    if (!run) return;
    const entries = Array.isArray(run.metadata.toolGeneration) ? run.metadata.toolGeneration.filter(isRecord) : [];
    const next = keep ? entries.filter(keep) : [];
    if (run.metadata.toolGeneration === undefined && keep) return;
    if (jsonEqual(entries, next) && run.metadata.toolGeneration !== undefined) return;
    this.context.store.runs.updateRun(runId, { metadata: { toolGeneration: next } });
  }

  private projectToolGeneration(event: Extract<AgentEvent, { type: "domain.event" }>): void {
    const runId = event.context.runId;
    const state = runId ? this.transcripts.get(runId) : undefined;
    const run = runId ? this.context.store.runs.getRun(runId) : undefined;
    const payload = event.data.payload;
    if (!runId || !state || !run || run.status !== "running" || run.sessionId !== event.context.sessionId ||
      state.sessionId !== event.context.sessionId || state.generationSettled || !payload ||
      typeof payload.generationId !== "string" || !payload.generationId || !Number.isSafeInteger(payload.attempt) || Number(payload.attempt) < 1 ||
      payload.generationId !== state.generationId || payload.attempt !== state.generationAttempt ||
      typeof payload.toolKey !== "string" || !payload.toolKey ||
      !Number.isSafeInteger(payload.receivedChars) || Number(payload.receivedChars) < 0) return;
    const entry = {
      generationId: state.generationId, attempt: state.generationAttempt, toolKey: payload.toolKey,
      ...(typeof payload.toolUseId === "string" && payload.toolUseId ? { toolUseId: payload.toolUseId } : {}),
      ...(typeof payload.toolName === "string" && payload.toolName ? { toolName: payload.toolName } : {}),
      receivedChars: payload.receivedChars,
      ...(typeof payload.toolName === "string" && ["Write", "Edit", "Read"].includes(payload.toolName) &&
        typeof payload.filePath === "string" && payload.filePath.length > 0 && payload.filePath.length <= 4096 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(payload.filePath) ? { filePath: payload.filePath } : {}),
    };
    const entries = Array.isArray(run.metadata.toolGeneration) ? run.metadata.toolGeneration.filter(isRecord) : [];
    const index = entries.findIndex(old => old.generationId === entry.generationId && old.attempt === entry.attempt && old.toolKey === entry.toolKey);
    if (payload.discarded === true) {
      if (index >= 0) this.context.events.publish(this.context.store.incrementalOutput.updateRunToolGeneration(runId,
        entries.filter((_, i) => i !== index)));
      return;
    }
    if (index < 0 && entries.length >= 32) return;
    const previous = index < 0 ? undefined : entries[index];
    if (previous && Number(previous.receivedChars) > Number(entry.receivedChars)) return;
    const next = [...entries];
    if (index < 0) next.push(entry);
    else next[index] = { ...previous, ...entry };
    if (payload.filePath === null) delete next[index < 0 ? next.length - 1 : index]!.filePath;
    if (jsonEqual(entries, next)) return;
    this.context.events.publish(this.context.store.incrementalOutput.updateRunToolGeneration(runId, next));
  }

  private projectToolLifecycle(event: Extract<AgentEvent, { type: "domain.event" }>): void {
    const runId = event.context.runId;
    const run = runId ? this.context.store.runs.getRun(runId) : undefined;
    const state = runId ? this.transcripts.get(runId) : undefined;
    const payload = event.data.payload;
    if (!run || !state || run.status !== "running" || run.sessionId !== event.context.sessionId ||
      !payload || typeof payload.toolUseId !== "string" ||
      !["preparing", "waiting_permission", "queued", "running", "completed", "failed", "unknown"].includes(String(payload.phase))) return;
    if (state.generationId !== payload.generationId) return;
    const active = state.toolParts.get(payload.toolUseId);
    if (!active) return;
    const message = this.context.store.conversations.listMessages(run.sessionId).find(row => row.id === active.messageId);
    const part = this.context.store.conversations.listMessageParts(run.sessionId).find(row => row.id === active.partId);
    if (!part || message?.runId !== runId || part.type !== "tool" || part.toolUseId !== payload.toolUseId ||
      (part.status !== "running" && part.status !== "pending")) return;
    const previous = isRecord(part.metadata.toolProgress) ? part.metadata.toolProgress : undefined;
    if (["completed", "failed", "unknown"].includes(String(previous?.phase))) return;
    const identity: Record<string, unknown> = {};
    if (typeof payload.toolAttemptId !== "string" || payload.toolAttemptId !== (part.metadata.toolAttemptId ?? `tool_attempt_${payload.toolUseId}_1`)) return;
    if (payload.phase === "running") identity.toolAttemptId = payload.toolAttemptId;
    const progress = { phase: payload.phase,
      ...(["not_started", "completed", "unknown"].includes(String(payload.executionState)) ? { executionState: payload.executionState } : {}),
    };
    if (jsonEqual(previous, progress) && Object.entries(identity).every(([key, value]) => part.metadata[key] === value)) return;
    this.projectAtomicEvent(() => this.context.store.conversations.upsertMessagePart({
      id: part.id, sessionId: part.sessionId, messageId: part.messageId, type: "tool", metadata: { ...identity, toolProgress: progress },
    }));
  }

  private projectModelRetry(event: Extract<AgentEvent, { type: "model.retry.scheduled" }>): void {
    const runId = required(event.context.runId, "runId", event.type);
    this.projectAtomicEvent(() => {
      const run = this.context.store.runs.getRun(runId);
      if (!run || (run.status !== "pending" && run.status !== "running")) return;
      const state = this.transcripts.get(runId);
      if (state && (state.generationId !== event.data.generationId || state.generationAttempt !== event.data.attempt)) return;
      this.clearToolGeneration(runId);
      if (state) state.generationSettled = true;
      this.context.store.runs.updateRun(runId, {
        metadata: { modelRetry: { ...event.data } },
      });
    });
  }

  private projectModelAttemptFinished(
    event: Extract<AgentEvent, { type: "model.attempt.finished" }>,
  ): void {
    const sessionId = event.context.sessionId;
    const runId = required(event.context.runId, "runId", event.type);
    const state = this.transcripts.get(runId);
    let settledGeneration = false;
    this.projectAtomicEvent(() => {
      const run = this.context.store.runs.getRun(runId);
      if (!run || (run.status !== "pending" && run.status !== "running")) return;
      this.clearToolGeneration(runId, entry => entry.generationId !== event.data.generationId || entry.attempt !== event.data.attempt);
      if (state?.generationId === event.data.generationId && state.generationAttempt === event.data.attempt && !state.generationSettled) {
        this.context.transcriptProjection.settleRunningImages(state, event.data.status === "interrupted" ? "interrupted" : "failed");
        settledGeneration = true;
      }
      const alreadyApplied = this.context.store.conversations
        .listEvents({ sessionId })
        .some((candidate) =>
          candidate.type === "session.model.attempt.finished" &&
          candidate.payload.runId === runId &&
          isRecord(candidate.payload.attemptUsage) &&
          candidate.payload.attemptUsage.generationId === event.data.generationId &&
          candidate.payload.attemptUsage.attempt === event.data.attempt,
        );
      if (alreadyApplied) return;
      this.context.store.conversations.appendEvent({
        type: "session.model.attempt.finished",
        sessionId,
        payload: { runId, attemptUsage: { ...event.data } },
      });
      const previous = readSessionModelUsage(run.metadata) ?? {
        incomplete: false,
        unknownAttempts: 0,
        partialAttempts: 0,
      };
      const known = event.data.usage;
      const previousUsage = run.metadata.usage;
      const tally = isRecord(previousUsage) ? previousUsage : {};
      this.context.store.runs.updateRun(runId, {
        metadata: {
          ...(known || isRecord(previousUsage) ? { usage: {
            inputTokens: (typeof tally.inputTokens === "number" ? tally.inputTokens : 0) + (known?.inputTokens ?? 0),
            outputTokens: (typeof tally.outputTokens === "number" ? tally.outputTokens : 0) + (known?.outputTokens ?? 0),
            cacheCreationTokens: (typeof tally.cacheCreationTokens === "number" ? tally.cacheCreationTokens : 0) + (known?.cacheCreationTokens ?? 0),
            cacheReadTokens: (typeof tally.cacheReadTokens === "number" ? tally.cacheReadTokens : 0) + (known?.cacheReadTokens ?? 0),
            usageIncomplete: previous.incomplete || event.data.usageStatus !== "complete",
          } } : {}),
          modelUsage: {
            incomplete: previous.incomplete || event.data.usageStatus !== "complete",
            unknownAttempts:
              previous.unknownAttempts + (event.data.usageStatus === "unknown" ? 1 : 0),
            partialAttempts:
              previous.partialAttempts + (event.data.usageStatus === "partial" ? 1 : 0),
          },
        },
      });
      if (known) {
        const attempt = this.context.store.runs.listRunAttempts(runId)
          .filter((candidate) => candidate.status === "pending" || candidate.status === "running").at(-1);
        if (attempt) this.context.store.runs.updateRunAttempt(attempt.id, {
          inputTokens: (attempt.inputTokens ?? 0) + known.inputTokens,
          outputTokens: (attempt.outputTokens ?? 0) + known.outputTokens,
        });
      }
    });
    if (state && settledGeneration) state.generationSettled = true;
  }

  private async finishRun(
    event: Extract<AgentEvent, { type: "run.completed" | "run.failed" | "run.interrupted" }>,
  ): Promise<void> {
    const runId = required(event.context.runId, "runId", event.type);
    if (this.context.store.runs.getRun(runId)?.metadata.terminalFrameworkEventId === event.id) return;
    const state = this.transcripts.get(runId);
    const stateSnapshot = state ? snapshotTranscript(state) : undefined;
    const interrupted = event.type === "run.interrupted";
    const failed = event.type === "run.failed";
    const error = event.type === "run.completed" ? undefined : event.data.error.message;
    const screenshot = event.type === "run.completed" && state?.assistantMessageId
      ? await this.context.prepareComputerScreenshot?.(runId) : undefined;
    const before = this.context.events.checkpoint();
    let attachedScreenshot = false;
    try {
      this.context.store.transaction(() => {
        if (state) {
          this.context.transcriptProjection.completeOpenTextPart(
            state,
            interrupted ? "interrupted" : failed ? "failed" : "completed",
          );
          if (state.activeReasoningPartId) {
            this.context.transcriptProjection.completeOpenReasoningPart(
              state,
              interrupted ? "interrupted" : failed ? "failed" : "completed",
            );
          }
          if (screenshot?.isCurrent()) {
            attachedScreenshot = this.context.transcriptProjection.attachComputerScreenshot(state, screenshot.attachment);
          }
        }
        if (error) {
          this.context.store.conversations.appendEvent({
            type: interrupted ? "session.run.interrupted" : "session.run.error",
            sessionId: event.context.sessionId,
            payload: { runId, traceId: event.context.traceId, error },
          });
        }
        this.context.store.conversationTransactions.settleActiveRunAttempts(
          runId,
          interrupted ? "cancelled" : failed ? "failed" : "completed",
          error,
        );
        if (interrupted || failed) {
          this.context.transcriptProjection.finalizeRunParts(
            event.context.sessionId,
            runId,
            interrupted ? "interrupted" : "failed",
          );
        }
        const existingRun = this.context.store.runs.getRun(runId);
        const metadataPatch: Record<string, unknown> = { toolGeneration: [], terminalFrameworkEventId: event.id,
          terminalOutput: event.data.output ?? "", ...((failed || interrupted) ? { childFailure: childFailureFromEvent(event) } : {}) };
        if (event.type === "run.completed" && event.data.delivery) {
          metadataPatch.delivery = structuredClone(event.data.delivery);
        } else if (existingRun?.metadata.delivery !== undefined) {
          // Caller metadata is not a Kernel delivery receipt and must not reach Goal settlement.
          metadataPatch.delivery = null;
        }
        if (event.type === "run.completed" && event.data.stopReason) {
          metadataPatch.stopReason = event.data.stopReason;
        }
        if (existingRun && existingRun.metadata.modelRetry !== undefined) {
          metadataPatch.modelRetry = null;
        }
        this.context.store.runs.updateRun(runId, {
          status: interrupted ? "interrupted" : failed ? "failed" : "completed",
          ...(error ? { error } : {}),
          ...(Object.keys(metadataPatch).length > 0 ? { metadata: metadataPatch } : {}),
        });
        for (const queued of this.context.store.runs.listRuns(event.context.sessionId)) {
          const promotion = queued.metadata.promotion;
          if (queued.status === "pending" && isRecord(promotion) && promotion.kind === "steering" &&
              promotion.activeRunId === runId && promotion.accepted === true) {
            this.context.store.runs.updateRun(queued.id, {
              status: "interrupted",
              error: "Promoted prompt did not enter the active run",
              metadata: { promotion: { ...promotion, kind: "failed" } },
            });
          }
        }
        if (event.context.childId) {
          const child = this.children.get(event.context.childId);
          if (child) this.completeChildTask(child.taskId, event.type === "run.completed"
            ? { status: "completed", output: event.data.output }
            : { status: interrupted ? "interrupted" : "failed", output: event.data.output ?? "", ...(error ? { error } : {}), ...childFailureFromEvent(event) }, runId);
        }
      });
    } catch (projectionError) {
      if (state && stateSnapshot) restoreTranscript(state, stateSnapshot);
      attachedScreenshot = false;
      throw projectionError;
    } finally {
      if (!attachedScreenshot) screenshot?.discard?.();
    }
    this.context.log({
      level: failed ? "error" : interrupted ? "warn" : "info",
      event: failed ? "session.run.failed" : interrupted ? "session.run.interrupted" : "session.run.completed",
      traceId: event.context.traceId,
      sessionId: event.context.sessionId,
      runId,
      ...(error ? { error } : {}),
    });
    this.context.events.publishSince(before);
    this.transcripts.delete(runId);

  }

  private appendRuntimeEvent(
    event: AgentEvent,
    payload?: Record<string, unknown>,
    type = `agent.${event.type}`,
    beforeAppend?: () => void,
  ): void {
    if (
      this.context.store.conversations.listEvents({ sessionId: event.context.sessionId }).some(
        (candidate) => candidate.type === type && candidate.payload.frameworkEventId === event.id,
      )
    ) return;
    const append = () => this.context.store.conversations.appendEvent({
      type,
      sessionId: event.context.sessionId,
      payload: { frameworkEventId: event.id, ...payload },
    });
    if (beforeAppend) {
      this.projectAtomicEvent(() => {
        beforeAppend();
        append();
      });
      return;
    }
    const before = this.context.events.checkpoint();
    append();
    this.context.events.publishSince(before);
  }

  private projectRequestConfiguration(event: Extract<AgentEvent, { type: "domain.event" }>): void {
    const model = event.data.payload?.model;
    if (typeof model !== "string" || !model.trim()) return;
    const transcript = event.context.runId
      ? this.transcripts.get(event.context.runId) : undefined;
    if (transcript) {
      const payload = event.data.payload ?? {};
      transcript.requestConfiguration = {
        revision: typeof payload.revision === "number" ? payload.revision : 0,
        model,
        ...(typeof payload.provider === "string" ? { provider: payload.provider } : {}),
        ...(typeof payload.effort === "string" ? { effort: payload.effort } : {}),
      };
    }
    const before = this.context.events.checkpoint();
    const changed = this.context.store.conversationTransactions
      .recordAppliedRequestConfiguration({
        sessionId: event.context.sessionId,
        model,
      });
    if (changed) this.context.events.publishSince(before);
  }

  private async compensateChildProjectionFailure(event: AgentEvent, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const runId = event.context.runId;
    if (runId) {
      const run = this.context.store.runs.getRun(runId);
      if (run && (run.status === "pending" || run.status === "running")) {
        const before = this.context.events.checkpoint();
        this.context.store.transaction(() => {
          this.context.transcriptProjection.finalizeRunParts(event.context.sessionId, runId, "failed");
          this.context.store.conversations.appendEvent({
            type: "session.run.error",
            sessionId: event.context.sessionId,
            payload: { runId, traceId: event.context.traceId, error: message, projectionFailure: true },
          });
          this.context.store.conversationTransactions.settleActiveRunAttempts(runId, "failed", message);
          this.context.store.runs.updateRun(runId, { status: "failed", error: message });
        });
        this.context.events.publishSince(before);
      }
      this.transcripts.delete(runId);
    }

    const child = this.children.get(event.context.childId!);
    if (!child) return;
    const task = this.context.store.getSessionTask(child.taskId);
    if (task && (task.status === "pending" || task.status === "running")) {
      this.completeChildTask(child.taskId, {
        status: "failed",
        output: message,
        error: message,
        ...childFailureFromEvent(event),
      }, runId);
    }
  }

  private async compensateChildCreationFailure(event: AgentEvent, error: unknown): Promise<void> {
    const childId = event.context.childId!;
    const childSessionId = event.type === "child.created" ? event.data.sessionId : event.context.sessionId;
    const message = error instanceof Error ? error.message : String(error);
    const task = this.context.store.getSessionTask(childId);
    if (task?.runId && task.runId !== event.context.runId) return;
    this.context.liveChildren.unregister(childSessionId, childId);
    this.children.delete(childId);

    const parent = this.context.store.sessions.get(event.context.sessionId);
    if (task && parent) {
      if (task.status === "pending" || task.status === "running") this.completeChildTask(task.id, { status: "failed", output: message, error: message }, task.runId);
    }

    const child = this.context.store.sessions.get(childSessionId);
    if (child && child.status !== "archived") {
      const before = this.context.events.checkpoint();
      this.context.store.sessions.archive(childSessionId);
      this.context.events.publishSince(before);
    }
  }

  private projectUsage(event: Extract<AgentEvent, { type: "usage.updated" }>): void {
    // The matching model.attempt.finished event settles this usage atomically
    // with its durable deduplication marker. Keep this event for live observers.
    void event;
  }

  private async persistAndSettle(pending: PendingEventSettlement, originalError: unknown): Promise<boolean> {
    let record;
    try {
      record = this.context.store.createProjectionSettlement(projectionSettlementInput(
        this.context.projectorId,
        this.context.rootSessionId,
        pending.event,
        pending.action === "retry-projection" ? "retry-terminal-projection" : "compensate-child",
        pending.cause,
      ));
      if (pending.action === "retry-projection" && originalError instanceof Error) {
        const settlementId = record.id;
        Object.defineProperty(originalError, "isProjectionRecovered", { configurable: true,
          value: () => this.context.store.getProjectionSettlement(settlementId)?.status === "resolved" });
      }
    } catch (persistenceError) {
      throw new AggregateError(
        [originalError, persistenceError],
        `Projection failed and its settlement could not be persisted: ${pending.event.id}`,
      );
    }

    try {
      this.context.store.markProjectionSettlementRetrying(record.id);
      await this.settle(pending);
      this.context.store.resolveProjectionSettlement(record.id);
      this.lastAppliedSequence = pending.event.sequence;
      return pending.action === "retry-projection";
    } catch (settlementError) {
      const message = settlementError instanceof Error ? settlementError.message : String(settlementError);
      try {
        this.context.store.failProjectionSettlement(record.id, message);
      } catch (persistenceError) {
        throw new AggregateError(
          [originalError, settlementError, persistenceError],
          `Projection settlement failed and its pending state could not be persisted: ${record.id}`,
        );
      }
      this.context.log({
        level: "error",
        event: "session.child_projection.compensation_failed",
        traceId: pending.event.context.traceId,
        sessionId: pending.event.context.sessionId,
        runId: pending.event.context.runId,
        error: message,
      });
      return false;
    }
  }

  private async reconcileDurableSettlements(incoming: AgentEvent): Promise<void> {
    const records = this.context.store.listProjectionSettlements({
      rootSessionId: this.context.rootSessionId,
      status: ["pending", "retrying"],
    });
    for (const record of records) {
      if (record.action === "retry-terminal-projection") {
        const saved = record.payload.event as AgentEvent | undefined;
        // The execution is already stopped. Its durable repair must not block,
        // or repeatedly retry on, every unrelated input/tool event.
        if (!saved || saved.context.runId !== incoming.context.runId) continue;
      }
      if (record.projector !== this.context.projectorId) {
        recoverProjectionSettlements(this.context.store, {
          projector: record.projector,
          rootSessionId: record.rootSessionId,
        });
        continue;
      }
      const { event, cause } = decodeDaemonAgentSettlement(record);
      const pending: PendingEventSettlement = {
        event,
        action: record.action === "retry-terminal-projection" ? "retry-projection" : "compensate-child",
        cause,
      };
      this.context.store.markProjectionSettlementRetrying(record.id);
      try {
        await this.settle(pending);
        this.context.store.resolveProjectionSettlement(record.id);
        this.lastAppliedSequence = Math.max(this.lastAppliedSequence, event.sequence);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.context.store.failProjectionSettlement(record.id, message);
        if (record.action !== "retry-terminal-projection") throw error;
      }
    }
    const pendingCount = this.context.store.listProjectionSettlements({
      rootSessionId: this.context.rootSessionId,
      status: ["pending", "retrying"],
    }).filter(record => record.action !== "retry-terminal-projection").length;
    if (pendingCount > 0) {
      throw new Error(
        `Projection settlement remains pending for root session ${this.context.rootSessionId}`,
      );
    }
    const resolvedRecords = this.context.store.listProjectionSettlements({
      projector: this.context.projectorId,
      rootSessionId: this.context.rootSessionId,
      status: "resolved",
    });
    for (const record of resolvedRecords) {
      if (record.action !== "retry-terminal-projection") continue;
      const saved = record.payload.event as AgentEvent | undefined;
      if (saved?.context.runId && isTerminalProjection(saved)) this.transcripts.delete(saved.context.runId);
    }
    const resolvedSequence = resolvedRecords.reduce((maximum, record) => Math.max(maximum, record.eventSequence), 0);
    this.lastAppliedSequence = Math.max(this.lastAppliedSequence, resolvedSequence);
  }

  private async settle(pending: PendingEventSettlement): Promise<void> {
    if (pending.action === "retry-projection") {
      await this.project(pending.event);
      return;
    }
    if (pending.event.type === "child.created") {
      await this.compensateChildCreationFailure(pending.event, pending.cause);
      return;
    }
    await this.compensateChildProjectionFailure(pending.event, pending.cause);
  }

  private bindChildTask(taskId: string, runId: string): void {
    const before = this.context.events.checkpoint();
    const task = this.context.store.runs.getSessionTask(taskId);
    this.context.store.runs.updateSessionTask(taskId, { status: "running", runId,
      ...(task?.runId !== runId ? { metadata: { childFailure: null } } : {}),
    });
    this.context.events.publishSince(before);
  }

  private completeChildTask(taskId: string, result: AgentChildResult, runId?: string): void {
    const task = this.context.store.runs.getSessionTask(taskId);
    if (task?.runId !== runId) return;
    const before = this.context.events.checkpoint();
    this.context.store.runs.updateSessionTask(taskId, childTaskResultPatch(result));
    this.context.events.publishSince(before);
  }

  private async completeChildCloseProjection(
    event: Extract<AgentEvent, { type: "child.closed" }>,
    state: ChildProjectionState | undefined,
  ): Promise<void> {
    this.context.liveChildren.unregister(event.data.sessionId, event.data.childId);
    if (state) {
      if (!state.runId && event.data.result.status === "failed") {
        const inputId = `input_startup_${state.childId}`;
        const runId = `run_startup_${state.childId}`;
        const before = this.context.events.checkpoint();
        this.context.store.transaction(() => {
          if (!this.context.store.conversations.getInput(inputId)) this.context.store.conversationTransactions.admitPrompt({
            id: inputId, sessionId: state.sessionId, delivery: "queue",
            items: [{ type: "text", text: state.prompt }],
          });
          if (!this.context.store.runs.getRun(runId)) this.context.store.runs.createRun({
            id: runId, sessionId: state.sessionId, inputId,
            metadata: { parentRunId: state.parentRunId },
          });
          this.context.store.runs.updateRun(runId, { status: "failed",
            ...(event.data.result.error ? { error: event.data.result.error } : {}),
            metadata: { terminalOutput: event.data.result.output, childFailure: childTaskResultPatch(event.data.result).metadata?.childFailure },
          });
        });
        this.context.events.publishSince(before);
        this.bindChildTask(state.taskId, runId);
        state.runId = runId;
      }
      const task = this.context.store.getSessionTask(state.taskId);
      if (task && (task.status === "pending" || task.status === "running")) {
        this.completeChildTask(state.taskId, event.data.result, state.runId);
      }
    }
    this.appendRuntimeEvent(event, {
      childId: event.data.childId,
      childSessionId: event.data.sessionId,
      result: event.data.result,
    });
    if (state) this.children.delete(state.childId);
  }
}

function isRuntimeEffort(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Read only trusted terminal failure detail already carried by the event. */
function childFailureFromEvent(
  event: AgentEvent,
): { failureKind?: ChildFailureKind; partialResult?: ChildPartialResult } {
  if (event.type !== "run.failed" && event.type !== "run.interrupted") return {};
  return {
    ...(event.data.failureKind !== undefined ? { failureKind: event.data.failureKind } : {}),
    ...(event.data.partialResult !== undefined ? { partialResult: event.data.partialResult } : {}),
  };
}

/** Persist only the two delegation task descriptions; they never imply permissions. */
function childDelegationMetadata(spawn: AgentChildSpawnInput): Record<string, string> | undefined {
  const metadata: Record<string, string> = {};
  if (typeof spawn.scope === "string" && spawn.scope.length > 0) metadata.scope = spawn.scope;
  if (typeof spawn.expectedResult === "string" && spawn.expectedResult.length > 0) {
    metadata.expectedResult = spawn.expectedResult;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function snapshotTranscript(state: ActiveTranscriptProjectionState): ActiveTranscriptProjectionState {
  return {
    ...state,
    toolParts: new Map(state.toolParts),
    generationParts: new Map(state.generationParts),
  };
}

function restoreTranscript(
  state: ActiveTranscriptProjectionState,
  snapshot: ActiveTranscriptProjectionState,
): void {
  for (const key of Object.keys(state) as Array<keyof ActiveTranscriptProjectionState>) {
    delete (state as Partial<ActiveTranscriptProjectionState>)[key];
  }
  Object.assign(state, snapshot, {
    toolParts: new Map(snapshot.toolParts),
    generationParts: new Map(snapshot.generationParts),
  });
}

function required(value: string | undefined, name: string, eventType: string): string {
  if (!value) throw new Error(`${eventType} is missing ${name}`);
  return value;
}

function isTerminalProjection(event: AgentEvent): boolean {
  return ["child.closed", "run.completed", "run.failed", "run.interrupted"].includes(event.type);
}

function contentToText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return "[image]";
    return "";
  }).filter(Boolean).join("\n");
}
