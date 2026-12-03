import { randomUUID } from "node:crypto";
import { withoutGeneratedImageOutput } from "@vykor/domain-contracts/sessions";
import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";

import { type AdmitPromptInput, type AdmitPromptWithRunInput, type ReplaceTranscriptInput } from "./commands.js";
import { type AttachmentAssetRecord, type AttachmentLimits, type SessionInputAttachmentRecord, parseAttachmentLimits } from "@vykor/domain-contracts/attachments";
import { type CreateSessionInput } from "../sessions/commands.js";
import { type ListPermissionRequestsOptions } from "../permissions/commands.js";
import { type PermissionRequestRecord, type SessionInputRecord, type SessionMessagePartRecord, type SessionMessageRecord, type SessionRecord, type SessionRunRecord, settleSessionToolMetadata } from "@vykor/domain-contracts/sessions";
import { type SessionStateSnapshot } from "./query-models.js";
import { type SessionUserInputItem, normalizeSessionUserInputItems, ORDINARY_PROMPT_ID_PATTERN, sessionUserInputText } from "@vykor/domain-contracts/inputs";
import { DEFAULT_ATTACHMENT_LIMITS } from "../attachments/attachment-policy.js";

import type { StorageContext } from "../database/storage-context.js";
import type { ConversationRepository } from "./conversation-repository.js";
import { deleteSessionTree, forkSessionWithHistory } from "./conversation-tree-operations.js";
import type { SessionRepository } from "../sessions/session-repository.js";
import type { RunRepository } from "../runs/run-repository.js";
import { AttachmentError } from "../attachments/attachment-errors.js";
import {
  assertMutableSession,
  assertMessage,
  assertSession,
  clone,
  isTerminalAttemptStatus,
  maxSeq,
  now,
} from "../session-runtime/persistence/store-state.js";
import {
  normalizePromptAttachments,
  promptAttachmentFingerprint,
  uniqueReferencedBytes,
} from "../attachments/prompt-attachments.js";
import { formatSessionTitle, isPlaceholderSessionTitle } from "../sessions/title.js";
import { ordinaryPromptReceipts } from "../session-runtime/schema.js";

type OrdinaryAdmission = { fingerprint: string; runId?: string };

export type AdmitPromptTransactionInput = Omit<AdmitPromptInput, "content" | "items"> & {
  content?: string;
  items?: readonly SessionUserInputItem[];
};

export interface ConversationTransactionTestHooks {
  afterInputWrite?: () => void;
  duringAttachmentReference?: (index: number) => void;
  afterTitleUpdate?: () => void;
  afterEventAllocation?: () => void;
  beforeRunCreation?: () => void;
  afterTranscriptReplacement?: () => void;
  afterForkSessionCreated?: () => void;
  afterForkInputsCopied?: () => void;
  afterForkMessagesCopied?: () => void;
  afterForkPartsCopied?: () => void;
  duringDeleteMemory?: () => void;
  afterDeleteMemory?: () => void;
  afterRecoveryMutation?: () => void;
}

export interface ConversationTransactionsOptions {
  listPluginApps?(sessionId: string): import("@vykor/domain-contracts/plugin-apps").PluginAppRecord[];
  storage: StorageContext;
  conversations: ConversationRepository;
  sessions?: SessionRepository;
  runs?: RunRepository;
  permissions?: {
    list(options?: ListPermissionRequestsOptions): PermissionRequestRecord[];
  };
  attachments?: {
    getAttachment?(id: string, options?: { includeDeleted?: boolean }): AttachmentAssetRecord | undefined;
    get?(id: string, options?: { includeDeleted?: boolean }): AttachmentAssetRecord | undefined;
  };
  getAttachment?: (id: string, options?: { includeDeleted?: boolean }) => AttachmentAssetRecord | undefined;
  attachmentLimits?: AttachmentLimits;
  save?: () => void;
  notifySessionTask?: (taskId: string) => void;
  recordAttachmentSource?: (assetId: string, sessionId: string) => void;
  testHooks?: ConversationTransactionTestHooks;
}

function metadataWithoutTrace(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const { traceId: _traceId, ...stable } = metadata;
  return stable;
}

function normalizeInputItems(
  input: AdmitPromptTransactionInput,
): SessionUserInputItem[] {
  if (input.items !== undefined)
    return normalizeSessionUserInputItems(input.items);
  return normalizeSessionUserInputItems(
    input.content === undefined ? [] : [{ type: "text", text: input.content }],
  );
}

export class ConversationTransactions {
  private readonly storage: StorageContext;
  private readonly conversations: ConversationRepository;
  private readonly sessions?: SessionRepository;
  private readonly runs?: RunRepository;
  private readonly options: ConversationTransactionsOptions;
  private readonly attachmentLimits: AttachmentLimits;
  private readonly saveChanges?: () => void;
  private testHooks?: ConversationTransactionTestHooks;

  constructor(options: ConversationTransactionsOptions) {
    this.options = options;
    this.storage = options.storage;
    this.conversations = options.conversations;
    this.sessions = options.sessions;
    this.runs = options.runs;
    this.saveChanges = options.save;
    this.testHooks = options.testHooks;
    this.attachmentLimits = parseAttachmentLimits({
      ...DEFAULT_ATTACHMENT_LIMITS,
      ...options.attachmentLimits,
    });
  }

  setTestHooks(hooks?: ConversationTransactionTestHooks): void {
    this.testHooks = hooks;
  }

  private getAttachment(
    id: string,
    options: { includeDeleted?: boolean } = {},
  ): AttachmentAssetRecord | undefined {
    if (this.options.getAttachment) {
      return this.options.getAttachment(id, options);
    }
    if (this.options.attachments) {
      if (typeof this.options.attachments.getAttachment === "function") {
        return this.options.attachments.getAttachment(id, options);
      }
      if (typeof this.options.attachments.get === "function") {
        return this.options.attachments.get(id, options);
      }
    }
    return undefined;
  }

  getOrdinaryPromptReceipt(inputId: string) {
    return this.storage.database.orm.select().from(ordinaryPromptReceipts)
      .where(eq(ordinaryPromptReceipts.inputId, inputId)).get();
  }

  admitPrompt(
    input: AdmitPromptTransactionInput,
    options: { attachmentLimits?: Partial<AttachmentLimits>; ordinaryAdmission?: OrdinaryAdmission } = {},
  ): SessionInputRecord {
    return this.storage.atomic(() => {
      const attachmentLimits = options.attachmentLimits
        ? parseAttachmentLimits({
            ...this.attachmentLimits,
            ...options.attachmentLimits,
          })
        : this.attachmentLimits;
      const session = assertSession(this.storage.state, input.sessionId);
      assertMutableSession(session);
      const items = normalizeInputItems(input);
      const content = sessionUserInputText(items);
      const normalized = normalizePromptAttachments(input.attachments);
      if (
        content.trim().length === 0 &&
        normalized.length === 0 &&
        !items.some((item) => item.type !== "text")
      ) {
        throw new AttachmentError(
          "prompt_content_required",
          "Prompt text and attachments cannot both be empty",
        );
      }
      if (normalized.length > attachmentLimits.maxFilesPerPrompt) {
        throw new AttachmentError(
          "attachment_count_exceeded",
          `Prompt references ${normalized.length} files; limit is ${attachmentLimits.maxFilesPerPrompt}`,
        );
      }

      const id = input.id ?? randomUUID();
      if (ORDINARY_PROMPT_ID_PATTERN.test(id) !== Boolean(options.ordinaryAdmission))
        throw new AttachmentError("prompt_id_conflict", "Input ID is reserved for ordinary prompt admission");
      const delivery =
        normalized.length > 0 && input.delivery === "steer"
          ? "queue"
          : (input.delivery ?? "queue");
      const metadata = input.metadata ?? {};
      const existing = this.storage.state.inputs[id];
      if (existing) {
        if (options.ordinaryAdmission)
          throw new AttachmentError("prompt_id_conflict", "Input ID already exists without a matching admission receipt");
        const existingRequested = existing.attachments.map((reference) => ({
          assetId: reference.assetId,
          intent: reference.intent,
          ...(typeof reference.metadata.requestedDisplayName === "string"
            ? { displayName: reference.metadata.requestedDisplayName }
            : {}),
        }));
        const same =
          existing.sessionId === input.sessionId &&
          isDeepStrictEqual(existing.items, items) &&
          existing.delivery === delivery &&
          isDeepStrictEqual(
            metadataWithoutTrace(existing.metadata),
            metadataWithoutTrace(metadata),
          ) &&
          promptAttachmentFingerprint(existingRequested) ===
            promptAttachmentFingerprint(normalized);
        if (!same) {
          throw new AttachmentError(
            "prompt_id_conflict",
            `Input ${id} already exists with different content`,
          );
        }
        return clone(existing);
      }

      const assets = normalized.map((reference) => {
        const asset = this.getAttachment(reference.assetId, {
          includeDeleted: true,
        });
        if (!asset || asset.status === "deleted") {
          throw new AttachmentError(
            "attachment_not_found",
            `Attachment ${reference.assetId} was not found`,
          );
        }
        if (
          asset.status !== "ready" ||
          asset.sizeBytes === undefined ||
          asset.mediaType === undefined
        ) {
          throw new AttachmentError(
            "attachment_not_ready",
            `Attachment ${reference.assetId} is ${asset.status}`,
          );
        }
        if (asset.sizeBytes > attachmentLimits.maxBytesPerFile) {
          throw new AttachmentError(
            "attachment_too_large",
            `Attachment ${reference.assetId} exceeds the per-file limit`,
          );
        }
        return { reference, asset };
      });
      const promptBytes = assets.reduce(
        (total, entry) => total + entry.asset.sizeBytes!,
        0,
      );
      if (promptBytes > attachmentLimits.maxBytesPerPrompt) {
        throw new AttachmentError(
          "attachment_prompt_size_exceeded",
          `Prompt attachments use ${promptBytes} bytes; limit is ${attachmentLimits.maxBytesPerPrompt}`,
        );
      }
      const sessionBytes = uniqueReferencedBytes(
        Object.values(this.storage.state.inputAttachments).filter(
          (reference) => reference.sessionId === input.sessionId,
        ),
        assets.map(({ asset }) => ({
          assetId: asset.id,
          sizeBytes: asset.sizeBytes!,
        })),
      );
      if (sessionBytes > attachmentLimits.maxSessionReferencedBytes) {
        throw new AttachmentError(
          "attachment_session_size_exceeded",
          `Session attachments use ${sessionBytes} bytes; limit is ${attachmentLimits.maxSessionReferencedBytes}`,
        );
      }

      for (const { asset } of assets) this.options.recordAttachmentSource?.(asset.id, session.id);

      const timestamp = now();
      const seq = maxSeq(this.storage.state.inputs, input.sessionId) + 1;
      const attachments: SessionInputAttachmentRecord[] = assets.map(
        ({ reference, asset }, attachmentSeq) => ({
          id: randomUUID(),
          sessionId: input.sessionId,
          inputId: id,
          assetId: asset.id,
          seq: attachmentSeq,
          intent: reference.intent,
          displayName: reference.displayName ?? asset.displayName,
          mediaType: asset.mediaType!,
          sizeBytes: asset.sizeBytes!,
          metadata:
            reference.displayName === undefined
              ? {}
              : { requestedDisplayName: reference.displayName },
          createdAt: timestamp,
        }),
      );
      const row: SessionInputRecord = {
        id,
        sessionId: input.sessionId,
        seq,
        delivery,
        items,
        content,
        attachments,
        metadata,
        createdAt: timestamp,
      };
      this.storage.rollback?.capture(this.storage.state.inputs, id);
      this.storage.state.inputs[id] = row;
      this.storage.mutations.inputs.add(id);
      if (options.ordinaryAdmission) {
        const { fingerprint, runId } = options.ordinaryAdmission;
        this.storage.database.orm.insert(ordinaryPromptReceipts)
          .values({ inputId: id, sessionId: session.id, fingerprint, runId }).run();
      }
      this.testHooks?.afterInputWrite?.();

      for (let i = 0; i < attachments.length; i++) {
        this.testHooks?.duringAttachmentReference?.(i);
        const reference = attachments[i]!;
        this.storage.rollback?.capture(this.storage.state.inputAttachments, reference.id);
        this.storage.state.inputAttachments[reference.id] = reference;
        this.storage.mutations.inputAttachments.add(reference.id);
      }

      this.storage.rollback?.capture(this.storage.state.sessions, session.id);
      session.updatedAt = timestamp;
      // Only an explicit capability/Skill reference changes the session's
      // selection. Inherited turns and goal continuations keep their own Run
      // identity without overwriting a newer selection. The host validates it.
      if (typeof metadata.pluginId === "string" && items.some(item =>
        item.type === "capability" || item.type === "skill"
      )) {
        session.metadata = { ...session.metadata, activePluginId: metadata.pluginId };
      }
      if (seq === 1 && isPlaceholderSessionTitle(session.title)) {
        const title = formatSessionTitle(content);
        if (title) session.title = title;
      }
      this.storage.mutations.sessions.add(input.sessionId);
      this.testHooks?.afterTitleUpdate?.();

      this.conversations.appendEventInMemory({
        type: "session.input.admitted",
        sessionId: input.sessionId,
        payload: { input: row },
      });
      this.testHooks?.afterEventAllocation?.();

      this.saveChanges?.();
      return clone(row);
    });
  }

  private requireRuns(): RunRepository {
    if (!this.runs) {
      throw new Error("RunRepository is required for run transactions");
    }
    return this.runs;
  }

  admitPromptWithRun(
    input: AdmitPromptWithRunInput,
    options: { attachmentLimits?: Partial<AttachmentLimits>; ordinaryAdmission?: OrdinaryAdmission } = {},
  ): {
    input: SessionInputRecord;
    run: SessionRunRecord;
  } {
    if (input.prompt.delivery === "steer") {
      throw new Error(
        "Steered prompts cannot create their owning run during admission",
      );
    }
    return this.storage.atomic(() => {
      const admitted = this.admitPrompt(
        {
          ...input.prompt,
          delivery: "queue",
        },
        options,
      );
      const runs = this.requireRuns();
      const existingRun = runs.findOwningRunByInput(admitted.id);
      if (existingRun) return { input: admitted, run: existingRun };
      this.testHooks?.beforeRunCreation?.();
      const run = runs.createRun({
        id: options.ordinaryAdmission?.runId ?? input.run?.id,
        sessionId: admitted.sessionId,
        inputId: admitted.id,
        metadata: input.run?.metadata,
      });
      return { input: admitted, run };
    });
  }

  createReplayRun(
    inputId: string,
    input: { id?: string; metadata?: Record<string, unknown> } = {},
  ): SessionRunRecord {
    return this.storage.atomic(() => {
      const sourceInput = this.storage.state.inputs[inputId];
      if (!sourceInput) throw new Error(`Session input not found: ${inputId}`);
      if (input.id) {
        const existing = this.storage.state.runs[input.id];
        if (existing) {
          if (
            existing.sessionId !== sourceInput.sessionId ||
            existing.inputId !== sourceInput.id
          ) {
            throw new Error(`Replay run id is already used: ${input.id}`);
          }
          return clone(existing);
        }
      }
      return this.requireRuns().createRun({
        id: input.id,
        sessionId: sourceInput.sessionId,
        inputId: sourceInput.id,
        metadata: input.metadata,
      });
    });
  }

  private requireSessions(): SessionRepository {
    if (!this.sessions) {
      throw new Error("SessionRepository is required for session transactions");
    }
    return this.sessions;
  }

  private requirePermissions(): NonNullable<ConversationTransactionsOptions["permissions"]> {
    if (!this.options.permissions) {
      throw new Error("Permission query collaborator is required for session snapshots");
    }
    return this.options.permissions;
  }

  replaceTranscript(input: ReplaceTranscriptInput): {
    messages: SessionMessageRecord[];
    parts: SessionMessagePartRecord[];
  } {
    return this.storage.atomic(() => {
      const session = assertSession(this.storage.state, input.sessionId);
      const timestamp = now();

      for (const [id, message] of Object.entries(this.storage.state.messages)) {
        if (message.sessionId !== input.sessionId) continue;
        this.storage.rollback?.capture(this.storage.state.messages, id);
        delete this.storage.state.messages[id];
        this.storage.mutations.messages.delete(id);
        this.storage.mutations.deletedMessages.add(id);
      }
      for (const [id, part] of Object.entries(this.storage.state.parts)) {
        if (part.sessionId !== input.sessionId) continue;
        this.storage.rollback?.capture(this.storage.state.parts, id);
        delete this.storage.state.parts[id];
        this.storage.mutations.parts.delete(id);
        this.storage.mutations.deletedParts.add(id);
        this.storage.deltaCheckpoint.delete(id);
      }

      const messages: SessionMessageRecord[] = [];
      const parts: SessionMessagePartRecord[] = [];
      let messageSeq = 0;
      let partSeq = 0;
      for (const row of input.messages) {
        const messageId = randomUUID();
        const message: SessionMessageRecord = {
          id: messageId,
          sessionId: input.sessionId,
          seq: ++messageSeq,
          role: row.role,
          metadata: withoutHostPluginMetadata(row.metadata ?? {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        this.storage.rollback?.capture(this.storage.state.messages, messageId);
        this.storage.state.messages[messageId] = message;
        this.storage.mutations.messages.add(messageId);
        messages.push(message);

        for (const partInput of row.parts) {
          const partId = randomUUID();
          const { pluginUi: _pluginUi, uiAction: _uiAction, pluginUiSubmission: _pluginUiSubmission, pluginAppAction: _pluginAppAction, pluginAppSubmission: _pluginAppSubmission, pluginAppSource: _pluginAppSource, ...importedMetadata } = partInput.metadata ?? {};
          const part: SessionMessagePartRecord = {
            id: partId,
            sessionId: input.sessionId,
            messageId,
            seq: ++partSeq,
            type: partInput.type,
            status: partInput.status ?? "completed",
            ...(partInput.text !== undefined ? { text: partInput.text } : {}),
            ...(partInput.toolUseId !== undefined ? { toolUseId: partInput.toolUseId } : {}),
            ...(partInput.toolName !== undefined ? { toolName: partInput.toolName } : {}),
            ...(partInput.input !== undefined ? { input: partInput.input } : {}),
            ...(partInput.output !== undefined ? { output: partInput.output } : {}),
            ...(partInput.isError !== undefined ? { isError: partInput.isError } : {}),
            ...(partInput.assetId !== undefined ? { assetId: partInput.assetId } : {}),
            ...(partInput.intent !== undefined ? { intent: partInput.intent } : {}),
            ...(partInput.displayName !== undefined ? { displayName: partInput.displayName } : {}),
            ...(partInput.mediaType !== undefined ? { mediaType: partInput.mediaType } : {}),
            ...(partInput.sizeBytes !== undefined ? { sizeBytes: partInput.sizeBytes } : {}),
            ...(partInput.kind !== undefined ? { kind: partInput.kind } : {}),
            ...(partInput.representationId !== undefined ? { representationId: partInput.representationId } : {}),
            ...(partInput.processor !== undefined ? { processor: partInput.processor } : {}),
            ...(partInput.transformationError !== undefined ? { transformationError: partInput.transformationError } : {}),
            metadata: importedMetadata,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          if (part.assetId) this.options.recordAttachmentSource?.(part.assetId, input.sessionId);
          this.storage.rollback?.capture(this.storage.state.parts, partId);
          this.storage.state.parts[partId] = part;
          this.storage.mutations.parts.add(partId);
          parts.push(part);
        }
      }

      this.storage.rollback?.capture(this.storage.state.sessions, session.id);
      session.updatedAt = timestamp;
      this.storage.mutations.sessions.add(input.sessionId);
      this.conversations.appendEventInMemory({
        type: "session.transcript.replaced",
        sessionId: input.sessionId,
        payload: { messages: clone(messages), parts: clone(parts.map(withoutGeneratedImageOutput)) },
      });
      this.testHooks?.afterTranscriptReplacement?.();
      this.saveChanges?.();
      return { messages: clone(messages), parts: clone(parts) };
    });
  }

  replaceTranscriptAndAdmitPrompt(input: {
    transcript: ReplaceTranscriptInput;
    admission: AdmitPromptWithRunInput;
    createRun: boolean;
  }): {
    transcript: { messages: SessionMessageRecord[]; parts: SessionMessagePartRecord[] };
    input: SessionInputRecord;
    run?: SessionRunRecord;
  } {
    return this.storage.atomic(() => {
      const transcript = this.replaceTranscript(input.transcript);
      const admitted = input.createRun
        ? this.admitPromptWithRun(input.admission)
        : { input: this.admitPrompt(input.admission.prompt) };
      return { transcript, ...admitted };
    });
  }

  replaceLatestPromptWithAdmission(input: {
    sessionId: string;
    sourceMessageId: string;
    admission: AdmitPromptWithRunInput;
    createRun: boolean;
  }): {
    transcript: { messages: SessionMessageRecord[]; parts: SessionMessagePartRecord[] };
    input: SessionInputRecord;
    run?: SessionRunRecord;
  } {
    return this.storage.atomic(() => {
      const session = assertSession(this.storage.state, input.sessionId);
      const sourceMessage = assertMessage(this.storage.state, input.sourceMessageId);
      if (sourceMessage.sessionId !== input.sessionId || sourceMessage.role !== "user") {
        throw new Error("The edit source must be a user message in the session");
      }
      const sourceInput = sourceMessage.inputId
        ? this.storage.state.inputs[sourceMessage.inputId]
        : undefined;
      if (!sourceInput || sourceInput.sessionId !== input.sessionId) {
        throw new Error("The edit source input is unavailable");
      }

      const removedMessages = Object.values(this.storage.state.messages).filter(
        (message) => message.sessionId === input.sessionId && message.seq >= sourceMessage.seq,
      );
      const removedMessageIds = new Set(removedMessages.map(({ id }) => id));
      const removedInputs = Object.values(this.storage.state.inputs).filter(
        (candidate) => candidate.sessionId === input.sessionId && candidate.seq >= sourceInput.seq,
      );
      const removedInputIds = new Set(removedInputs.map(({ id }) => id));
      const removedRuns = Object.values(this.storage.state.runs).filter(
        (run) => run.sessionId === input.sessionId &&
          (removedInputIds.has(run.inputId ?? "") || removedMessages.some((message) => message.runId === run.id)),
      );
      const removedRunIds = new Set(removedRuns.map(({ id }) => id));

      for (const [id, part] of Object.entries(this.storage.state.parts)) {
        if (!removedMessageIds.has(part.messageId)) continue;
        this.storage.rollback?.capture(this.storage.state.parts, id);
        delete this.storage.state.parts[id];
        this.storage.mutations.parts.delete(id);
        this.storage.mutations.deletedParts.add(id);
        this.storage.deltaCheckpoint.delete(id);
      }
      for (const message of removedMessages) {
        this.storage.rollback?.capture(this.storage.state.messages, message.id);
        delete this.storage.state.messages[message.id];
        this.storage.mutations.messages.delete(message.id);
        this.storage.mutations.deletedMessages.add(message.id);
      }
      for (const [id, reference] of Object.entries(this.storage.state.inputAttachments)) {
        if (!removedInputIds.has(reference.inputId)) continue;
        this.storage.rollback?.capture(this.storage.state.inputAttachments, id);
        delete this.storage.state.inputAttachments[id];
        this.storage.mutations.inputAttachments.delete(id);
        this.storage.mutations.deletedInputAttachments.add(id);
      }
      for (const [id, attempt] of Object.entries(this.storage.state.attempts)) {
        if (!removedRunIds.has(attempt.runId)) continue;
        this.storage.rollback?.capture(this.storage.state.attempts, id);
        delete this.storage.state.attempts[id];
        this.storage.mutations.attempts.delete(id);
        this.storage.mutations.deletedAttempts.add(id);
      }
      for (const run of removedRuns) {
        this.storage.rollback?.capture(this.storage.state.runs, run.id);
        delete this.storage.state.runs[run.id];
        this.storage.mutations.runs.delete(run.id);
        this.storage.mutations.deletedRuns.add(run.id);
      }
      for (const candidate of removedInputs) {
        this.storage.rollback?.capture(this.storage.state.inputs, candidate.id);
        delete this.storage.state.inputs[candidate.id];
        this.storage.mutations.inputs.delete(candidate.id);
        this.storage.mutations.deletedInputs.add(candidate.id);
      }
      this.refreshSessionStatus(session);

      const transcript = {
        messages: this.conversations.listMessages(input.sessionId),
        parts: this.conversations.listMessageParts(input.sessionId),
      };
      this.conversations.appendEventInMemory({
        type: "session.transcript.replaced",
        sessionId: input.sessionId,
        payload: { messages: transcript.messages, parts: transcript.parts.map(withoutGeneratedImageOutput) },
      });
      const admitted = input.createRun
        ? this.admitPromptWithRun(input.admission)
        : { input: this.admitPrompt(input.admission.prompt) };
      return { transcript, ...admitted };
    });
  }

  private refreshSessionStatus(session: SessionRecord): void {
    if (session.status === "archived" || session.status === "closing") return;
    const hasActiveRun = Object.values(this.storage.state.runs).some(
      (run) => run.sessionId === session.id && (run.status === "pending" || run.status === "running"),
    );
    this.storage.rollback?.capture(this.storage.state.sessions, session.id);
    session.status = hasActiveRun ? "running" : "idle";
  }

  forkSessionWithHistory(input: {
    sourceSessionId: string;
    beforeMessageId?: string;
    afterMessageId?: string;
    session: CreateSessionInput;
  }): SessionRecord {
    return forkSessionWithHistory(input, {
      storage: this.storage,
      conversations: this.conversations,
      testHooks: this.testHooks,
      requireSessions: () => this.requireSessions(),
      admitPrompt: (prompt) => this.admitPrompt(prompt),
    });
  }

  deleteSessionTree(sessionId: string): string[] {
    return deleteSessionTree(sessionId, {
      storage: this.storage,
      conversations: this.conversations,
      testHooks: this.testHooks,
    });
  }


  private notifyTaskAfterCommit(taskId: string): void {
    const notify = this.options.notifySessionTask;
    if (!notify) return;
    if (this.storage.deferUntilCommit) this.storage.deferUntilCommit(() => notify(taskId));
    else notify(taskId);
  }

  settleActiveRunAttempts(runId: string, status: "completed" | "failed" | "cancelled", error?: string): number {
    return this.storage.atomic(() => {
      const active = Object.values(this.storage.state.attempts).filter(
        (attempt) => attempt.runId === runId && !isTerminalAttemptStatus(attempt.status),
      );
      for (const attempt of active) {
        this.requireRuns().updateRunAttempt(attempt.id, {
          status,
          ...(error ? { error, errorKind: status === "cancelled" ? "interrupted" : "provider" } : {}),
        });
        this.testHooks?.afterRecoveryMutation?.();
      }
      return active.length;
    });
  }

  interruptActiveSessionTasks(reason = "Daemon restarted before the task completed"): number {
    return this.storage.atomic(() => {
      const active = Object.values(this.storage.state.tasks).filter(
        (task) => task.status === "pending" || task.status === "running",
      );
      for (const task of active) {
        this.requireRuns().updateSessionTask(task.id, { status: "interrupted", error: reason });
        this.notifyTaskAfterCommit(task.id);
        this.testHooks?.afterRecoveryMutation?.();
      }
      return active.length;
    });
  }

  /** Persist the model actually used by a request without adding a UI divider. */
  recordAppliedRequestConfiguration(input: { sessionId: string; model: string }): boolean {
    const sessions = this.requireSessions();
    const session = sessions.get(input.sessionId);
    if (!session) return false;
    const previous = typeof session.metadata.appliedRequestModel === "string"
      ? session.metadata.appliedRequestModel : undefined;
    if (previous === input.model) return false;
    this.storage.atomic(() => {
      sessions.update(session.id, {
        metadata: { ...session.metadata, appliedRequestModel: input.model },
      });
    });
    return true;
  }

  interruptActiveRuns(reason = "Daemon restarted before the run completed"): number {
    return this.storage.atomic(() => {
      const active = Object.values(this.storage.state.runs).filter(
        (run) => run.status === "pending" || run.status === "running",
      );
      for (const run of active) {
        const messageIds = new Set(Object.values(this.storage.state.messages)
          .filter((message) => message.runId === run.id).map(({ id }) => id));
        for (const part of Object.values(this.storage.state.parts)) {
          if (!messageIds.has(part.messageId) || part.status !== "running") continue;
          this.conversations.upsertMessagePart({
            id: part.id, sessionId: part.sessionId, messageId: part.messageId, type: part.type,
            status: part.type === "tool" ? "failed" : "interrupted",
            ...(part.type === "tool" ? { metadata: {
              ...settleSessionToolMetadata(part.metadata),
              toolCallId: part.toolUseId ?? part.id,
              toolAttemptId: typeof part.metadata.toolAttemptId === "string"
                ? part.metadata.toolAttemptId : `tool_attempt_${part.toolUseId ?? part.id}_1`,
            } } : {}),
          });
        }
        this.settleActiveRunAttempts(run.id, "cancelled", reason);
        this.requireRuns().updateRun(run.id, { status: "interrupted", error: reason, metadata: {
          toolGeneration: [],
          ...(run.metadata.promotion && typeof run.metadata.promotion === "object" &&
              "kind" in run.metadata.promotion && run.metadata.promotion.kind === "steering"
            ? { promotion: { ...run.metadata.promotion, kind: "failed" } } : {}),
        } });
        this.testHooks?.afterRecoveryMutation?.();
      }
      return active.length;
    });
  }

  terminalizeUnownedInputs(reason = "Daemon restarted before the input was assigned to a run"): number {
    return this.storage.atomic(() => {
      const runs = this.requireRuns();
      const unowned = Object.values(this.storage.state.inputs).filter((input) => {
        const session = this.storage.state.sessions[input.sessionId];
        if (!session || session.status === "archived" || session.status === "closing" || runs.findRunByInput(input.id)) return false;
        const targetId = input.metadata.steerTargetRunId;
        if (typeof targetId !== "string") return true;
        const target = runs.getRun(targetId);
        const applied = target?.metadata.appliedInputState as { inputIds?: string[] } | undefined;
        return target?.sessionId !== input.sessionId || !applied?.inputIds?.includes(input.id);
      });
      for (const input of unowned) {
        const traceId = typeof input.metadata.traceId === "string" ? input.metadata.traceId : undefined;
        const run = runs.createRun({
          sessionId: input.sessionId, inputId: input.id,
          metadata: {
            ...(traceId ? { traceId } : {}),
            recovery: { kind: "orphan_input", inputId: input.id, delivery: input.delivery, reason },
          },
        });
        runs.updateRun(run.id, { status: "interrupted", error: reason });
        this.testHooks?.afterRecoveryMutation?.();
      }
      return unowned.length;
    });
  }

  finalizeClosingSessions(): number {
    return this.storage.atomic(() => {
      const closing = Object.values(this.storage.state.sessions).filter(({ status }) => status === "closing");
      for (const session of closing) {
        const hasActiveRun = Object.values(this.storage.state.runs).some(
          (run) => run.sessionId === session.id && (run.status === "pending" || run.status === "running"),
        );
        if (!hasActiveRun) this.requireSessions().archive(session.id);
        this.testHooks?.afterRecoveryMutation?.();
      }
      return closing.length;
    });
  }

  getSessionState(sessionId: string): SessionStateSnapshot {
    const session = this.requireSessions().get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const runs = this.requireRuns().listRuns(sessionId);
    return clone({
      cursor: this.conversations.latestEventSeq(),
      ...(this.options.listPluginApps ? { pluginApps: this.options.listPluginApps(sessionId) } : {}),
      session,
      inputs: this.conversations.listInputs(sessionId),
      messages: this.conversations.listMessages(sessionId),
      parts: this.conversations.listMessageParts(sessionId),
      runs,
      attempts: runs.flatMap((run) => this.requireRuns().listRunAttempts(run.id))
        .sort((left, right) => left.createdAt - right.createdAt || left.sequence - right.sequence),
      tasks: this.requireRuns().listSessionTasks(sessionId),
      permissions: this.requirePermissions().list({ sessionId }),
    });
  }
}
import { withoutHostPluginMetadata } from "@vykor/domain-contracts/inputs";
