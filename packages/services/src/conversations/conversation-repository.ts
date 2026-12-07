import { randomUUID } from "node:crypto";

import type { AppendEventInput, CreateMessageInput, ListEventsOptions, ListMessagePartsOptions, ListMessagesOptions, UpsertMessagePartInput } from "./commands.js";
import { readModelGenerationMetadata, withoutGeneratedImageOutput } from "@vykor/domain-contracts/sessions";
import type { SessionEventRecord, SessionInputRecord, SessionMessagePartRecord, SessionMessageRecord } from "@vykor/domain-contracts/sessions";
import { matchesSessionEventScope } from "@vykor/domain-contracts/sessions";
import type { SessionInputAttachmentRecord } from "@vykor/domain-contracts/attachments";

import { atomicWrite } from "../database/transactions/atomic-write.js";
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
    if (retain && input.id && this.storage.state.events.some((event) => event.id === id)) {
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
    if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 0) {
      // 写入按序追加，数据库加载和临时会话合并也按 seq 排序。
      // 有限页只定位游标并复制本页，不为每个慢连接构造整段历史。
      const retained = this.storage.state.events;
      let low = 0;
      let high = retained.length;
      const after = options.afterSeq ?? -Infinity;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (retained[middle]!.seq <= after) low = middle + 1;
        else high = middle;
      }
      const page: SessionEventRecord[] = [];
      const limit = Math.floor(options.limit);
      for (let index = low; index < retained.length && page.length < limit; index++) {
        const event = retained[index]!;
        if (matchesSessionEventScope(event, options.sessionId, options.includeGlobal)) page.push(event);
      }
      return clone(page);
    }
    let events = this.storage.state.events;
    if (options.afterSeq !== undefined)
      events = events.filter((event) => event.seq > options.afterSeq!);
    if (options.sessionId || options.includeGlobal === false) {
      events = events.filter(event => matchesSessionEventScope(event, options.sessionId, options.includeGlobal));
    }
    events = [...events].sort((a, b) => a.seq - b.seq);
    if (options.limit !== undefined) events = events.slice(0, options.limit);
    return clone(events);
  }

  wasObservationTargetCreatedAfter(sessionId: string, runId: string | null, afterSeq: number): boolean {
    const events = this.storage.state.events;
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!;
      if (event.seq <= afterSeq) break;
      if (event.sessionId !== sessionId) continue;
      if (event.type === "session.created") return true;
      if (runId !== null && event.type === "session.run.created") {
        const run = event.payload.run;
        if (run && typeof run === "object" && "id" in run && run.id === runId) return true;
      }
    }
    return false;
  }

  latestEventSeq(): number {
    return this.storage.state.nextEventSeq - 1;
  }

  latestSessionEventCursors(
    sessionIds: ReadonlySet<string>,
    matches: (event: SessionEventRecord) => boolean,
  ): ReadonlyMap<string, number> {
    const cursors = new Map<string, number>();
    const events = this.storage.state.events;
    for (let index = events.length - 1; index >= 0 && cursors.size < sessionIds.size; index--) {
      const event = events[index]!;
      const id = event.sessionId;
      if (id && sessionIds.has(id) && !cursors.has(id) && matches(event))
        cursors.set(id, event.seq);
    }
    return cursors;
  }
}
