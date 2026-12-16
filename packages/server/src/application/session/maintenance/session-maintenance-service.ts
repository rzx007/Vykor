import { hostedContextUsageAgent } from "../../context-usage/assemble-session-context-usage.js";
import type { SessionMessagePartRecord, SessionMessageRecord } from "@vykor/domain-contracts/sessions";
import { isCommittedModelPart, withoutGeneratedImageOutput } from "@vykor/domain-contracts/sessions";
import type { SessionStore } from "@vykor/services";
import type { AgentRememberOptions, AgentRememberResult } from "@vykor/agent-runtime";
import {
  updateRulesFromSession,
  type SessionMessageLike,
} from "@vykor/personalization";

import {
  writeSessionExport,
  type SessionExportFormat,
} from "../../../session/export-session.js";
import { rewindTranscript } from "../../../session/rewind.js";
import type { RunControlService } from "../execution/run-control-service.js";
import type { SessionEventPublisher } from "../transcript/session-event-publisher.js";
import type { AgentPool } from "../../agent/agent-pool.js";
import type { LiveChildAgentDirectory } from "../../agent/live-child-agent-directory.js";
import {
  DaemonOperationUnavailableError,
  type DaemonOperationGate,
  type DaemonOperationLease,
} from "../../control/daemon-operation-gate.js";
import { preserveCompactedAttachments } from "../../attachments/resources/compact-generated-attachments.js";
import { allowsGeneratedImageModelAccess } from "../../attachments/tools/attachment-access.js";
import { estimateCostUsd } from "../../../shared/usage.js";
import { ApplicationError } from "../../../shared/application-error.js";
import type { ContextUsageCache } from "../../context-usage/context-usage-cache.js";
import type { SessionContextUsageAgent } from "../../context-usage/assemble-session-context-usage.js";
import { isCommittedPublicTextPart } from "../../../session/transcript-text.js";
import type { ObservabilityEvent } from "../../../shared/observability.js";

export class SessionMaintenanceError extends ApplicationError {
  constructor(status: 400 | 404 | 409 | 501, message: string) {
    super(status, message);
    this.name = "SessionMaintenanceError";
  }
}

export interface SessionMaintenanceServiceContext {
  data: Pick<
    SessionStore,
    "conversations" | "conversationTransactions" | "sessions"
  > &
    Partial<Pick<SessionStore, "attachments" | "runs">>;
  runControl: Pick<RunControlService, "hasActiveRunsForCwd" | "hasWork">;
  agentPool: AgentPool;
  liveChildren: Pick<LiveChildAgentDirectory, "has">;
  operationGate: Pick<DaemonOperationGate, "enter" | "tryEnterBarrier">;
  events: Pick<SessionEventPublisher, "checkpoint" | "publishSince">;
  log?(event: ObservabilityEvent): void;
  personalizationUpdater?: (
    messages: SessionMessageLike[],
    cwd: string,
    sessionId: string,
  ) => number;
  contextUsageCache?: Pick<ContextUsageCache, "invalidate">;
  refreshContextUsage?: (
    sessionId: string,
    agent: SessionContextUsageAgent,
  ) => Promise<void>;
}

/**
 * Session 维护用例：MCP/usage 检查、compact、rewind、export、remember 等。
 * 通常要求无 active/queued run；会 warm runtime 并在变更 transcript 后必要时关闭 runtime。
 */
export class SessionMaintenanceService {
  constructor(private readonly context: SessionMaintenanceServiceContext) {}

  async listMcpServers(sessionId: string): Promise<unknown[]> {
    const session = this.requireSession(sessionId);
    this.rejectLiveChild(sessionId);
    this.requireRuntime();
    const lease = this.enterSessionOperation(session);
    try {
      const { host } =
        await this.context.agentPool.acquireHostedSession(sessionId);
      if (!host)
        throw new SessionMaintenanceError(501, "Node host is not configured");
      return host.inspect().mcpServers;
    } finally {
      lease.release();
    }
  }

  async getUsage(sessionId: string): Promise<{
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
    messageCount: number;
    estimatedCost: string;
  }> {
    const session = this.requireSession(sessionId);
    this.rejectLiveChild(sessionId);
    this.requireRuntime();
    const lease = this.enterSessionOperation(session);
    try {
      const agent = await this.context.agentPool.acquireSession(sessionId);
      const usage = agent.getUsage();
      return {
        model: session.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationTokens: usage.cacheCreationTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        messageCount: agent.getHistory().length,
        estimatedCost: estimateCostUsd(
          session.model,
          usage.inputTokens,
          usage.outputTokens,
        ),
      };
    } finally {
      lease.release();
    }
  }

  async exportSession(
    sessionId: string,
    input: { format: SessionExportFormat; filename?: string },
  ): ReturnType<typeof writeSessionExport> {
    const session = this.requireSession(sessionId);
    return await writeSessionExport({
      session,
      inputs: this.context.data.conversations.listInputs(sessionId),
      messages: this.context.data.conversations.listMessages(sessionId),
      parts: this.context.data.conversations.listMessageParts(sessionId),
      runs: this.context.data.runs?.listRuns(sessionId),
      format: input.format,
      filename: input.filename,
    });
  }

  async compact(sessionId: string, guard?: () => void): Promise<{
    messageCount: number;
    messages: ReturnType<
      SessionStore["conversationTransactions"]["replaceTranscript"]
    >["messages"];
    parts: ReturnType<
      SessionStore["conversationTransactions"]["replaceTranscript"]
    >["parts"];
  }> {
    const session = this.requireSession(sessionId);
    this.rejectLiveChild(sessionId);
    this.requireRuntime();
    const lease = this.acquireSessionBarrier(
      session.id,
      session.cwd,
      "压缩上下文",
      "Cannot compact while a run is active",
    );
    try {
      const agent = await this.context.agentPool.acquireSession(sessionId);
      guard?.();
      const sourceParts = this.context.data.conversations.listMessageParts(sessionId);
      const before = this.context.events.checkpoint();
      this.appendCompactionPresentation(sessionId, "started");
      let compacted: Awaited<ReturnType<typeof agent.compact>>;
      try {
        compacted = await agent.compact();
      } catch (error) {
        this.appendCompactionPresentation(sessionId, "failed");
        this.context.events.publishSince(before);
        throw error;
      }
      let replaced: ReturnType<SessionStore["conversationTransactions"]["replaceTranscript"]>;
      let preserved: ReturnType<typeof preserveCompactedAttachments>;
      try {
        preserved = preserveCompactedAttachments({
          sessionId, history: compacted.history, parts: sourceParts,
          canReferenceGeneratedImage: (assetId) => allowsGeneratedImageModelAccess(
            this.context.data.attachments?.getAttachment(assetId), sessionId,
          ),
        });
        // Reference ownership and the new transcript move together; there is no unreferenced interval.
        replaced = this.context.data.conversationTransactions.replaceTranscript({ sessionId, messages: preserved.messages });
      } catch (error) {
        // compact() already changed memory. Reload from the durable transcript after a failed save.
        await this.discardWarmAgent(sessionId);
        this.appendCompactionPresentation(sessionId, "failed");
        this.context.events.publishSince(before);
        throw error;
      }
      this.context.contextUsageCache?.invalidate(sessionId);
      try {
        agent.loadHistory(preserved.history);
      } catch {
        // The committed transcript is the replacement on the next acquire.
        await this.discardWarmAgent(sessionId);
      }
      this.context.events.publishSince(before);
      try {
        await this.context.refreshContextUsage?.(
          sessionId,
          hostedContextUsageAgent(
            await this.context.agentPool.acquireHostedSession(sessionId),
          ),
        );
      } catch {
        // Best-effort refresh; invalidate already dropped the stale snapshot.
      }
      return {
        messageCount: preserved.history.length,
        messages: replaced.messages,
        parts: replaced.parts.map(withoutGeneratedImageOutput),
      };
    } finally {
      lease.release();
    }
  }

  private appendCompactionPresentation(
    sessionId: string,
    phase: "started" | "failed",
  ): void {
    const message = this.context.data.conversations.createMessage({
      sessionId,
      role: "system",
      metadata: { presentation: { kind: "context_compaction", phase } },
    });
    this.context.data.conversations.upsertMessagePart({
      sessionId,
      messageId: message.id,
      type: "text",
      status: "completed",
      text:
        phase === "started" ? "正在压缩上下文" : "上下文压缩失败",
    });
  }

  async rewind(
    sessionId: string,
    count: number,
  ): Promise<{
    turns: number;
    removed: number;
    messages: ReturnType<
      SessionStore["conversationTransactions"]["replaceTranscript"]
    >["messages"];
    parts: ReturnType<
      SessionStore["conversationTransactions"]["replaceTranscript"]
    >["parts"];
  }> {
    const session = this.requireSession(sessionId);
    this.rejectLiveChild(sessionId);
    const lease = this.acquireSessionBarrier(
      session.id,
      session.cwd,
      "回退会话",
      "Cannot rewind while a run is active",
    );
    try {
      const rewound = rewindTranscript(
        this.context.data.conversations.listMessages(sessionId),
        this.context.data.conversations.listMessageParts(sessionId),
        count,
      );
      if (rewound.removed === 0) {
        throw new SessionMaintenanceError(400, "No messages to rewind");
      }
      const before = this.context.events.checkpoint();
      const replaced =
        this.context.data.conversationTransactions.replaceTranscript({
          sessionId,
          messages: rewound.kept,
        });
      this.context.contextUsageCache?.invalidate(sessionId);
      await this.discardWarmAgent(sessionId);
      this.context.events.publishSince(before);
      return {
        turns: rewound.turns,
        removed: rewound.removed,
        messages: replaced.messages,
        parts: replaced.parts.map(withoutGeneratedImageOutput),
      };
    } finally {
      lease.release();
    }
  }

  async remember(sessionId: string): Promise<AgentRememberResult> {
    const session = this.requireSession(sessionId);
    this.rejectLiveChild(sessionId);
    this.requireRuntime();
    const lease = this.context.operationGate.tryEnterBarrier(
      { kind: "cwd", cwd: session.cwd },
      () =>
        !this.context.runControl.hasActiveRunsForCwd(session.cwd) &&
        !this.context.agentPool.hasActiveWorkForCwd(session.cwd),
      maintenanceInfo("更新会话记忆"),
    );
    if (!lease) {
      throw new SessionMaintenanceError(
        409,
        "Cannot remember while session runs are active for this cwd",
      );
    }
    try {
      const { host } =
        await this.context.agentPool.acquireHostedSession(sessionId);
      if (!host)
        throw new SessionMaintenanceError(501, "Node host is not configured");
      const restoredRunToolActivity = readRestoredRunToolActivity(this.context.data, sessionId);
      const result = await host.memory.remember(restoredRunToolActivity ? { restoredRunToolActivity } : undefined);
      this.updateLocalEnvironmentRules(sessionId, session.cwd);
      await this.context.agentPool.closeForCwd(session.cwd).catch((error: unknown) => {
        this.logAgentCleanupFailure(sessionId, error);
      });
      return result;
    } finally {
      lease.release();
    }
  }

  private async discardWarmAgent(sessionId: string): Promise<void> {
    try {
      await this.context.agentPool.close(sessionId);
    } catch (error) {
      this.logAgentCleanupFailure(sessionId, error);
    }
  }

  private logAgentCleanupFailure(sessionId: string, error: unknown): void {
    this.context.log?.({
      level: "warn",
      event: "session.agent.cleanup_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private requireSession(
    sessionId: string,
  ): NonNullable<ReturnType<SessionStore["sessions"]["get"]>> {
    const session = this.context.data.sessions.get(sessionId);
    if (!session) throw new SessionMaintenanceError(404, "Session not found");
    return session;
  }

  private requireRuntime(): void {
    if (!this.context.agentPool.configured) {
      throw new SessionMaintenanceError(501, "Agent runtime is not configured");
    }
  }

  private rejectLiveChild(sessionId: string): void {
    if (this.context.liveChildren.has(sessionId)) {
      throw new SessionMaintenanceError(
        409,
        "Cannot mutate or inspect a child runtime while it is live in its parent agent",
      );
    }
  }

  private acquireSessionBarrier(
    sessionId: string,
    cwd: string,
    operationName: string,
    message: string,
  ): DaemonOperationLease {
    const lease = this.context.operationGate.tryEnterBarrier(
      { kind: "session", sessionId, cwd },
      () =>
        !this.context.runControl.hasWork(sessionId) &&
        !this.context.agentPool.hasActiveWorkForSession(sessionId),
      maintenanceInfo(operationName),
    );
    if (!lease) throw new SessionMaintenanceError(409, message);
    return lease;
  }

  private enterSessionOperation(
    session: Pick<
      NonNullable<ReturnType<SessionStore["sessions"]["get"]>>,
      "id" | "cwd"
    >,
  ): DaemonOperationLease {
    try {
      return this.context.operationGate.enter({
        sessionId: session.id,
        cwd: session.cwd,
      });
    } catch (error) {
      if (error instanceof DaemonOperationUnavailableError) {
        throw new SessionMaintenanceError(409, error.message);
      }
      throw error;
    }
  }

  private updateLocalEnvironmentRules(sessionId: string, cwd: string): void {
    try {
      const messages = transcriptToPersonalizationMessages(
        this.context.data.conversations.listMessages(sessionId),
        this.context.data.conversations.listMessageParts(sessionId),
      );
      const updater =
        this.context.personalizationUpdater ?? updateRulesFromSession;
      updater(messages, cwd, sessionId);
    } catch {
      // Local personalization is best-effort and must not block the remember flow.
    }
  }
}

function maintenanceInfo(operationName: string) {
  return { operationId: randomUUID(), operationName, startedAt: Date.now() };
}

function readRestoredRunToolActivity(
  { conversations, runs }: SessionMaintenanceServiceContext["data"],
  sessionId: string,
): AgentRememberOptions["restoredRunToolActivity"] {
  if (!runs) return;
  // Anchor to retained input rather than Run creation order. A queued input can
  // be promoted into an older Run, and transcript replacement removes the link.
  const latestInput = conversations.listMessages(sessionId).filter((message) => message.role === "user").at(-1);
  if (!latestInput?.inputId || !latestInput.runId) return;
  const run = runs.getRun(latestInput.runId);
  if (run?.sessionId !== sessionId) return;
  if (run.status === "failed" || run.status === "interrupted") {
    return { toolUses: [], toolResults: [] };
  }
  if (run.status !== "completed") return;

  const toolUses = conversations.listMessageParts(sessionId, { runId: run.id }).flatMap((part) => {
    if (
      part.type !== "tool" || part.status !== "completed" || part.isError || part.output == null ||
      !part.toolUseId || !part.toolName || !isCommittedModelPart(part)
    ) return [];
    const executionState = part.metadata.toolFeedbackVersion === 1 ? part.metadata.executionState : undefined;
    if (executionState !== undefined && executionState !== "completed") return [];
    return [{ id: part.toolUseId, name: part.toolName, input: part.input ?? {} }];
  });
  return { toolUses, toolResults: toolUses.map(({ id }) => ({ toolUseId: id, isError: false })) };
}

function transcriptToPersonalizationMessages(
  messages: SessionMessageRecord[],
  parts: SessionMessagePartRecord[],
): SessionMessageLike[] {
  const partsByMessage = new Map<string, SessionMessagePartRecord[]>();
  for (const part of parts) {
    const list = partsByMessage.get(part.messageId) ?? [];
    list.push(part);
    partsByMessage.set(part.messageId, list);
  }

  return [...messages]
    .sort((a, b) => a.seq - b.seq)
    .map((message) => {
      const content = (partsByMessage.get(message.id) ?? [])
        .sort((a, b) => a.seq - b.seq)
        .filter(isCommittedPublicTextPart)
        .map((part) => part.text)
        .filter(
          (text): text is string =>
            typeof text === "string" && text.trim().length > 0,
        )
        .join("\n");
      return {
        id: message.id,
        createdAt: message.createdAt,
        role: message.role,
        content,
      };
    })
    .filter((message) => message.content.length > 0);
}
import { randomUUID } from "node:crypto";
