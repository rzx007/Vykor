import { randomUUID } from "node:crypto";

import type { AppendEventInput, CreateMessageInput, ListEventsOptions, ListMessagePartsOptions, ListMessagesOptions, UpsertMessagePartInput } from "./commands.js";
import { readModelGenerationMetadata, withoutGeneratedImageOutput } from "@vykor/domain-contracts/sessions";
import type { SessionEventRecord, SessionInputRecord, SessionMessagePartRecord, SessionMessageRecord } from "@vykor/domain-contracts/sessions";
import type { SessionInputAttachmentRecord } from "@vykor/domain-contracts/attachments";

import { atomicWrite } from "../database/transactions/atomic-write.js";
import { readSessionEvents, type SessionEventSelection } from "../database/persistence/session-event-reader.js";
import type { StorageContext } from "../database/storage-context.js";
import {
  type DurableEventRegistry,
  defaultDurableEventRegistry,
} from "../session-runtime/events/event-registry.js";
import {
  assertMessage,
  assertSession,
  clone,
  maxSeq,
  now,
} from "../session-runtime/persistence/store-state.js";

export interface ConversationRepositoryOptions {
  storage: StorageContext;
  eventRegistry?: DurableEventRegistry;
  save?: () => void;
  recordAttachmentSource?: (assetId: string, sessionId: string) => void;
}

export class ConversationRepository {
  private readonly historyListeners = new Set<(sessionId: string, through: number, reason: "deleted" | "pruned") => void>();

  onHistoryRemoved(listener: (sessionId: string, through: number, reason: "deleted" | "pruned") => void): () => void {
    this.historyListeners.add(listener);
    return () => this.historyListeners.delete(listener);
  }

  afterCommit(work: () => void): void {
    if (this.storage.deferUntilCommit) this.storage.deferUntilCommit(work);
    else work();
  }

  historyRemoved(sessionId: string, through: number, reason: "deleted" | "pruned"): void {
    this.afterCommit(() => {
      for (const listener of this.historyListeners) listener(sessionId, through, reason);
    });
  }

  /** Host-only provenance, written in the same admission transaction as Input and Run. */
  setInputMetadata(id: string, metadata: Record<string, unknown>): void {
    atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const input = this.storage.state.inputs[id];
      if (!input) throw new Error("Input not found");
      this.storage.rollback?.capture(this.storage.state.inputs, id);
      input.metadata = structuredClone(metadata);
      this.storage.mutations.inputs.add(id);
      this.saveChanges?.();
    });
  }
  private readonly storage: StorageContext;
  private readonly eventRegistry: DurableEventRegistry;
  private readonly saveChanges?: () => void;
  private readonly recordAttachmentSource?: ConversationRepositoryOptions["recordAttachmentSource"];

  constructor(options: StorageContext | ConversationRepositoryOptions) {
    if ("state" in options) {
      this.storage = options;
      this.eventRegistry = defaultDurableEventRegistry;
    } else {
      this.storage = options.storage;
      this.eventRegistry = options.eventRegistry ?? defaultDurableEventRegistry;
      this.saveChanges = options.save;
      this.recordAttachmentSource = options.recordAttachmentSource;
    }
  }

  appendEventInMemory(
    input: AppendEventInput,
    retain = true,
  ): SessionEventRecord {
    const id = input.id ?? randomUUID();
    if (retain && input.id && (this.storage.database.connection.prepare("SELECT id FROM session_event WHERE id = ?").get(id)
      || this.storage.state.events.some((event) => event.id === id))) {
      throw new Error(`Session event already exists: ${id}`);
    }
    const prepared = this.eventRegistry.prepareWrite(
      input.type,
      input.payload ?? {},
      input.sessionId,
    );
    const event: SessionEventRecord = {
      id,
      seq: this.storage.eventSequence.allocate(),
      type: input.type,
      schemaVersion: prepared.schemaVersion,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      payload: structuredClone(prepared.payload),
      createdAt: now(),
    };
    if (retain) {
      this.storage.rollback?.captureEvents(this.storage.state);
      this.storage.state.events.push(event);
      this.storage.mutations.events.add(event.id);
    }
    return retain ? structuredClone(event) : event;
  }

  appendEvent(input: AppendEventInput): SessionEventRecord {
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      if (input.sessionId) assertSession(this.storage.state, input.sessionId);
      const event = this.appendEventInMemory(input);
      return clone(event);
    }, this.saveChanges);
  }

  createMessage(input: CreateMessageInput): SessionMessageRecord {
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const session = assertSession(this.storage.state, input.sessionId);
      const run = input.runId ? this.storage.state.runs[input.runId] : undefined;
      const prompt = input.inputId ? this.storage.state.inputs[input.inputId] : undefined;
      if (run && run.sessionId !== session.id) throw new Error(`Session run ${run.id} does not belong to session ${session.id}`);
      if (prompt && prompt.sessionId !== session.id) throw new Error(`Session input ${prompt.id} does not belong to session ${session.id}`);
      const id = input.id ?? randomUUID();
      if (this.storage.state.messages[id])
        throw new Error(`Session message already exists: ${id}`);
      const timestamp = now();
      const row: SessionMessageRecord = {
        id,
        sessionId: input.sessionId,
        seq: maxSeq(this.storage.state.messages, input.sessionId) + 1,
        role: input.role,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.inputId ? { inputId: input.inputId } : {}),
        metadata: input.metadata ?? {},
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      this.storage.rollback?.capture(this.storage.state.messages, id);
      this.storage.state.messages[id] = row;
      this.storage.rollback?.capture(this.storage.state.sessions, session.id);
      session.updatedAt = timestamp;
      this.storage.mutations.messages.add(id);
      this.storage.mutations.sessions.add(input.sessionId);
      this.appendEventInMemory({
        type: "session.message.created",
        sessionId: input.sessionId,
        payload: { message: row },
      });
      return clone(row);
    }, this.saveChanges);
  }

  upsertMessagePart(input: UpsertMessagePartInput): SessionMessagePartRecord {
    return atomicWrite(this.storage, () => this.upsertMessagePartWork(input), this.saveChanges);
  }

  private upsertMessagePartWork(input: UpsertMessagePartInput): SessionMessagePartRecord {
    this.storage.assertWritable();
    const session = assertSession(this.storage.state, input.sessionId);
    const message = assertMessage(this.storage.state, input.messageId);
    if (message.sessionId !== input.sessionId) {
      throw new Error(
        `Session message ${input.messageId} does not belong to session ${input.sessionId}`,
      );
    }
    const id = input.id ?? randomUUID();
    const timestamp = now();
    const existing = this.storage.state.parts[id];
    if (existing && (existing.sessionId !== input.sessionId || existing.messageId !== input.messageId)) {
      throw new Error(`Session message part ${id} does not belong to message ${input.messageId}`);
    }
    const row: SessionMessagePartRecord = existing
      ? {
          ...existing,
          type: input.type,
          status: input.status ?? existing.status,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.toolUseId !== undefined
            ? { toolUseId: input.toolUseId }
            : {}),
          ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(input.output !== undefined ? { output: input.output } : {}),
          ...(input.isError !== undefined ? { isError: input.isError } : {}),
          ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
          ...(input.intent !== undefined ? { intent: input.intent } : {}),
          ...(input.displayName !== undefined
            ? { displayName: input.displayName }
            : {}),
          ...(input.mediaType !== undefined
            ? { mediaType: input.mediaType }
            : {}),
          ...(input.sizeBytes !== undefined
            ? { sizeBytes: input.sizeBytes }
            : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.representationId !== undefined
            ? { representationId: input.representationId }
            : {}),
          ...(input.processor !== undefined
            ? { processor: input.processor }
            : {}),
          ...(input.transformationError !== undefined
            ? { transformationError: input.transformationError }
            : {}),
          metadata: input.metadata
            ? { ...existing.metadata, ...input.metadata }
            : existing.metadata,
          updatedAt: timestamp,
        }
      : {
          id,
          sessionId: input.sessionId,
          messageId: input.messageId,
          seq: maxSeq(this.storage.state.parts, input.sessionId) + 1,
          type: input.type,
          status: input.status ?? "pending",
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.toolUseId !== undefined
            ? { toolUseId: input.toolUseId }
            : {}),
          ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(input.output !== undefined ? { output: input.output } : {}),
          ...(input.isError !== undefined ? { isError: input.isError } : {}),
          ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
          ...(input.intent !== undefined ? { intent: input.intent } : {}),
          ...(input.displayName !== undefined
            ? { displayName: input.displayName }
            : {}),
          ...(input.mediaType !== undefined
            ? { mediaType: input.mediaType }
            : {}),
          ...(input.sizeBytes !== undefined
            ? { sizeBytes: input.sizeBytes }
            : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.representationId !== undefined
            ? { representationId: input.representationId }
            : {}),
          ...(input.processor !== undefined
            ? { processor: input.processor }
            : {}),
          ...(input.transformationError !== undefined
            ? { transformationError: input.transformationError }
            : {}),
          metadata: input.metadata ?? {},
          createdAt: timestamp,
          updatedAt: timestamp,
        };

    if (row.assetId) this.recordAttachmentSource?.(row.assetId, session.id);
    this.storage.rollback?.capture(this.storage.state.parts, id);
    this.storage.state.parts[id] = row;
    this.storage.rollback?.capture(this.storage.state.messages, message.id);
    message.updatedAt = timestamp;
    this.storage.rollback?.capture(this.storage.state.sessions, session.id);
    session.updatedAt = timestamp;
    this.storage.mutations.parts.add(id);
    this.storage.mutations.messages.add(message.id);
    this.storage.mutations.sessions.add(session.id);
    this.appendEventInMemory({
      type: "session.message.part.updated",
      sessionId: input.sessionId,
      payload: { part: clone(withoutGeneratedImageOutput(row)) },
    });
    return clone(row);
  }

  getInput(inputId: string): SessionInputRecord | undefined {
    const input = this.storage.state.inputs[inputId];
    return input ? clone(input) : undefined;
  }

  listInputAttachments(inputId: string): SessionInputAttachmentRecord[] {
    return clone(
      Object.values(this.storage.state.inputAttachments)
        .filter((reference) => reference.inputId === inputId)
        .sort((left, right) => left.seq - right.seq),
    );
  }

  listSessionInputAttachments(
    sessionId: string,
  ): SessionInputAttachmentRecord[] {
    assertSession(this.storage.state, sessionId);
    return clone(
      Object.values(this.storage.state.inputAttachments)
        .filter((reference) => reference.sessionId === sessionId)
        .sort(
          (left, right) =>
            left.createdAt - right.createdAt || left.seq - right.seq,
        ),
    );
  }

  countInputAttachmentReferences(assetId: string): number {
    return Object.values(this.storage.state.inputAttachments).filter(
      (reference) => reference.assetId === assetId,
    ).length;
  }

  countAttachmentReferences(assetId: string): number {
    const inputReferences = this.countInputAttachmentReferences(assetId);
    const messageReferences = Object.values(this.storage.state.parts).filter(
      (part) => part.type === "attachment" && part.assetId === assetId,
    ).length;
    return inputReferences + messageReferences;
  }

  hasVisibleSessionAttachment(sessionId: string, assetId: string): boolean {
    const { inputAttachments, inputs, messages, parts } = this.storage.state;
    const visible = (metadata: Record<string, unknown>) => metadata.transcriptVisibility !== "hidden" &&
      metadata.internal !== true && metadata.hidden !== true && metadata.approvalInstructionSource !== "external";
    if (Object.values(inputAttachments).some(reference => {
      if (reference.sessionId !== sessionId || reference.assetId !== assetId) return false;
      const input = inputs[reference.inputId];
      return input?.sessionId === sessionId && visible(input.metadata);
    })) return true;
    return Object.values(parts).some(part => {
      if (part.type !== "attachment" || part.status !== "completed" || part.sessionId !== sessionId || part.assetId !== assetId ||
          !visible(part.metadata) || readModelGenerationMetadata(part.metadata)?.superseded) return false;
      const message = messages[part.messageId];
      if (message?.sessionId !== sessionId || message.role !== "user" && message.role !== "assistant" || !visible(message.metadata)) return false;
      const input = message.inputId ? inputs[message.inputId] : undefined;
      return !input || input.sessionId === sessionId && visible(input.metadata);
    });
  }

  listInputs(sessionId: string): SessionInputRecord[] {
    assertSession(this.storage.state, sessionId);
    return clone(
      Object.values(this.storage.state.inputs)
        .filter((input) => input.sessionId === sessionId)
        .sort((a, b) => a.seq - b.seq),
    );
  }

  hasMessage(sessionId: string, messageId: string): boolean {
    return this.storage.state.messages[messageId]?.sessionId === sessionId;
  }

  /** Only original host receipts, never copied tool calls from a fork or transcript replacement. */
  listHandoffParts(): SessionMessagePartRecord[] {
    const { parts, messages } = this.storage.state;
    return clone(Object.values(parts).filter(part => {
      if (part.type !== "tool" || part.toolName !== "SessionHandoff" ||
        part.toolUseId !== part.id || !part.metadata.sessionHandoffProgress) return false;
      const message = messages[part.messageId];
      return message?.sessionId === part.sessionId && message.role === "assistant" && !!message.runId;
    }));
  }

  getMessagePart(sessionId: string, partId: string): SessionMessagePartRecord | undefined {
    const part = this.storage.state.parts[partId];
    return part?.sessionId === sessionId ? clone(part) : undefined;
  }

  listMessages(
    sessionId: string,
    options: ListMessagesOptions = {},
  ): SessionMessageRecord[] {
    assertSession(this.storage.state, sessionId);
    let messages = Object.values(this.storage.state.messages)
      .filter((message) => message.sessionId === sessionId)
      .sort((a, b) => a.seq - b.seq);
    if (options.afterSeq !== undefined)
      messages = messages.filter((message) => message.seq > options.afterSeq!);
    if (options.limit !== undefined)
      messages = messages.slice(0, options.limit);
    return clone(messages);
  }

  listMessageParts(
    sessionId: string,
    options: ListMessagePartsOptions = {},
  ): SessionMessagePartRecord[] {
    assertSession(this.storage.state, sessionId);
    let parts = Object.values(this.storage.state.parts)
      .filter((part) => part.sessionId === sessionId)
      .filter((part) => options.runId === undefined
        || this.storage.state.messages[part.messageId]?.runId === options.runId)
      .sort((a, b) => a.seq - b.seq);
    if (options.messageId)
      parts = parts.filter((part) => part.messageId === options.messageId);
    if (options.afterSeq !== undefined)
      parts = parts.filter((part) => part.seq > options.afterSeq!);
    if (options.limit !== undefined) parts = parts.slice(0, options.limit);
    return clone(parts);
  }

  listEvents(options: ListEventsOptions = {}): SessionEventRecord[] {
    const limit = options.limit ?? Infinity;
    const bounded = limit >= 0;
    const page: SessionEventRecord[] = [];
    if (bounded && Math.floor(limit) === 0) return page;
    for (const event of readSessionEvents(this.storage, this.eventRegistry, options)) {
      page.push(event);
      if (bounded && page.length >= Math.floor(limit)) break;
    }
    return clone(bounded ? page : page.slice(0, limit));
  }

  hasEvent(selection: SessionEventSelection, matches: (event: Readonly<SessionEventRecord>) => boolean): boolean {
    for (const event of readSessionEvents(this.storage, this.eventRegistry, selection)) {
      if (matches(event)) return true;
    }
    return false;
  }

  wasObservationTargetCreatedAfter(sessionId: string, runId: string | null, afterSeq: number): boolean {
    return this.hasEvent({ sessionId, afterSeq, type: "session.created", includeGlobal: false }, () => true) ||
      (runId !== null && this.hasEvent({ sessionId, afterSeq, type: "session.run.created", includeGlobal: false }, event => {
        const run = event.payload.run;
        return !!run && typeof run === "object" && "id" in run && run.id === runId;
      }));
  }

  latestEventSeq(): number {
    return this.storage.state.nextEventSeq - 1;
  }

  latestSessionEventCursors(
    sessionIds: ReadonlySet<string>,
    types: readonly string[],
    matches: (event: SessionEventRecord) => boolean,
  ): ReadonlyMap<string, number> {
    const cursors = new Map<string, number>();
    for (const sessionId of sessionIds) {
      for (const type of types) {
        const selection = { sessionId, type, includeGlobal: false, afterSeq: cursors.get(sessionId) };
        for (const event of readSessionEvents(this.storage, this.eventRegistry, selection, true)) {
          if (!matches(event)) continue;
          cursors.set(sessionId, event.seq);
          break;
        }
      }
    }
    return cursors;
  }

  validateDurableHistory(): void {
    // Backup validation consumes bounded SQLite pages and never materializes the history.
    for (const _ of readSessionEvents(this.storage, this.eventRegistry)) {
      // Decoding is the validation.
    }
  }
}
