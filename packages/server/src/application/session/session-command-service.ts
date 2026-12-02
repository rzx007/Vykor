import { randomUUID } from "node:crypto";
import type { CreateSessionInput, ForkSessionInput, ClearSessionWorktreeBindingInput } from "./inputs.js";
import type { SessionMessagePartRecord, SessionMessageRecord, SessionMessageRole, SessionRecord } from "@vykor/domain-contracts/sessions";
import type { UpsertMessagePartInput } from "@vykor/services";
import { changedSessionRuntimeKeys, readSessionRuntimeConfig } from "./configuration/runtime-configuration.js";
import { readSessionRuntimeRevision } from "@vykor/domain-contracts/sessions";
import { isRecord, runtimeSessionMetadataChanged } from "../support.js";
import { SessionApplicationError } from "./session-application-error.js";
import type { PluginLifecycle, PluginLifecycleScope } from "./plugins/plugin-lifecycle.js";

export type CreateSessionCommand = CreateSessionInput;

export type ForkSessionCommand = ForkSessionInput & { id?: string };

export interface UpdateSessionCommand {
  title?: string;
  pinned?: boolean;
  agent?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SessionCommandStoreOperations {
  createSession(input: CreateSessionInput): SessionRecord;
  getSession(sessionId: string): SessionRecord | null | undefined;
  updateSession(
    sessionId: string,
    input: {
      title?: string;
      model?: string;
      agent?: string | null;
      metadata?: Record<string, unknown>;
    },
  ): SessionRecord;
  clearWorktreeBinding?(
    sessionId: string,
    input: ClearSessionWorktreeBindingInput,
  ): SessionRecord;
  archiveSession(sessionId: string): SessionRecord;
  beginArchive(sessionId: string): SessionRecord;
  listChildSessions(sessionId: string, options?: { includeArchived?: boolean }): SessionRecord[];
  deleteSessionTree(sessionId: string): string[];
  forkSessionWithHistory(input: {
    sourceSessionId: string;
    beforeMessageId?: string;
    afterMessageId?: string;
    session: CreateSessionInput;
  }): SessionRecord;
}

export interface SessionCommandTransactions {
  transaction<T>(work: () => T): T;
  createMessage(input: {
    sessionId: string;
    role: SessionMessageRole;
    metadata?: Record<string, unknown>;
  }): SessionMessageRecord;
  upsertMessagePart(input: UpsertMessagePartInput): SessionMessagePartRecord;
}

export interface SessionCommandRuntimeControl {
  closeAgent(sessionId: string): Promise<void>;
  hasActiveWorkForSession(sessionId: string): boolean;
  interruptSession(sessionId: string): {
    activeRunId?: string;
    queuedRunIds: string[];
  };
  waitForRuns(runIds: string[]): Promise<void>;
  hasRunWork(sessionId: string): boolean;
  interruptLiveChild(sessionId: string, reason: string): Promise<boolean>;
  hasLiveChild(sessionId: string): boolean;
  warmSession?(session: Pick<SessionRecord, "id" | "cwd">): void;
}

export interface SessionCommandOperationGate {
  waitForBarrier?(target: { kind: "session"; sessionId: string; cwd: string }): Promise<void>;
  tryEnterClosingBarrier(
    target: { kind: "session"; sessionId: string; cwd: string },
    descriptor: { operationId: string; operationName: string; startedAt: number },
  ): { release(): void; waitForShared(): Promise<void> } | null | undefined;
  tryEnterBarrier(
    target: { kind: "session"; sessionId: string; cwd: string },
    predicate: () => boolean,
    descriptor?: {
      operationId: string;
      operationName: string;
      startedAt: number;
    },
  ): { release(): void } | null | undefined;
}

class SessionDeletionBusy extends SessionApplicationError {
  constructor(readonly target: { kind: "session"; sessionId: string; cwd: string }) {
    super(409, "Session is busy with another operation");
  }
}

export interface SessionCommandEvents {
  checkpoint(): number;
  publishSince(checkpoint: number): void;
}

export interface SessionCommandServiceOptions {
  pluginLifecycle?: PluginLifecycle;
  sessions: SessionCommandStoreOperations;
  transactions: SessionCommandTransactions;
  runtimeControl: SessionCommandRuntimeControl;
  operationGate: SessionCommandOperationGate;
  events: SessionCommandEvents;
  contextUsageCache?: { invalidate(sessionId: string): void };
  validateRequestSelection?: (input: {
    session: SessionRecord;
    next: ReturnType<typeof readSessionRuntimeConfig>;
    explicitEffort: boolean;
  }) => Promise<{ effort?: string }>;
  assertReady?: () => void;
}

const LIVE_REQUEST_CONFIGURATION_KEYS = new Set([
  "model", "provider", "baseUrl", "apiFormat", "effort",
  "maxTurns",
  "systemPrompt",
  "approvalMode", "permissionMode",
]);
const MODEL_REQUEST_CONFIGURATION_KEYS = new Set([
  "model",
  "provider",
  "baseUrl",
  "apiFormat",
  "effort",
]);

function isLiveRequestConfigurationChange(
  session: SessionRecord,
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (!metadata) return false;
  const before = readSessionRuntimeConfig(session, { workMode: "execute" });
  const after = readSessionRuntimeConfig({ ...session, metadata }, { workMode: "execute" });
  const changed = changedSessionRuntimeKeys(before, after);
  return (
    changed.length > 0 &&
    changed.every((key) => LIVE_REQUEST_CONFIGURATION_KEYS.has(key))
  );
}

function readRuntimeMetadata(
  metadata: Record<string, unknown>,
): {
  model?: unknown;
  provider?: unknown;
  baseUrl?: unknown;
  effort?: unknown;
  maxTurns?: unknown;
  systemPrompt?: unknown;
} {
  const runtime = metadata.runtime;
  return typeof runtime === "object" && runtime !== null ? runtime : {};
}

function patchSessionRuntimeMetadata(
  metadata: Record<string, unknown>,
  patch: { model?: string },
): Record<string, unknown> {
  const currentRuntime = readRuntimeMetadata(metadata);
  return {
    ...metadata,
    runtime: {
      ...currentRuntime,
      ...(patch.model ? { model: patch.model } : {}),
    },
  };
}

function mergeSessionMetadata(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const {
    runtimeRevision: _revision,
    appliedRequestModel: _appliedModel,
    runtimeDefaultFields: _defaultFields,
    fork: _fork,
    ...safePatch
  } = patch;
  const next = { ...(existing ?? {}), ...safePatch };
  if (patch.runtime !== undefined) {
    next.runtime = {
      ...readRuntimeMetadata(existing ?? {}),
      ...readRuntimeMetadata(patch),
    };
  }
  return next;
}

function forkSessionMetadata(
  existing: Record<string, unknown> | undefined,
  fork: {
    sourceSessionId: string;
    beforeMessageId?: string;
    afterMessageId?: string;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...(existing ?? {}),
    fork: {
      ...fork,
      createdAt: Date.now(),
    },
  };
  if (isRecord(next.desktop)) {
    const desktop = { ...next.desktop };
    delete desktop.pinnedAt;
    next.desktop = desktop;
  }
  return next;
}

export class SessionCommandService {
  private readonly archivePromises = new Map<string, Promise<SessionRecord>>();
  private readonly updateQueues = new Map<string, Promise<void>>();

  constructor(private readonly options: SessionCommandServiceOptions) {}

  private assertReady(): void {
    this.options.assertReady?.();
  }

  createSession(input: CreateSessionCommand): SessionRecord {
    this.assertReady();
    if (Object.hasOwn(readRuntimeMetadata(input.metadata ?? {}), "replyStyle")) {
      throw new SessionApplicationError(400, "Unknown runtime config field: replyStyle");
    }
    const before = this.options.events.checkpoint();
    const { fork: _fork, ...metadata } = input.metadata ?? {};
    const runtime = readRuntimeMetadata(metadata);
    const model = typeof runtime.model === "string" ? runtime.model : input.model;
    const session = this.options.sessions.createSession({
      ...input,
      model,
      metadata: patchSessionRuntimeMetadata(metadata, { model }),
    });
    this.options.runtimeControl.warmSession?.(session);
    this.options.events.publishSince(before);
    return session;
  }

  forkSession(sessionId: string, input: ForkSessionCommand = {}, recordReceipt?: (session: SessionRecord) => void): SessionRecord {
    this.assertReady();
    const source = this.options.sessions.getSession(sessionId);
    if (!source)
      throw new SessionApplicationError(404, `Session not found: ${sessionId}`);
    if (
      input.copyHistory === false &&
      (input.beforeMessageId !== undefined ||
        input.afterMessageId !== undefined)
    ) {
      throw new SessionApplicationError(
        400,
        "copyHistory=false cannot select a fork point",
      );
    }

    const before = this.options.events.checkpoint();
    const metadata = forkSessionMetadata(source.metadata, {
      sourceSessionId: source.id,
      ...(input.beforeMessageId ? { beforeMessageId: input.beforeMessageId } : {}),
      ...(input.afterMessageId ? { afterMessageId: input.afterMessageId } : {}),
    });
    const sessionInput = {
      ...(input.id ? { id: input.id } : {}),
      parentId: source.id,
      ...(input.storage !== undefined ? { storage: input.storage } : {}),
      ...(source.projectId ? { projectId: source.projectId } : {}),
      cwd: source.cwd,
      title: source.title ? `${source.title} fork` : "",
      model: source.model,
      ...(source.agent ? { agent: source.agent } : {}),
      metadata,
    };
    let fork: SessionRecord;
    try {
      const create = () => {
        const session = input.copyHistory === false
          ? this.options.sessions.createSession(sessionInput)
          : this.options.sessions.forkSessionWithHistory({
            sourceSessionId: source.id,
            ...(input.beforeMessageId ? { beforeMessageId: input.beforeMessageId } : {}),
            ...(input.afterMessageId ? { afterMessageId: input.afterMessageId } : {}),
            session: sessionInput,
          });
        recordReceipt?.(session);
        return session;
      };
      fork = recordReceipt ? this.options.transactions.transaction(create) : create();
    } catch (error) {
      if (error instanceof Error && error.message === "Fork point not found") {
        throw new SessionApplicationError(404, error.message);
      }
      throw error;
    }
    this.options.runtimeControl.warmSession?.(fork);
    this.options.events.publishSince(before);
    return this.options.sessions.getSession(fork.id) ?? fork;
  }

  async updateSession(
    sessionId: string,
    input: UpdateSessionCommand,
    guard?: () => void,
  ): Promise<SessionRecord> {
    const runtime = input.metadata?.runtime;
    const affectsPlugins = isRecord(runtime) && Object.hasOwn(runtime, "pluginsEnabled");
    const session = affectsPlugins && this.options.sessions.getSession(sessionId);
    if (session && this.options.pluginLifecycle) return this.options.pluginLifecycle.withMutation(
      { kind: "cwd", cwd: session.cwd, sessionId }, () => this.enqueueUpdateSession(sessionId, input, guard));
    return this.enqueueUpdateSession(sessionId, input, guard);
  }

  async clearWorktreeBinding(
    sessionId: string,
    input: ClearSessionWorktreeBindingInput,
  ): Promise<SessionRecord> {
    this.assertReady();
    const session = this.options.sessions.getSession(sessionId);
    if (!session) throw new SessionApplicationError(404, "Session not found");
    if (!this.options.sessions.clearWorktreeBinding)
      throw new SessionApplicationError(
        500,
        "Worktree binding maintenance is unavailable",
      );
    const lease = this.options.operationGate.tryEnterBarrier(
      { kind: "session", sessionId, cwd: session.cwd },
      () =>
        !this.options.runtimeControl.hasLiveChild(sessionId) &&
        !this.options.runtimeControl.hasRunWork(sessionId) &&
        !this.options.runtimeControl.hasActiveWorkForSession(sessionId),
      {
        operationId: randomUUID(),
        operationName: "刷新已清理的工作目录绑定",
        startedAt: Date.now(),
      },
    );
    if (!lease)
      throw new SessionApplicationError(
        409,
        "Cannot clear a worktree binding while session work is active",
      );
    try {
      const checkpoint = this.options.events.checkpoint();
      const result = this.options.sessions.clearWorktreeBinding(
        sessionId,
        input,
      );
      this.options.events.publishSince(checkpoint);
      return result;
    } catch (error) {
      if ((error as { code?: string })?.code === "worktree_binding_conflict")
        throw new SessionApplicationError(
          409,
          error instanceof Error ? error.message : String(error),
        );
      throw error;
    } finally {
      lease.release();
    }
  }
  private async enqueueUpdateSession(
    sessionId: string,
    input: UpdateSessionCommand,
    guard?: () => void,
  ): Promise<SessionRecord> {
    const previous = this.updateQueues.get(sessionId) ?? Promise.resolve();
    const update = previous.then(
      () => this.updateSessionWork(sessionId, input, guard),
      () => this.updateSessionWork(sessionId, input, guard),
    );
    const settled = update.then(() => undefined, () => undefined);
    this.updateQueues.set(sessionId, settled);
    void settled.then(() => {
      if (this.updateQueues.get(sessionId) === settled) {
        this.updateQueues.delete(sessionId);
      }
    });
    return await update;
  }

  private async updateSessionWork(
    sessionId: string,
    input: UpdateSessionCommand,
    guard?: () => void,
  ): Promise<SessionRecord> {
    this.assertReady();
    guard?.();
    const stored = this.options.sessions.getSession(sessionId);
    if (!stored) throw new SessionApplicationError(404, "Session not found");
    const existing = guard && typeof readRuntimeMetadata(stored.metadata).model !== "string"
      ? { ...stored, metadata: patchSessionRuntimeMetadata(stored.metadata, { model: stored.model }) } : stored;
    if (Object.hasOwn(readRuntimeMetadata(input.metadata ?? {}), "replyStyle")) {
      throw new SessionApplicationError(400, "Unknown runtime config field: replyStyle");
    }
    if (existing.status === "closing" || existing.status === "archived") {
      throw new SessionApplicationError(409, "Session is not accepting updates");
    }
    let mergedMetadata = input.metadata
      ? mergeSessionMetadata(existing.metadata, input.metadata)
      : undefined;
    if (input.pinned !== undefined) {
      const current = existing.metadata.desktop;
      const desktop = isRecord(current) ? { ...current } : {};
      if (input.pinned) desktop.pinnedAt ??= Date.now();
      else delete desktop.pinnedAt;
      mergedMetadata = { ...(mergedMetadata ?? existing.metadata), desktop };
    }
    if (mergedMetadata) {
      const incomingRuntime = readRuntimeMetadata(input.metadata ?? {});
      if (Object.prototype.hasOwnProperty.call(incomingRuntime, "effort")) {
        const defaults = existing.metadata.runtimeDefaultFields;
        if (Array.isArray(defaults)) {
          mergedMetadata = {
            ...mergedMetadata,
            runtimeDefaultFields: defaults.filter((field) => field !== "effort"),
          };
        }
      }
      if (Object.prototype.hasOwnProperty.call(incomingRuntime, "maxTurns")) {
        if (typeof incomingRuntime.maxTurns !== "number"
          || !Number.isSafeInteger(incomingRuntime.maxTurns)
          || incomingRuntime.maxTurns < 0) {
          throw new SessionApplicationError(400, "maxTurns must be a non-negative safe integer (0 means unlimited)");
        }
        const defaults = existing.metadata.runtimeDefaultFields;
        if (Array.isArray(defaults)) {
          mergedMetadata = {
            ...mergedMetadata,
            runtimeDefaultFields: defaults.filter((field) => field !== "maxTurns"),
          };
        }
      }
      if (Object.prototype.hasOwnProperty.call(incomingRuntime, "systemPrompt")) {
        const defaults = existing.metadata.runtimeDefaultFields;
        if (Array.isArray(defaults)) {
          mergedMetadata = {
            ...mergedMetadata,
            runtimeDefaultFields: defaults.filter((field) => field !== "systemPrompt"),
          };
        }
      }
      const provider = incomingRuntime.provider;
      const previousProvider = readSessionRuntimeConfig(existing).provider;
      if (typeof provider === "string" && provider !== previousProvider
        && !Object.prototype.hasOwnProperty.call(incomingRuntime, "baseUrl")) {
        mergedMetadata = {
          ...mergedMetadata,
          runtime: { ...readRuntimeMetadata(mergedMetadata), baseUrl: "" },
        };
      }
    }
    if (mergedMetadata && this.options.validateRequestSelection) {
      const changed = changedSessionRuntimeKeys(
        readSessionRuntimeConfig(existing),
        readSessionRuntimeConfig({ ...existing, metadata: mergedMetadata }),
      );
      if (changed.some((key) => MODEL_REQUEST_CONFIGURATION_KEYS.has(key))) {
        const normalized = await this.options.validateRequestSelection({
          session: existing,
          next: readSessionRuntimeConfig({ ...existing, metadata: mergedMetadata }),
          explicitEffort: Object.prototype.hasOwnProperty.call(
            readRuntimeMetadata(input.metadata ?? {}), "effort",
          ),
        });
        if (normalized.effort !== undefined) {
          mergedMetadata = {
            ...mergedMetadata,
            runtime: {
              ...readRuntimeMetadata(mergedMetadata),
              effort: normalized.effort,
            },
          };
        }
      }
    }
    const runtimeMetadataChanged =
      mergedMetadata && runtimeSessionMetadataChanged(existing.metadata, mergedMetadata);
    const approvalModeOnlyChange = Boolean(runtimeMetadataChanged && input.agent === undefined
      && changedSessionRuntimeKeys(
        readSessionRuntimeConfig(existing, { workMode: "execute" }),
        readSessionRuntimeConfig({ ...existing, metadata: mergedMetadata! }, { workMode: "execute" }),
      ).every(key => key === "approvalMode" || key === "permissionMode"));
    const metadata = runtimeMetadataChanged
      ? {
          ...mergedMetadata!,
          // Mode switches do not invalidate the active Run or its pending approvals.
          runtimeRevision: readSessionRuntimeRevision(existing.metadata) + (approvalModeOnlyChange ? 0 : 1),
        }
      : mergedMetadata;
    const runtimeConfigurationChanged = Boolean(
      runtimeMetadataChanged ||
      (input.agent !== undefined && (input.agent ?? undefined) !== existing.agent),
    );
    const liveRequestConfigurationChange = input.agent === undefined
      && isLiveRequestConfigurationChange(existing, metadata);
    const lease = runtimeConfigurationChanged && !liveRequestConfigurationChange
      ? this.options.operationGate.tryEnterBarrier(
          { kind: "session", sessionId: existing.id, cwd: existing.cwd },
          () =>
            !this.options.runtimeControl.hasLiveChild(existing.id) &&
            !this.options.runtimeControl.hasRunWork(existing.id) &&
            !this.options.runtimeControl.hasActiveWorkForSession(existing.id),
          {
            operationId: randomUUID(),
            operationName: "修改运行时配置",
            startedAt: Date.now(),
          },
        )
      : undefined;

    if (runtimeConfigurationChanged && !liveRequestConfigurationChange && !lease) {
      throw new SessionApplicationError(
        409,
        "Cannot update runtime session settings while the session is active",
      );
    }

    try {
      const before = this.options.events.checkpoint();
      const nextModel = metadata
        ? readSessionRuntimeConfig({ ...existing, metadata }).model
        : undefined;
      const modelChanged = nextModel !== undefined && nextModel !== existing.model;
      const showModelSwitch = modelChanged
        && !this.options.runtimeControl.hasRunWork(sessionId)
        && !this.options.runtimeControl.hasActiveWorkForSession(sessionId)
        && !this.options.runtimeControl.hasLiveChild(sessionId);
      const session = this.options.transactions.transaction(() => {
        guard?.();
        const updated = this.options.sessions.updateSession(sessionId, {
          title: input.title,
          model: nextModel,
          agent: input.agent,
          metadata,
        });
        if (showModelSwitch && nextModel) {
          const message = this.options.transactions.createMessage({
            sessionId,
            role: "system",
            metadata: { presentation: {
              kind: "model_switch",
              fromModel: existing.model,
              toModel: nextModel,
            } },
          });
          this.options.transactions.upsertMessagePart({
            sessionId,
            messageId: message.id,
            type: "text",
            status: "completed",
            text: `模型已切换 ${existing.model} → ${nextModel}`,
          });
        }
        return updated;
      });
      if (runtimeConfigurationChanged && !liveRequestConfigurationChange) {
        await this.options.runtimeControl.closeAgent(sessionId);
      }
      if (modelChanged) {
        this.options.contextUsageCache?.invalidate(sessionId);
      }
      this.options.events.publishSince(before);
      return session;
    } finally {
      lease?.release();
    }
  }

  async closeRuntime(sessionId: string): Promise<void> {
    this.assertReady();
    if (await this.options.runtimeControl.interruptLiveChild(sessionId, "Session runtime closed")) {
      return;
    }
    await this.options.runtimeControl.closeAgent(sessionId);
  }

  async archiveSessionTree(sessionId: string, guard?: () => void, checkRelations?: () => void): Promise<SessionRecord> {
    this.assertReady();
    guard?.();
    const existing = this.archivePromises.get(sessionId);
    if (existing) return await existing;
    const archive = this.archiveSessionTreeWork(sessionId, guard, checkRelations).finally(() => {
      if (this.archivePromises.get(sessionId) === archive) {
        this.archivePromises.delete(sessionId);
      }
    });
    this.archivePromises.set(sessionId, archive);
    return await archive;
  }

  deleteSessionTree(sessionId: string, guard?: () => void): Promise<string[]> {
    return this.deleteTree(sessionId, guard, false);
  }

  deleteReleasedTemporaryTree(sessionId: string, guard: () => void): Promise<string[]> {
    return this.deleteTree(sessionId, guard, true);
  }

  private async deleteTree(sessionId: string, guard: (() => void) | undefined, documentClosed: boolean): Promise<string[]> {
    this.assertReady();
    guard?.();
    const leases: Array<{ release(): void; waitForShared(): Promise<void> }> = [];
    const release = () => { for (const lease of leases.splice(0).reverse()) lease.release(); };
    const interruptedRuns = new Map<string, string[]>();
    const stop = async (id: string) => {
      guard?.();
      if (interruptedRuns.has(id)) return;
      const interrupted = this.options.runtimeControl.interruptSession(id);
      await this.options.runtimeControl.interruptLiveChild(id, "Session deleted");
      interruptedRuns.set(id, [interrupted.activeRunId, ...interrupted.queuedRunIds].filter((runId): runId is string => !!runId));
    };
    try {
      let sessionIds: string[];
      for (;;) {
        guard?.();
        try {
          sessionIds = this.visitDeletionTree(sessionId, session => leases.push(this.acquireDeletionBarrier(session)));
          break;
        } catch (error) {
          if (!documentClosed || !(error instanceof SessionDeletionBusy) || !this.options.operationGate.waitForBarrier) throw error;
          release();
          await this.options.operationGate.waitForBarrier(error.target);
        }
      }
      guard?.();
      const beforeClosing = this.options.events.checkpoint();
      for (const id of sessionIds) this.options.sessions.beginArchive(id);
      this.options.events.publishSince(beforeClosing);
      for (const id of sessionIds) await stop(id);
      for (const lease of leases) {
        await lease.waitForShared();
        guard?.();
      }
      for (const id of [...sessionIds].reverse()) {
        await this.options.runtimeControl.waitForRuns(interruptedRuns.get(id) ?? []);
        guard?.();
        await this.options.runtimeControl.closeAgent(id);
      }
      guard?.();
      const checkpoint = this.options.events.checkpoint();
      const deleted = this.options.sessions.deleteSessionTree(sessionId);
      for (const id of deleted) this.options.contextUsageCache?.invalidate(id);
      this.options.events.publishSince(checkpoint);
      return deleted;
    } finally {
      release();
    }
  }

  private visitDeletionTree(sessionId: string, visit: (session: SessionRecord) => void): string[] {
    const current = this.options.sessions.getSession(sessionId);
    if (!current) throw new SessionApplicationError(404, `Session not found: ${sessionId}`);
    visit(current);
    const children = this.options.sessions.listChildSessions(sessionId, { includeArchived: true });
    return [sessionId, ...children.flatMap(child => this.visitDeletionTree(child.id, visit))];
  }

  private acquireDeletionBarrier(session: SessionRecord): { release(): void; waitForShared(): Promise<void> } {
    const target = { kind: "session" as const, sessionId: session.id, cwd: session.cwd };
    const lease = this.options.operationGate.tryEnterClosingBarrier(
      target,
      {
        operationId: randomUUID(),
        operationName: "删除会话",
        startedAt: Date.now(),
      },
    );
    if (!lease) throw new SessionDeletionBusy(target);
    return lease;
  }

  private async archiveSessionTreeWork(sessionId: string, guard?: () => void, checkRelations?: () => void): Promise<SessionRecord> {
    const beforeClosing = this.options.events.checkpoint();
    const current = this.options.sessions.getSession(sessionId);
    if (!current) throw new SessionApplicationError(404, `Session not found: ${sessionId}`);
    if (current.status === "archived") return current;
    const lease = this.options.operationGate.tryEnterClosingBarrier(
      { kind: "session", sessionId, cwd: current.cwd },
      {
        operationId: randomUUID(),
        operationName: "归档会话",
        startedAt: Date.now(),
      },
    );
    if (!lease) throw new SessionApplicationError(409, "Session is busy with another operation");
    try {
      guard?.();
      this.options.sessions.beginArchive(sessionId);
      this.options.events.publishSince(beforeClosing);
      const interrupted = this.options.runtimeControl.interruptSession(sessionId);
      const liveInterrupt = this.options.runtimeControl.interruptLiveChild(
        sessionId,
        "Session archived",
      );

      const children = this.options.sessions.listChildSessions(sessionId);
      await liveInterrupt;
      await lease.waitForShared();
      // Once marked closing, finish the accepted archive. Recheck its relations
      // before affecting any descendant after an asynchronous stop.
      checkRelations?.();
      for (const child of children) await this.archiveSessionTree(child.id, checkRelations, checkRelations);
      const interruptedRunIds = [interrupted.activeRunId, ...interrupted.queuedRunIds].filter(
        (runId): runId is string => !!runId,
      );
      await this.options.runtimeControl.waitForRuns(interruptedRunIds);
      await this.options.runtimeControl.closeAgent(sessionId);
      checkRelations?.();
      const before = this.options.events.checkpoint();
      const session = this.options.sessions.archiveSession(sessionId);
      this.options.contextUsageCache?.invalidate(sessionId);
      this.options.events.publishSince(before);
      return session;
    } finally {
      lease.release();
    }
  }
}
