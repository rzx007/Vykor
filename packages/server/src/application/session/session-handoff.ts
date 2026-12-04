import { randomUUID } from "node:crypto";
import type { ToolDefinition, ToolResult } from "@vykor/agent-contracts";
import { validateSessionUserInputItems } from "@vykor/domain-contracts/inputs";
import { isOrdinarySessionReadTarget, type ProjectRecord, type SessionMessagePartRecord, type SessionRecord } from "@vykor/domain-contracts/sessions";
import type { SessionStore } from "@vykor/services";
import { isRecord } from "../support.js";
import { patchSessionRuntimeMetadata } from "./configuration/runtime-configuration.js";
import type { RunAdmissionService } from "./execution/run-admission-service.js";
import type { CreateSessionCommand } from "./session-command-service.js";
import { SessionApplicationError } from "./session-application-error.js";
import type { SessionOperationRunner } from "./session-operation-runner.js";

const toolName = "SessionHandoff";
const maxTitle = 512;
type HandoffRequest = { title: string; instruction: string; location: "current" | "worktree" };
type HandoffIdentity = { sessionId: string; inputId: string };
type HandoffReceipt = HandoffIdentity & { runId: string };
type RunIdentity = HandoffIdentity & { runId: string };
type ResolveProject = () => ProjectRecord | undefined;
type PrepareTarget = (input: {
  id: string; fingerprint: string; location: HandoffRequest["location"]; project: ProjectRecord; assertCurrent(): void;
}, source: SessionRecord) => Promise<CreateSessionCommand>;

export class SessionHandoffDeleted extends Error {}

export class SessionHandoffService {
  private readonly permits = new Map<string, { identity: RunIdentity; project: ResolveProject; release(): void }>();
  private prepareTarget?: PrepareTarget;

  constructor(private readonly options: {
    store: Pick<SessionStore, "channels" | "conversations" | "runs" | "sessions" | "transaction">;
    operations: Pick<SessionOperationRunner, "run">;
    admission: Pick<RunAdmissionService, "persistQueuedPrompt" | "dispatchPersistedRun">;
  }) {}

  configurePreparation(prepare: PrepareTarget): void { this.prepareTarget = prepare; }

  bindSource(identity: RunIdentity, project: ResolveProject, signal?: AbortSignal): void {
    for (const [runId, permit] of this.permits) {
      // A cancelled queued Run never reaches the executor to consume its permit.
      const status = this.options.store.runs.getRun(runId)?.status;
      if (status !== "pending" && status !== "running") permit.release();
    }
    if (signal?.aborted || !this.source(identity.sessionId) || !project()) return;
    const lifetime = signal && AbortSignal.any([signal]);
    const release = () => {
      this.permits.delete(identity.runId);
      lifetime?.removeEventListener("abort", release);
    };
    this.permits.set(identity.runId, { identity, project, release });
    lifetime?.addEventListener("abort", release, { once: true });
  }

  tool(identity: RunIdentity): ToolDefinition | undefined {
    const permit = this.permits.get(identity.runId);
    if (!permit || permit.identity.sessionId !== identity.sessionId || permit.identity.inputId !== identity.inputId) return;
    permit.release();
    if (!this.source(identity.sessionId) || !permit.project() || !this.prepareTarget) return;
    return {
      name: toolName,
      description: "Create a new ordinary conversation in this project and submit its first task only when the user explicitly asks for a separate conversation in the current message. If which task to hand off is unclear, ask first. The first instruction must stand alone: include the objective and acceptance criteria, confirmed decisions and constraints, verified progress, next steps, and accessible material references. Leave out secrets and unrelated history. Use project by default, or worktree only on explicit request. A new worktree contains committed files from this project's checkout; if the task requires files or changes only in the source worktree, ask the user for accessible material first. After an error, use the original handoff card to retry; do not submit that same work again. A successful tool result confirms submission; use the target status to check progress.",
      inputSchema: {
        type: "object", additionalProperties: false, required: ["title", "instruction"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: maxTitle },
          instruction: { type: "string", minLength: 1 },
          location: { type: "string", enum: ["project", "worktree"], default: "project" },
        },
      },
      execution: { domain: "control_plane", supportedEnvironments: ["local", "wsl"] },
      execute: async (input, context) => {
        const scope = context.agent?.scope;
        const partId = context.toolCallId;
        if (!scope || scope.agentId !== identity.sessionId || scope.sessionId !== identity.sessionId ||
          scope.runId !== identity.runId || scope.inputId !== identity.inputId || !partId) return failure("交接只能由当前会话的本轮操作发起。", false);
        const assertCurrent = () => {
          scope.signal.throwIfAborted();
          context.abortSignal?.throwIfAborted();
          context.runAbortSignal?.throwIfAborted();
          const run = this.options.store.runs.getRun(identity.runId);
          if (run?.status !== "running" || run.sessionId !== identity.sessionId || run.inputId !== identity.inputId ||
            run.metadata.sessionHandoffAllowed !== true || run.metadata.recovery || run.metadata.recoveredAdmission)
            throw new SessionApplicationError(409, "原会话已经离开本轮执行。");
        };
        try {
          const result = await this.submit(identity.sessionId, partId, permit.project, assertCurrent, identity.runId, readRequest(input));
          return { content: [{ type: "text", text: `交接已保存到会话 ${result.sessionId}，首轮编号 ${result.runId}。` }], executionState: "completed" };
        } catch (error) {
          let unknown = true;
          try { unknown = !!readIdentity(this.part(identity.sessionId, partId)?.metadata.sessionHandoff)?.runId; } catch { /* 不确定是否已提交时保留原编号。 */ }
          return failure(error instanceof Error ? error.message : String(error), unknown);
        }
      },
    };
  }

  retry(sessionId: string, partId: string, project: ResolveProject, guard: () => void): Promise<HandoffReceipt> {
    return this.submit(sessionId, partId, project, guard);
  }

  private submit(sessionId: string, partId: string, resolveProject: ResolveProject, guard: () => void, sourceRunId?: string, request?: HandoffRequest): Promise<HandoffReceipt> {
    return this.options.operations.run(sessionId, async () => {
      const { store, admission } = this.options;
      guard();
      const source = this.source(sessionId);
      const project = resolveProject();
      if (!source || !project || source.projectId !== project.id)
        throw new SessionApplicationError(409, "来源会话或项目当前不能交接。");
      const part = this.part(sessionId, partId, sourceRunId);
      if (!part) throw new SessionApplicationError(404, "找不到对应的交接工具记录。");
      const existing = readIdentity(part.metadata.sessionHandoff);
      if (!existing && !request) throw new SessionApplicationError(404, "这次交接没有可重试的记录。");
      const identity = existing ?? { sessionId: `ordinary-${randomUUID()}`, inputId: randomUUID() };
      if (existing?.runId) {
        const target = store.sessions.get(identity.sessionId);
        if (!target) throw new SessionHandoffDeleted("原交接会话已不存在。");
        const run = store.runs.getRun(existing.runId);
        const input = store.conversations.getInput(identity.inputId);
        const origin = target.metadata.sessionHandoffSource;
        if (target.projectId !== project.id || target.parentId || !isRecord(origin) || origin.sessionId !== sessionId ||
          origin.inputId !== identity.inputId || run?.sessionId !== target.id || run.inputId !== identity.inputId || input?.sessionId !== target.id)
          throw new SessionApplicationError(409, "无法核对原交接的会话和首轮记录。");
        if (run.status === "pending" && target.status !== "closing" && target.status !== "archived")
          admission.dispatchPersistedRun(run.id);
        return { ...identity, runId: run.id };
      }

      const original = readRequest(part.input);
      if (request && (original.title !== request.title || original.instruction !== request.instruction || original.location !== request.location))
        throw new SessionApplicationError(409, "原交接指令已经变化。");
      if (!existing) this.writeReceipt(part, identity);
      if (!this.prepareTarget) throw new SessionApplicationError(409, "会话创建暂不可用。");
      const assertCurrent = () => {
        guard();
        const current = this.source(sessionId);
        const allowed = resolveProject();
        if (!current || current.createdAt !== source.createdAt || current.cwd !== source.cwd || current.projectId !== project.id ||
          JSON.stringify(current.metadata.runtime) !== JSON.stringify(source.metadata.runtime) || allowed?.path !== project.path ||
          !this.part(sessionId, partId, sourceRunId))
          throw new SessionApplicationError(409, "来源会话、项目或交接记录已变化。");
      };
      const target = await this.prepareTarget({
        id: identity.sessionId, fingerprint: `session-handoff:${sessionId}:${partId}`, location: original.location, project, assertCurrent,
      }, source);
      assertCurrent();
      const receipt = store.transaction(() => {
        store.sessions.create({ ...target, title: original.title, metadata: patchSessionRuntimeMetadata({ ...target.metadata,
          sessionHandoffSource: { sessionId, inputId: identity.inputId },
        }, { model: target.model }) });
        const { run } = admission.persistQueuedPrompt(identity.sessionId, {
          id: identity.inputId, delivery: "queue", items: [{ type: "text", text: original.instruction }],
          runMetadata: { ordinarySessionPrompt: true },
        });
        const result = { ...identity, runId: run.id };
        this.writeReceipt(part, result);
        return result;
      });
      admission.dispatchPersistedRun(receipt.runId);
      return receipt;
    });
  }

  private source(sessionId: string): SessionRecord | undefined {
    const { store } = this.options;
    const session = store.sessions.get(sessionId);
    if (!session?.projectId || !isOrdinarySessionReadTarget(session) || session.status === "archived" || session.status === "closing" ||
      session.metadata.childId !== undefined || session.metadata.origin === "child_session" || session.metadata.scheduledTask !== undefined ||
      session.metadata.source === "channel" || session.metadata.externalConversation !== undefined || store.channels.hasConversationSession(sessionId)) return;
    return session;
  }

  private part(sessionId: string, partId: string, sourceRunId?: string): SessionMessagePartRecord | undefined {
    const { conversations } = this.options.store;
    const part = conversations.listMessageParts(sessionId).find(candidate => candidate.id === partId);
    if (!part || part.type !== "tool" || part.toolName !== toolName || part.toolUseId !== partId || part.metadata.superseded === true) return;
    return conversations.listMessages(sessionId).some(message =>
      message.id === part.messageId && message.role === "assistant" && message.runId && (!sourceRunId || message.runId === sourceRunId)) ? part : undefined;
  }

  private writeReceipt(part: SessionMessagePartRecord, receipt: HandoffIdentity | HandoffReceipt): void {
    this.options.store.conversations.upsertMessagePart({ id: part.id, sessionId: part.sessionId, messageId: part.messageId,
      type: "tool", metadata: { sessionHandoff: receipt } });
  }
}

function readIdentity(value: unknown): (HandoffIdentity & { runId?: string }) | undefined {
  if (!isRecord(value) || typeof value.sessionId !== "string" || typeof value.inputId !== "string" ||
    (value.runId !== undefined && typeof value.runId !== "string")) return;
  return { sessionId: value.sessionId, inputId: value.inputId, ...(value.runId ? { runId: value.runId } : {}) };
}

function readRequest(value: unknown): HandoffRequest {
  if (!isRecord(value) || Object.keys(value).some(key => !["title", "instruction", "location"].includes(key)) ||
    typeof value.title !== "string" || !value.title.trim() || value.title.length > maxTitle ||
    typeof value.instruction !== "string" || !value.instruction.trim() ||
    (value.location !== undefined && value.location !== "project" && value.location !== "worktree"))
    throw new SessionApplicationError(400, "交接需要有效的标题和首条指令，工作位置为项目检出目录或独立工作副本。");
  validateSessionUserInputItems([{ type: "text", text: value.instruction }]);
  return { title: value.title.trim(), instruction: value.instruction, location: value.location === "worktree" ? "worktree" : "current" };
}

function failure(message: string, unknown: boolean): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }],
    executionState: unknown ? "unknown" : "not_started", failureKind: unknown ? "unknown_outcome" : "precondition" };
}
