import type { ProjectedToolAppOrigin } from "../../agent/tool-app-origin-projector.js";
import { createHash } from "node:crypto";
import { isValidGeneratedPng } from "@vykor/api";
import type { ReasoningSource, StreamEvent } from "@vykor/agent-contracts";
import { externalToolMetadata, toolFeedbackFields } from "@vykor/core";
import type { AssistantMessagePhase } from "@vykor/agent-contracts";
import type { SessionStore } from "@vykor/services";
import type { SessionEventRecord, SessionInputRecord, SessionMessagePartStatus } from "@vykor/domain-contracts/sessions";
import { isCommittedModelPart, settleSessionToolMetadata } from "@vykor/domain-contracts/sessions";
import { readPluginUiInstance } from "@vykor/domain-contracts/plugin-apps/history";
import type { AttachmentRoutingDecision } from "../../attachments/routing/attachment-routing-types.js";
import { generatedImageAssets, recordValue } from "./transcript-image-metadata.js";

const REASONING_PART_CHAR_LIMIT = 1_000_000;
const REASONING_TRUNCATION_NOTICE = "\n\n…（思考内容过长，已截断）";

type ActiveToolPart = {
  partId: string;
  messageId: string;
  toolName: string;
  input: Record<string, unknown>;
};

type GenerationPartInfo = {
  generationId: string;
  attempt: number;
  messageId: string;
  type: "text" | "reasoning" | "tool" | "generated-image";
  settled?: true;
};

export type ActiveTranscriptProjectionState = {
  sessionId: string;
  runId: string;
  inputId: string;
  requestConfiguration?: {
    revision: number;
    model: string;
    provider?: string;
    effort?: string;
  };
  assistantMessageId?: string;
  assistantTurnCompleted: boolean;
  activeTextPartId?: string;
  activeTextPhase?: AssistantMessagePhase;
  activeReasoningPartId?: string;
  activeReasoningSource?: ReasoningSource;
  reasoningChars?: number;
  reasoningTruncated?: boolean;
  toolParts: Map<string, ActiveToolPart>;
  /** Current model generation identity, set by the first generation_started. */
  generationId?: string;
  generationAttempt?: number;
  generationSettled?: boolean;
  /** Parts produced by the current attempt, so a retry can supersede them. */
  generationParts: Map<string, GenerationPartInfo>;
};

export type AppliedTranscriptStreamEvent = {
  liveEvent?: SessionEventRecord;
  completedToolName?: string;
};

/**
 * Transcript projection sink for one run.
 *
 * It is the only place that knows how runtime StreamEvents become durable
 * messages, text parts, tool parts, and part-delta events.
 */
export class SessionTranscriptProjection {
  constructor(
    private readonly store: Pick<SessionStore, "conversations" | "incrementalOutput" | "runs">,
  ) {}

  beginRun(
    sessionId: string,
    inputId: string,
    runId: string,
    input: SessionInputRecord,
  ): ActiveTranscriptProjectionState {
    if (input.metadata.transcriptVisibility !== "hidden") {
      const existingUserMessage = this.store.conversations
        .listMessages(sessionId)
        .find((message) => message.inputId === inputId);
      if (!existingUserMessage) {
        const userMessage = this.store.conversations.createMessage({
          sessionId,
          role: "user",
          runId,
          inputId,
        });
        this.projectUserInput(userMessage.id, input);
      }
    }
    return {
      sessionId,
      runId,
      inputId,
      assistantTurnCompleted: false,
      toolParts: new Map(),
      generationParts: new Map(),
    };
  }

  projectAttachmentTransformations(input: {
    sessionId: string;
    inputId: string;
    runId: string;
    input: SessionInputRecord;
    decisions: AttachmentRoutingDecision[];
    status: Extract<SessionMessagePartStatus, "completed" | "failed">;
    errorCode?: string;
  }): void {
    let userMessage = this.store.conversations
      .listMessages(input.sessionId)
      .find((message) => message.inputId === input.inputId);
    if (!userMessage) {
      userMessage = this.store.conversations.createMessage({
        sessionId: input.sessionId,
        role: "user",
        runId: input.runId,
        inputId: input.inputId,
      });
      this.projectUserInput(userMessage.id, input.input);
    }
    for (const decision of input.decisions) {
      this.store.conversations.upsertMessagePart({
        id: `attachment-transform:${input.runId}:${decision.assetId}`,
        sessionId: input.sessionId,
        messageId: userMessage.id,
        type: "transformation",
        status: input.status,
        assetId: decision.assetId,
        kind: "direct",
        ...(input.errorCode ? { transformationError: input.errorCode } : {}),
        metadata: {
          route: decision.route,
          ...(decision.reason ? { reason: decision.reason } : {}),
          ...(decision.complete !== undefined ? { complete: decision.complete } : {}),
          ...(decision.resourceUri ? { resourceUri: decision.resourceUri } : {}),
        },
      });
    }
  }

  projectSteeredInputs(state: ActiveTranscriptProjectionState, pending: SessionInputRecord[]): void {
    this.completeOpenReasoningPart(state, "completed");
    this.completeOpenTextPart(state, "completed");
    delete state.assistantMessageId;
    state.assistantTurnCompleted = true;
    for (const steered of pending) {
      if (this.store.conversations.listMessages(state.sessionId).some((message) => message.inputId === steered.id)) continue;
      const userMessage = this.store.conversations.createMessage({
        sessionId: state.sessionId,
        role: "user",
        runId: state.runId,
        inputId: steered.id,
      });
      this.projectUserInput(userMessage.id, steered);
    }
  }

  hasOpenTextPart(state: ActiveTranscriptProjectionState): boolean {
    return Boolean(state.activeTextPartId);
  }

  private projectGeneratedImage(
    state: ActiveTranscriptProjectionState,
    event: Extract<StreamEvent, { type: "image_generation_started" | "image_generation_completed" }>,
  ): void {
    const { generationId, generationAttempt } = state;
    if (!generationId || generationAttempt === undefined || state.generationSettled ||
        event.generationId !== generationId || event.attempt !== generationAttempt ||
        !event.imageId || event.imageId.length > 512) return;
    const partId = `generated-image:${createHash("sha256")
      .update(JSON.stringify([state.runId, generationId, generationAttempt, event.imageId]))
      .digest("hex")}`;
    let image = state.generationParts.get(partId);
    if (!image) {
      this.completeOpenReasoningPart(state, "completed");
      this.completeOpenTextPart(state, "completed", "commentary");
      image = {
        generationId, attempt: generationAttempt, messageId: this.ensureAssistantMessage(state, true),
        type: "generated-image",
      };
      state.generationParts.set(partId, image);
      this.store.conversations.upsertMessagePart({
        id: partId, sessionId: state.sessionId, messageId: image.messageId, type: "text", status: "running",
        metadata: { generatedImage: true, ...this.generationMetadata(state) },
      });
    }
    if (image.settled || event.type === "image_generation_started") return;
    // The runtime emits outcomes only after validating the complete upstream response.
    const bytes = isValidGeneratedPng(event.data) ? Buffer.from(event.data) : undefined;
    this.store.conversations.upsertMessagePart({
      id: partId, sessionId: state.sessionId, messageId: image.messageId, type: "text",
      status: bytes ? "completed" : "failed",
      ...(bytes ? { mediaType: "image/png", sizeBytes: bytes.byteLength, output: bytes.toString("base64") } : {}),
      metadata: { modelGeneration: { generationId, attempt: generationAttempt, committed: Boolean(bytes) } },
    });
    state.generationParts.set(partId, { ...image, settled: true });
  }

  settleRunningImages(state: ActiveTranscriptProjectionState, status: "failed" | "interrupted"): void {
    for (const [partId, image] of state.generationParts) {
      if (image.type !== "generated-image" || image.settled) continue;
      this.store.conversations.upsertMessagePart({
        id: partId, sessionId: state.sessionId, messageId: image.messageId, type: "text", status,
      });
    }
  }

  projectStreamEvent(
    state: ActiveTranscriptProjectionState,
    event: StreamEvent,
    trusted?: { toolAppOrigin?: ProjectedToolAppOrigin; hostImageGeneration?: boolean },
  ): AppliedTranscriptStreamEvent {
    switch (event.type) {
      case "image_generation_started":
      case "image_generation_completed":
        this.projectGeneratedImage(state, event);
        return {};
      case "reasoning_delta": {
        this.completeOpenTextPart(state, "completed", "commentary");
        if (state.activeReasoningPartId && state.activeReasoningSource !== event.source) {
          this.completeOpenReasoningPart(state, "completed");
        }
        const messageId = this.ensureAssistantMessage(state, true);
        if (!state.activeReasoningPartId) {
          const part = this.store.conversations.upsertMessagePart({
            sessionId: state.sessionId,
            messageId,
            type: "reasoning",
            status: "running",
            text: "",
            metadata: { source: event.source, ...this.generationMetadata(state) },
          });
          state.activeReasoningPartId = part.id;
          state.activeReasoningSource = event.source;
          this.trackGenerationPart(state, part.id, "reasoning", messageId);
        }
        const delta = this.takeReasoningDelta(state, event.delta);
        if (!delta) return {};
        return {
          liveEvent: this.store.incrementalOutput.appendMessagePartDelta({
            sessionId: state.sessionId,
            messageId,
            partId: state.activeReasoningPartId,
            field: "reasoning",
            delta,
          }),
        };
      }
      case "text_delta": {
        this.completeOpenReasoningPart(state, "completed");
        const messageId = this.ensureAssistantMessage(state, true);
        if (!state.activeTextPartId) {
          const part = this.store.conversations.upsertMessagePart({
            sessionId: state.sessionId,
            messageId,
            type: "text",
            status: "running",
            text: "",
            metadata: {
              ...(event.phase ? { phase: event.phase } : {}),
              ...this.generationMetadata(state),
            },
          });
          state.activeTextPartId = part.id;
          state.activeTextPhase = event.phase;
          this.trackGenerationPart(state, part.id, "text", messageId);
        }
        return {
          liveEvent: this.store.incrementalOutput.appendMessagePartDelta({
            sessionId: state.sessionId,
            messageId,
            partId: state.activeTextPartId,
            field: "text",
            delta: event.delta,
          }),
        };
      }
      case "tool_use_start": {
        this.completeOpenReasoningPart(state, "completed");
        this.completeOpenTextPart(state, "completed", "commentary");
        const messageId = this.ensureAssistantMessage(state, true);
        const part = this.store.conversations.upsertMessagePart({
          id: event.toolUse.id,
          sessionId: state.sessionId,
          messageId,
          type: "tool",
          status: "running",
          toolUseId: event.toolUse.id,
          toolName: event.toolUse.name,
          input: event.toolUse.input,
          metadata: {
            toolCallId: event.toolUse.id,
            ...(event.toolUse.name === "ImageGeneration" ? { hostImageGeneration: trusted?.hostImageGeneration === true } : {}),
            outcome: "pending",
            toolProgress: { phase: "preparing", executionState: "not_started" },
            ...this.generationMetadata(state),
          },
        });
        state.toolParts.set(event.toolUse.id, {
          partId: part.id,
          messageId,
          toolName: event.toolUse.name,
          input: event.toolUse.input,
        });
        this.trackGenerationPart(state, part.id, "tool", messageId);
        return {};
      }
      case "tool_use_end": {
        const active = state.toolParts.get(event.toolUseId);
        const previous = this.store.conversations.listMessageParts(state.sessionId)
          .find(part => part.id === (active?.partId ?? event.toolUseId));
        const existing = previous && readPluginUiInstance(previous.metadata);
        // A reliable event may be delivered again after commit. Preserve the first output
        // and all subsequent UI state, including resolved/dismissed business outcomes.
        if (previous && existing && previous.status === "completed" && isCommittedModelPart(previous)
          && existing.sessionId === state.sessionId && existing.sourceRunId === state.runId
          && existing.sourcePartId === previous.id && existing.sourceToolUseId === event.toolUseId
          && existing.sourceToolName === previous.toolName
          && this.store.conversations.listMessages(state.sessionId).some(message => message.id === previous.messageId && message.runId === state.runId)) {
          state.toolParts.delete(event.toolUseId);
          return { completedToolName: previous.toolName };
        }
        const messageId = active?.messageId ?? this.ensureAssistantMessage(state);
        const attachmentOcr = recordValue(event.result.metadata?.attachmentOcr);
        const feedback = toolFeedbackFields(event.result);
        const part = this.store.conversations.upsertMessagePart({
          id: active?.partId ?? event.toolUseId,
          sessionId: state.sessionId,
          messageId,
          type: "tool",
          status: event.result.isError ? "failed" : "completed",
          toolUseId: event.toolUseId,
          ...(active?.toolName ? { toolName: active.toolName } : {}),
          ...(active?.input ? { input: active.input } : {}),
          output: event.result,
          isError: event.result.isError === true,
          ...(typeof attachmentOcr?.assetId === "string"
            ? { assetId: attachmentOcr.assetId }
            : {}),
          ...(typeof attachmentOcr?.representationId === "string"
            ? { representationId: attachmentOcr.representationId }
            : {}),
          ...(typeof attachmentOcr?.processor === "string"
            ? { processor: attachmentOcr.processor }
            : {}),
          metadata: {
            ...externalToolMetadata(event.result.metadata),
            ...(active?.toolName === "ImageGeneration" || previous?.toolName === "ImageGeneration"
              ? { hostImageGeneration: trusted?.hostImageGeneration === true } : {}),
            ...(active && trusted?.toolAppOrigin && (trusted.toolAppOrigin.sourceToolName ?? trusted.toolAppOrigin.toolName) === active.toolName
              && !event.result.isError && event.result.executionState === "completed" ? {
                pluginAppSource: { ...trusted?.toolAppOrigin, sessionId: state.sessionId, runId: state.runId, sourcePartId: active.partId, toolUseId: event.toolUseId },
              } : {}),
            toolCallId: event.toolUseId,
            toolAttemptId: event.result.toolAttemptId ?? (event.result.executionState === "not_started" ? null : `tool_attempt_${event.toolUseId}_1`),
            outcome: event.result.isError ? "failed" : "completed",
            toolProgress: null,
            ...feedback,
            ...(Object.keys(feedback).length ? { toolFeedbackVersion: 1 } : {}),
            ...(event.result.resultRef ? { resultRef: { ...event.result.resultRef }, toolResultReferenceVersion: 1 } : {}),
          },
        });
        if (!event.result.isError && trusted?.hostImageGeneration === true) {
          for (const [index, image] of generatedImageAssets(
            event.result.metadata?.generatedImages,
          ).entries()) {
            this.store.conversations.upsertMessagePart({
              id: `generated-attachment:${event.toolUseId}:${index}`,
              sessionId: state.sessionId,
              messageId,
              type: "attachment",
              status: "completed",
              assetId: image.assetId,
              intent: "tool_resource",
              displayName: image.displayName,
              mediaType: image.mediaType,
              sizeBytes: image.sizeBytes,
              metadata: {
                source: "image_generation",
                toolUseId: event.toolUseId,
                hostImageGeneration: true,
              },
            });
          }
        }
        state.toolParts.delete(event.toolUseId);
        return { completedToolName: active?.toolName };
      }
      case "generation_started": {
        this.beginGeneration(state, event.generationId, event.attempt);
        return {};
      }
      case "model_retry":
      case "model_attempt_finished": {
        // Retry status and per-attempt settlement are handled by the daemon
        // projector through run metadata, not the transcript stream.
        return {};
      }
      case "tool_generation_progress": {
        // Presentation-only progress is projected onto the Run through domain events.
        return {};
      }
      case "usage": {
        // Durable attempt settlement owns usage aggregation and deduplication.
        return {};
      }
      case "complete": {
        this.commitGenerationParts(state);
        this.completeOpenReasoningPart(state, "completed");
        this.completeOpenTextPart(
          state,
          "completed",
          state.activeTextPhase ?? "final_answer",
        );
        state.assistantTurnCompleted = true;
        this.store.runs.updateRun(state.runId, { metadata: { stopReason: event.stopReason } });
        return {};
      }
      case "error": {
        const messageId = this.ensureAssistantMessage(state, true);
        this.completeOpenReasoningPart(state, "completed");
        this.completeOpenTextPart(state, "failed");
        this.store.conversations.upsertMessagePart({
          sessionId: state.sessionId,
          messageId,
          type: "error",
          status: "failed",
          text: event.error.message,
        });
        return {};
      }
    }
  }

  completeOpenTextPart(
    state: ActiveTranscriptProjectionState,
    status: Extract<SessionMessagePartStatus, "completed" | "failed" | "interrupted">,
    phase?: AssistantMessagePhase,
  ): void {
    if (!state.assistantMessageId || !state.activeTextPartId) return;
    this.store.conversations.upsertMessagePart({
      id: state.activeTextPartId,
      sessionId: state.sessionId,
      messageId: state.assistantMessageId,
      type: "text",
      status,
      ...(phase ? { metadata: { phase } } : {}),
    });
    delete state.activeTextPartId;
    delete state.activeTextPhase;
  }

  attachComputerScreenshot(state: ActiveTranscriptProjectionState, asset?: {
    id: string;
    displayName: string;
    mediaType: string;
    sizeBytes: number;
  }): boolean {
    if (!state.assistantMessageId) return false;
    const part = {
      id: `computer-screenshot:${state.runId}`,
      sessionId: state.sessionId,
      messageId: state.assistantMessageId,
      metadata: { source: "computer_screenshot" },
    };
    this.store.conversations.upsertMessagePart(asset ? {
      ...part,
      type: "attachment",
      status: "completed",
      assetId: asset.id,
      intent: "tool_resource",
      displayName: asset.displayName,
      mediaType: asset.mediaType,
      sizeBytes: asset.sizeBytes,
    } : {
      ...part,
      type: "error",
      status: "failed",
      text: "这次电脑操作的结果截图未能保存。",
    });
    return true;
  }

  completeOpenReasoningPart(
    state: ActiveTranscriptProjectionState,
    status: Extract<SessionMessagePartStatus, "completed" | "failed" | "interrupted">,
  ): void {
    if (!state.assistantMessageId || !state.activeReasoningPartId) return;
    this.store.conversations.upsertMessagePart({
      id: state.activeReasoningPartId,
      sessionId: state.sessionId,
      messageId: state.assistantMessageId,
      type: "reasoning",
      status,
    });
    delete state.activeReasoningPartId;
    delete state.activeReasoningSource;
    delete state.reasoningChars;
    delete state.reasoningTruncated;
  }

  /**
   * 开始一次模型生成（或同一生成的新尝试）。同一 generationId 的新 attempt 会把
   * 上一尝试产生的所有 part 标为被替代，并重置活动引用；新 generationId 只重置。
   */
  beginGeneration(
    state: ActiveTranscriptProjectionState,
    generationId: string,
    attempt: number,
  ): void {
    if (state.generationId === generationId) {
      this.supersedeGenerationParts(state);
    } else {
      state.generationId = generationId;
    }
    state.generationAttempt = attempt;
    state.generationSettled = false;
    state.generationParts.clear();
    delete state.activeTextPartId;
    delete state.activeTextPhase;
    delete state.activeReasoningPartId;
    delete state.activeReasoningSource;
    delete state.reasoningChars;
    delete state.reasoningTruncated;
    state.toolParts.clear();
  }

  private generationMetadata(state: ActiveTranscriptProjectionState): Record<string, unknown> {
    if (!state.generationId || state.generationAttempt === undefined) return {};
    return {
      modelGeneration: {
        generationId: state.generationId,
        attempt: state.generationAttempt,
        committed: false,
      },
    };
  }

  private trackGenerationPart(
    state: ActiveTranscriptProjectionState,
    partId: string,
    type: "text" | "reasoning" | "tool",
    messageId: string,
  ): void {
    if (!state.generationId || state.generationAttempt === undefined) return;
    state.generationParts.set(partId, {
      generationId: state.generationId,
      attempt: state.generationAttempt,
      messageId,
      type,
    });
  }

  private commitGenerationParts(state: ActiveTranscriptProjectionState): void {
    for (const [partId, info] of state.generationParts) {
      if (info.type === "generated-image") continue;
      this.store.conversations.upsertMessagePart({
        id: partId,
        sessionId: state.sessionId,
        messageId: info.messageId,
        type: info.type,
        metadata: {
          modelGeneration: {
            generationId: info.generationId,
            attempt: info.attempt,
            committed: true,
          },
        },
      });
    }
  }

  private supersedeGenerationParts(state: ActiveTranscriptProjectionState): void {
    for (const [partId, info] of state.generationParts) {
      this.store.conversations.upsertMessagePart({
        id: partId,
        sessionId: state.sessionId,
        messageId: info.messageId,
        type: info.type === "generated-image" ? "text" : info.type,
        status: "interrupted",
        ...(info.type === "generated-image" ? { output: null } : {}),
        metadata: {
          modelGeneration: {
            generationId: info.generationId,
            attempt: info.attempt,
            superseded: true,
            committed: false,
          },
          ...(info.type === "tool" ? { outcome: "interrupted" } : {}),
        },
      });
    }
  }

  private takeReasoningDelta(
    state: ActiveTranscriptProjectionState,
    delta: string,
  ): string {
    const used = state.reasoningChars ?? 0;
    if (used >= REASONING_PART_CHAR_LIMIT) {
      if (state.reasoningTruncated) return "";
      state.reasoningTruncated = true;
      return REASONING_TRUNCATION_NOTICE;
    }
    if (used + delta.length <= REASONING_PART_CHAR_LIMIT) {
      state.reasoningChars = used + delta.length;
      return delta;
    }
    state.reasoningChars = REASONING_PART_CHAR_LIMIT;
    state.reasoningTruncated = true;
    return delta.slice(0, REASONING_PART_CHAR_LIMIT - used) + REASONING_TRUNCATION_NOTICE;
  }

  /** Closes parts left running when event delivery fails before terminal events are projected. */
  finalizeRunParts(
    sessionId: string,
    runId: string,
    status: Extract<SessionMessagePartStatus, "failed" | "interrupted">,
  ): void {
    const messageIds = new Set(
      this.store.conversations
        .listMessages(sessionId)
        .filter((message) => message.runId === runId)
        .map((message) => message.id),
    );
    for (const part of this.store.conversations.listMessageParts(sessionId)) {
      if (!messageIds.has(part.messageId) || part.status !== "running") continue;
      this.store.conversations.upsertMessagePart({
        id: part.id,
        sessionId,
        messageId: part.messageId,
        type: part.type,
        status,
        ...(part.type === "tool" ? {
          metadata: settleSessionToolMetadata(part.metadata),
        } : {}),
      });
    }
  }

  private ensureAssistantMessage(state: ActiveTranscriptProjectionState, startTurn = false): string {
    if (startTurn && state.assistantTurnCompleted) {
      delete state.assistantMessageId;
      state.assistantTurnCompleted = false;
    }
    if (state.assistantMessageId) return state.assistantMessageId;
    const message = this.store.conversations.createMessage({
      sessionId: state.sessionId,
      role: "assistant",
      runId: state.runId,
      ...(state.requestConfiguration
        ? { metadata: { requestConfiguration: state.requestConfiguration } }
        : {}),
    });
    state.assistantMessageId = message.id;
    return message.id;
  }

  private projectUserInput(messageId: string, input: SessionInputRecord): void {
    if (input.content.trim().length > 0) {
      this.store.conversations.upsertMessagePart({
        sessionId: input.sessionId,
        messageId,
        type: "text",
        status: "completed",
        text: input.content,
        metadata: { items: input.items },
      });
    }
    for (const attachment of [...input.attachments].sort(
      (a, b) => a.seq - b.seq,
    )) {
      this.store.conversations.upsertMessagePart({
        sessionId: input.sessionId,
        messageId,
        type: "attachment",
        status: "completed",
        assetId: attachment.assetId,
        intent: attachment.intent,
        displayName: attachment.displayName,
        mediaType: attachment.mediaType,
        sizeBytes: attachment.sizeBytes,
        metadata: { inputAttachmentId: attachment.id },
      });
    }
  }
}
