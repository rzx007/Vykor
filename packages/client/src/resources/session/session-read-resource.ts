import {
  ORDINARY_PROMPT_FEATURE,
  ORDINARY_CREATE_FEATURE,
  ORDINARY_CONTROL_FEATURE,
  AUXILIARY_SESSION_FEATURE,
  type TemporarySessionStatus,
  type AgentSessionStatus,
  ORDINARY_SESSION_OPERATIONS_FEATURE,
  SESSION_ACCESS_FEATURE,
  SESSION_ACCESS_TOKEN_PATTERN,
  SESSION_ACTIVITY_FEATURE,
  type SessionActivityUpdate,
  type ProjectRecord,
  type SearchSessionsOptions,
  type OrdinaryPromptReceipt,
  type OrdinaryPromptReconciliation,
  type SessionWriteOperation,
  type OrdinarySessionCreateInput as WireSessionCreateInput,
  type OrdinarySessionCreation,
  type OrdinarySessionCreationReconciliation,
  type OrdinarySessionModels,
  type CommandCatalogEntry,
  type PluginCatalogEntry,
  type JobReadResult,
  type JobListResult,
  type CreateSessionGoalInput,
  type UpdateSessionGoalInput,
  type GoalActionInput,
  type SessionGoal,
  type ApprovalMode,
  type WorkMode,
} from "@vykor/protocol";
import type { AdmitClientPromptInput, EditLatestClientPromptInput, ListSessionsOptions, PromptResponse } from "../../types/index.js";
import { VykorApiError, type HttpTransport } from "../../transport/http-transport.js";
import type { SseTransport } from "../../transport/sse-transport.js";
import type { SessionResource } from "./session-resource.js";
import type { PermissionResource } from "../configuration/permission-resource.js";
import { syncEvents, type SyncEventsClient } from "../../state/sync.js";
import { selectTerminalRunResult, type RunResult } from "../../state/wait-for-run.js";
import {
  selectSessionInputs, selectSessionOrderedMessages, selectSessionParts,
  selectSessionPermissions, selectSessionRuns, selectSessionTasks,
} from "../../state/selectors.js";
import type { SessionEventRecord, SessionRecord } from "../../types/index.js";

type RequestOptions = { signal?: AbortSignal };
type SessionTarget = { sessionID: string };
type RecoveryInput = { recovery?: string };
type SessionWriteTarget = SessionTarget & RecoveryInput;
type TemporarySessionTarget = SessionWriteTarget;
export type OrdinarySessionCreateInput = Omit<WireSessionCreateInput, "libraryID"> & RecoveryInput;
type WorkspaceTarget = { projectId?: string; sessionID?: string };

export type OrdinaryPromptInput = {
  sessionID: string;
  inputID?: string;
  recovery?: string;
  interactiveUiEnabled?: true;
  attachmentDraftIDs?: string[];
  appContextIDs?: string[];
  appContextCaptureID?: string;
} & Pick<AdmitClientPromptInput, "delivery" | "expectedActiveRunId" | "outputSchema" | "attachments">
  & ({ text: string; items?: never } | { items: AdmitClientPromptInput["items"]; text?: never });

export interface AgentSessionViewTarget {
  parentSessionID: string;
  taskID: string;
}

function agentQuery(agent?: AgentSessionViewTarget) {
  return agent && { agentParentId: agent.parentSessionID, agentTaskId: agent.taskID };
}

export interface SessionSubscriptionView {
  libraryID: string;
  session: SessionRecord;
  status: "connected" | "reconnecting";
  cursor: number;
  event?: SessionEventRecord;
  messages: ReturnType<typeof selectSessionOrderedMessages>;
  parts: ReturnType<typeof selectSessionParts>;
  inputs: ReturnType<typeof selectSessionInputs>;
  runs: ReturnType<typeof selectSessionRuns>;
  tasks: ReturnType<typeof selectSessionTasks>;
  permissions: ReturnType<typeof selectSessionPermissions>;
}

/** Scoped session operations and observation with object parameters. */
export class SessionReadResource {
  private boundLibraryID?: string;
  private boundClientID?: string;

  private rememberLibrary(id: string): string {
    if (this.boundLibraryID !== undefined && this.boundLibraryID !== id)
      throw new VykorApiError("会话库已变化，请连接原会话库后重试。", 409, null);
    return this.boundLibraryID = id;
  }

  /** Capture a request before persisting it; ordinary calls need no preparation. */
  async prepare<T extends object>(input: T, options: RequestOptions & { temporary?: boolean } = {}): Promise<Omit<T, "libraryID" | "clientID"> & { recovery: string }> {
    const wire = await this.writeInput(input, options, options.temporary, true);
    const { libraryID, clientID, ...business } = wire;
    return { ...business, recovery: JSON.stringify([1, libraryID, clientID ?? null, this.readRecovery(input).requestID ?? globalThis.crypto.randomUUID()]) } as Omit<T, "libraryID" | "clientID"> & { recovery: string };
  }

  private readRecovery(input: object): { libraryID?: string; clientID?: string; requestID?: string } {
    // Old persisted requests are decoded here only; new public requests use recovery.
    const { recovery, libraryID, clientID } = input as { recovery?: string; libraryID?: string; clientID?: string };
    if (recovery === undefined) return { libraryID, clientID };
    let value: unknown;
    try { value = JSON.parse(recovery); } catch { throw new Error("Invalid session recovery record"); }
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== 1 || typeof value[1] !== "string" || !value[1] ||
      !(value[2] === null || typeof value[2] === "string" && value[2]) || typeof value[3] !== "string" || !value[3])
      throw new Error("Invalid session recovery record");
    return { libraryID: value[1], clientID: value[2] ?? undefined, requestID: value[3] };
  }

  private async writeInput<T extends object>(input: T, options: RequestOptions, temporary = false, capture = false): Promise<Omit<T, "recovery"> & { libraryID: string; clientID?: string }> {
    const { recovery: _, libraryID: _library, clientID: _client, ...business } = input as T & { recovery?: string; libraryID?: string; clientID?: string };
    const { libraryID: originalLibrary, clientID: originalClient } = this.readRecovery(input);
    const libraryID = this.boundLibraryID ?? await this.library(options);
    if (originalLibrary !== undefined && originalLibrary !== libraryID)
      throw new VykorApiError("会话库已变化，请连接原会话库后重试。", 409, null);
    let clientID: string | undefined;
    if (temporary || originalClient) {
      const access = await this.writeAccess(options);
      if (!access.clientID) throw new VykorApiError("临时聊天需要新版 daemon 提供客户端身份。", 426, null);
      clientID = originalClient ?? this.boundClientID ?? access.clientID;
      if (access.libraryID !== libraryID || access.clientID !== clientID)
        throw new VykorApiError("原临时聊天的会话库或客户端身份已变化，原请求已保留。", 409, null);
      this.boundClientID = clientID;
    }
    options.signal?.throwIfAborted();
    return { ...business, libraryID, ...((temporary || capture) && clientID ? { clientID } : {}) } as Omit<T, "recovery"> & { libraryID: string; clientID?: string };
  }
  constructor(
    private readonly sessions: SessionResource,
    private readonly transport: HttpTransport,
    private readonly events: SyncEventsClient["events"],
    private readonly permissions: PermissionResource,
    private readonly sse: SseTransport,
  ) {}

  /** Replays permitted notification transitions after resume, then sends a fresh baseline and live changes. */
  async *activity(options: RequestOptions & { resume?: string } = {}): AsyncIterable<SessionActivityUpdate> {
    const capabilities = await this.transport.ensureProtocol(options.signal);
    if (!capabilities.features[SESSION_ACTIVITY_FEATURE])
      throw new VykorApiError("当前 daemon 版本不支持限权会话活动。", 501, null);
    let libraryID: string | undefined;
    let generation: string | undefined;
    let cursor = -1;
    for await (const update of this.sse.stream<SessionActivityUpdate>(
      this.transport.resolveUrl("/session-sidebar/activity"),
      { signal: options.signal, lastEventId: options.resume, reconnect: true, idleTimeoutMs: 35_000 },
    )) {
      options.signal?.throwIfAborted();
      if (!update || typeof update.libraryID !== "string" || !update.libraryID ||
        !Number.isSafeInteger(update.cursor) || update.cursor < 0 || !Array.isArray(update.sessions) ||
        (update.delivery !== "baseline" && update.delivery !== "live" && update.delivery !== "catchup") ||
        (libraryID === undefined && update.delivery === "live"))
        throw new Error("会话活动数据无效。");
      if (libraryID !== undefined && update.libraryID !== libraryID)
        throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
      libraryID = this.rememberLibrary(update.libraryID);
      if (generation !== update.generation) {
        cursor = -1;
        generation = update.generation;
      }
      if (update.delivery === "baseline" && update.cursor < cursor)
        throw new VykorApiError("会话活动基线落后于已核实的进度。", 409, null);
      if (update.delivery === "live" && update.cursor <= cursor) continue;
      cursor = update.cursor;
      yield update;
    }
  }

  async list(input: ListSessionsOptions = {}, options: RequestOptions = {}) {
    await this.requireScopedReadsIfUsed(options.signal);
    return this.sessions.list({ ...input, signal: options.signal });
  }

  async search(input: SearchSessionsOptions, options: RequestOptions = {}) {
    await this.requireScopedReadsIfUsed(options.signal);
    return this.sessions.search({ ...input, signal: options.signal });
  }

  /** Project metadata visible to this ordinary session credential. */
  async projects(options: RequestOptions = {}): Promise<ProjectRecord[]> {
    await this.requireScopedReadsIfUsed(options.signal);
    const response = await this.transport.request<{ projects: ProjectRecord[] }>(
      "/session-sidebar/projects", options,
    );
    return response.projects;
  }

  /** An authenticated read, separate from the cached public protocol handshake. */
  async library(options: RequestOptions = {}): Promise<string> {
    await this.requireScopedReadsIfUsed(options.signal, 2, false);
    const response = await this.transport.request<{ id: string }>("/session-sidebar/library", options);
    if (typeof response.id !== "string" || !response.id) throw new Error("Invalid session library identity");
    return this.rememberLibrary(response.id);
  }

  async writeAccess(options: RequestOptions = {}): Promise<{
    libraryID?: string; clientID?: string; operations: SessionWriteOperation[]; outsideProject?: boolean;
  }> {
    const capabilities = await this.transport.ensureProtocol(options.signal);
    if (!capabilities.features[ORDINARY_PROMPT_FEATURE]) return { operations: [] };
    const access = await this.transport.request<{ libraryID?: string; clientID?: string; operations: SessionWriteOperation[]; outsideProject?: boolean }>("/session-sidebar/write-access", options);
    if (access.libraryID) this.rememberLibrary(access.libraryID);
    return access;
  }

  async models(scope: { projectId?: string; sessionID?: string } = {}, options: RequestOptions = {}): Promise<OrdinarySessionModels> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal);
    return this.transport.request("/session-sidebar/models", {
      ...options, query: { projectId: scope.projectId, sessionId: scope.sessionID },
    });
  }

  async composerCatalog({ projectId, sessionID }: WorkspaceTarget, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<{ commands: CommandCatalogEntry[]; plugins: PluginCatalogEntry[]; contextUsage?: unknown }>(
      "/session-sidebar/composer-catalog", { ...options, query: { projectId, sessionId: sessionID } },
    );
  }

  async contextUsage({ projectId, sessionID, ...query }: WorkspaceTarget & {
    refresh?: boolean; previousContextWindow?: number;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<{ snapshot: unknown }>("/session-sidebar/context-usage",
      { ...options, query: { ...query, projectId, sessionId: sessionID } });
  }

  async usage({ sessionID }: SessionTarget, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.sessions.getUsage(sessionID, options);
  }

  rename(input: SessionWriteTarget & { title: string }, options: RequestOptions = {}) {
    return this.writeOperation<{ session: SessionRecord }>("rename", input, options).then(result => result.session);
  }

  pin(input: SessionWriteTarget & { pinned: boolean }, options: RequestOptions = {}) {
    return this.writeOperation<{ session: SessionRecord }>("pin", input, options).then(result => result.session);
  }

  configure(input: SessionWriteTarget & {
    model?: string; provider?: string; effort?: string; permissionMode?: ApprovalMode; workMode?: WorkMode;
    pluginAutoSelectionEnabled?: boolean; clearActivePlugin?: boolean;
  }, options: RequestOptions = {}) {
    return this.writeOperation<{ session: SessionRecord }>("configuration", input, options).then(result => result.session);
  }

  fork(input: SessionWriteTarget & {
    forkID?: string; beforeMessageId?: string; afterMessageId?: string; copyHistory?: boolean;
  }, options: RequestOptions = {}) {
    const { forkID = "fork-" + (this.readRecovery(input).requestID ?? globalThis.crypto.randomUUID()), ...target } = input;
    const request = { ...target, forkID };
    return this.writeOperation<{ session: SessionRecord }>("fork-persistent", request, options).then(result => result.session);
  }

  archive(input: SessionWriteTarget, options: RequestOptions = {}) {
    return this.writeOperation<{ session: SessionRecord }>("archive", input, options).then(result => result.session);
  }

  delete(input: SessionWriteTarget, options: RequestOptions = {}) {
    return this.writeOperation<{ deletedSessionIds: string[] }>("remove", input, options).then(result => result.deletedSessionIds);
  }

  compact(input: SessionWriteTarget, options: RequestOptions = {}) {
    return this.writeOperation<{ messageCount: number }>("compact", input, options);
  }

  editLatestPrompt(input: SessionWriteTarget & Omit<EditLatestClientPromptInput, "metadata">, options: RequestOptions = {}) {
    return this.writeOperation<PromptResponse>("prompts/latest/edit", input, options);
  }

  async goal({ sessionID }: SessionTarget, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    await this.library(options);
    return this.transport.request<{ goal: SessionGoal | null }>(`/sessions/${encodeURIComponent(sessionID)}/goal`, options)
      .then(result => result.goal);
  }

  createGoal(input: SessionWriteTarget & CreateSessionGoalInput & { attachmentDraftIDs?: string[] }, options: RequestOptions = {}) {
    return this.writeOperation<{ goal: SessionGoal }>("goals", input, options).then(result => result.goal);
  }

  updateGoal({ goalID, ...input }: SessionWriteTarget & UpdateSessionGoalInput & { goalID: string; attachmentDraftIDs?: string[] }, options: RequestOptions = {}) {
    return this.writeOperation<{ goal: SessionGoal }>(`goals/${encodeURIComponent(goalID)}/update`, input, options).then(result => result.goal);
  }

  applyGoalAction({ goalID, ...input }: SessionWriteTarget & GoalActionInput & { goalID: string }, options: RequestOptions = {}) {
    return this.writeOperation<{ goal: SessionGoal }>(`goals/${encodeURIComponent(goalID)}/actions`, input, options).then(result => result.goal);
  }

  async goalRequest(input: SessionTarget & RecoveryInput & { requestID: string }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    const { sessionID, requestID } = await this.writeInput(input, options);
    await this.library(options);
    return this.transport.request<{ request: { status: string } | null }>(
      `/sessions/${encodeURIComponent(sessionID)}/goal-requests/${encodeURIComponent(requestID)}`, options,
    ).then(result => result.request);
  }

  async listWorkflows({ sessionID }: SessionTarget, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<JobListResult>(`/sessions/${encodeURIComponent(sessionID)}/workflows`, options);
  }

  retrySessionHandoff(input: SessionWriteTarget & { partId: string }, options: RequestOptions = {}) {
    return this.writeOperation<{ handoff: { sessionId: string; inputId: string; runId: string } }>(
      "handoff-retry", input, options,
    );
  }

  async readWorkflow({ sessionID, jobID }: SessionTarget & { jobID: string }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<JobReadResult>(
      `/sessions/${encodeURIComponent(sessionID)}/workflows/${encodeURIComponent(jobID)}`, options,
    );
  }

  cancelWorkflow({ jobID, ...input }: SessionWriteTarget & { jobID: string }, options: RequestOptions = {}) {
    return this.writeOperation<{ snapshot: JobReadResult["snapshot"] }>(
      `workflows/${encodeURIComponent(jobID)}/cancel`, input, options,
    );
  }

  private async writeOperation<T>(path: string, input: SessionWriteTarget, options: RequestOptions): Promise<T> {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    const { sessionID, ...body } = await this.writeInput(input, options);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/${path}`, { ...options, method: "POST", body });
  }

  async create(input: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal, creationFeature(input));
    const { sessionID, ...body } = await this.writeInput(input, options);
    return this.transport.request("/sessions", { ...options, method: "POST", body: { ...body, id: sessionID } });
  }

  async reconcileCreation(input: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreationReconciliation> {
    if (!this.readRecovery(input).libraryID) throw new Error("缺少原创建请求的恢复信息，不能改用当前会话库核对。");
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal, creationFeature(input));
    const { sessionID, ...body } = await this.writeInput(input, options);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/creation/reconcile`,
      { ...options, method: "POST", body: { ...body, id: sessionID } });
  }

  async createTemporary(input: TemporarySessionTarget & { projectId: string }, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    const { sessionID, libraryID, clientID, projectId } = await this.writeInput(input, options, true);
    return this.transport.request("/sessions/temporary", {
      ...options, method: "POST", body: { id: sessionID, libraryID, clientID, projectId },
    });
  }

  async forkSideChat(input: TemporarySessionTarget & { parentSessionID: string }, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    const { parentSessionID, sessionID, libraryID, clientID } = await this.writeInput(input, options, true);
    return this.transport.request(`/sessions/${encodeURIComponent(parentSessionID)}/side-chat`, {
      ...options, method: "POST", body: { id: sessionID, libraryID, clientID },
    });
  }

  async temporaryStatus(input: TemporarySessionTarget & { parentSessionID?: string }, options: RequestOptions = {}): Promise<TemporarySessionStatus> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    const { sessionID, libraryID, clientID, parentSessionID } = await this.writeInput(input, options, true);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/temporary/status`, {
      ...options, query: { libraryID, clientID, parentId: parentSessionID },
    });
  }

  async destroyTemporary(input: TemporarySessionTarget & { parentSessionID?: string }, options: RequestOptions = {}): Promise<{ status: "destroyed" }> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    const { sessionID, libraryID, clientID, parentSessionID } = await this.writeInput(input, options, true);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/temporary/destroy`, {
      ...options, method: "POST", body: { libraryID, clientID, parentId: parentSessionID },
    });
  }

  async agentStatus({ sessionID, agent, runID }: SessionTarget & { agent: AgentSessionViewTarget; runID?: string },
    options: RequestOptions = {}): Promise<AgentSessionStatus> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/agent-status`, {
      ...options, query: { ...agentQuery(agent), runId: runID },
    });
  }

  async *observeAgentStatus({ sessionID, agent }: SessionTarget & { agent: AgentSessionViewTarget },
    options: RequestOptions = {}): AsyncIterable<AgentSessionStatus> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal);
    yield* this.sse.stream<AgentSessionStatus>(
      this.transport.resolveUrl(`/sessions/${encodeURIComponent(sessionID)}/agent-status/stream`, agentQuery(agent)),
      { signal: options.signal, headers: this.transport.headers(), reconnect: false, idleTimeoutMs: 35_000 },
    );
  }

  async promoteQueuedPrompt({ sessionID, inputID, ...input }: {
    sessionID: string; inputID: string; recovery?: string; queuedRunId: string; expectedActiveRunId: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.promoteQueuedPrompt(sessionID, inputID, await this.writeInput(input, options), options);
  }

  async cancelQueuedPrompt({ sessionID, inputID, ...input }: {
    sessionID: string; inputID: string; recovery?: string; queuedRunId: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.cancelQueuedPrompt(sessionID, inputID, await this.writeInput(input, options), options);
  }

  async interrupt({ sessionID, ...input }: { sessionID: string; recovery?: string; expectedRunId: string }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.interrupt(sessionID, { ...await this.writeInput(input, options), ...options });
  }

  /** Reply once to the original request, using the originating Run ID for an approval forwarded to its parent session. */
  async replyPermission({ requestID, ...input }: {
    sessionID: string; requestID: string; runID: string; recovery?: string;
    status: "approved" | "denied"; decision?: "once"; answer?: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.permissions.reply(requestID, await this.writeInput(input, options), options);
  }

  async prompt(input: OrdinaryPromptInput, options: RequestOptions = {}): Promise<OrdinaryPromptReceipt> {
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal, promptFeature(input));
    const { sessionID, inputID = "ordinary-" + (this.readRecovery(input).requestID ?? globalThis.crypto.randomUUID()), text, items, ...delivery } = await this.writeInput(input, options);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, items: items ?? [{ type: "text", text }] },
    });
  }

  async reconcilePrompt(input: OrdinaryPromptInput, options: RequestOptions = {}): Promise<OrdinaryPromptReconciliation> {
    const recovery = this.readRecovery(input);
    if (!recovery.libraryID || !input.inputID && !recovery.requestID)
      throw new Error("缺少原发送请求的恢复信息，不能改用当前会话库核对。");
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal, promptFeature(input));
    const { sessionID, inputID = "ordinary-" + recovery.requestID, text, items, ...delivery } = await this.writeInput(input, options);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts/${encodeURIComponent(inputID)}/reconcile`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, items: items ?? [{ type: "text", text }] },
    });
  }

  private async requireOrdinaryFeature(feature: string, signal?: AbortSignal, minimum = 1): Promise<void> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[feature] ?? 0) < minimum)
      throw new VykorApiError("当前 daemon 版本缺少所需的普通会话操作。请更新 daemon。", 426, null);
  }

  async messagePart({ sessionID, messageID, partID, agent }: {
    sessionID: string; messageID: string; partID: string; agent?: AgentSessionViewTarget;
  }, options: RequestOptions = {}) {
    if (agent) await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal);
    return this.sessions.getMessagePart(sessionID, messageID, partID, { ...options, ...agentQuery(agent) });
  }

  /** Read the image bytes of a successful saved Read tool call. */
  async messagePartImage({ sessionID, messageID, partID, agent }: {
    sessionID: string; messageID: string; partID: string; agent?: AgentSessionViewTarget;
  }, options: RequestOptions = {}): Promise<Response> {
    await this.requireOrdinaryFeature(SESSION_ACCESS_FEATURE, options.signal, 3);
    return this.transport.requestResponse(
      `/sessions/${encodeURIComponent(sessionID)}/messages/${encodeURIComponent(messageID)}/parts/${encodeURIComponent(partID)}/image`,
      { signal: options.signal, query: agentQuery(agent) },
    );
  }

  /** Snapshot first, then authorised events for exactly one session. */
  async *subscribe(input: SessionTarget & {
    signal?: AbortSignal; agent?: AgentSessionViewTarget;
  }): AsyncIterable<SessionSubscriptionView> {
    for await (const { bucket, ...view } of this.subscribeState(input)) {
      yield {
        ...view,
        // Delay display projections until the observer needs to render this update.
        get messages() { return selectSessionOrderedMessages(bucket); },
        get parts() { return selectSessionParts(bucket); },
        get inputs() { return selectSessionInputs(bucket); },
        get runs() { return selectSessionRuns(bucket); },
        get tasks() { return selectSessionTasks(bucket); },
        get permissions() { return selectSessionPermissions(bucket); },
      };
    }
  }

  /** Wait for one Run's terminal state and visible messages with summary parts. */
  async waitForRun({ sessionID, runID }: SessionTarget & { runID: string }, { signal }: RequestOptions = {}): Promise<RunResult> {
    signal?.throwIfAborted();
    if (!runID.trim()) throw new Error("runID is required");
    for await (const { bucket, status } of this.subscribeState({ sessionID, signal })) {
      signal?.throwIfAborted();
      if (status !== "connected") continue;
      const result = selectTerminalRunResult(bucket, runID);
      if (result) return result;
    }
    signal?.throwIfAborted();
    throw new Error(`Run ${runID} observation ended before a terminal state was available`);
  }

  private async *subscribeState({ sessionID, signal, agent }: SessionTarget & {
    signal?: AbortSignal; agent?: AgentSessionViewTarget;
  }) {
    if (!sessionID.trim()) throw new Error("sessionID is required");
    if (agent) await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, signal);
    let libraryID: string | undefined;
    let cursor = 0;
    const query = agentQuery(agent);
    const client: SyncEventsClient = {
      sessions: { getState: async (id, options) => {
        const current = await this.library({ signal: options?.signal });
        if (libraryID !== undefined && current !== libraryID) {
          throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
        }
        libraryID = current;
        const snapshot = await this.sessions.getState(id, { ...options, ...query });
        // A reducer can retain an old view. Only the raw reply can verify recovery.
        if (snapshot.session.id !== sessionID || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < cursor)
          throw new Error("后台快照与当前会话不同步。");
        return snapshot;
      } },
      events: {
        list: options => this.events.list({ ...options, ...query }),
        stream: options => this.events.stream({ ...options, ...query }),
      },
    };
    for await (const update of syncEvents(client, { sessionId: sessionID, signal, partView: "summary" })) {
      const bucket = update.state.buckets[sessionID];
      if (signal?.aborted || libraryID === undefined) return;
      if (!bucket?.session) throw new VykorApiError("会话已删除或不可用，请选择其他会话。", 404, null);
      cursor = update.state.lastSeq;
      yield {
        bucket,
        libraryID,
        session: bucket.session,
        status: update.source === "reconnecting" ? "reconnecting" : "connected",
        cursor,
        event: update.event,
      } as const;
    }
  }

  private async requireScopedReadsIfUsed(signal?: AbortSignal, minimum = 1, bind = true): Promise<void> {
    if (!this.transport.token || !SESSION_ACCESS_TOKEN_PATTERN.test(this.transport.token)) return;
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[SESSION_ACCESS_FEATURE] ?? 0) < minimum)
      throw new VykorApiError("当前 daemon 版本不支持限权会话查询。请更新 daemon。", 426, null);
    if (bind && (capabilities.features[SESSION_ACCESS_FEATURE] ?? 0) >= 2) {
      const response = await this.transport.request<{ id: string }>("/session-sidebar/library", { signal });
      if (typeof response.id !== "string" || !response.id) throw new Error("Invalid session library identity");
      this.rememberLibrary(response.id);
    }
  }
}

function creationFeature(input: Pick<OrdinarySessionCreateInput, "effort" | "permissionMode" | "workMode">): number {
  return input.effort !== undefined || input.permissionMode !== undefined || input.workMode !== undefined ? 2 : 1;
}

function promptFeature(input: Pick<OrdinaryPromptInput, "appContextIDs" | "appContextCaptureID" | "attachmentDraftIDs" | "attachments" | "interactiveUiEnabled" | "items">): number {
  return input.appContextIDs !== undefined || input.appContextCaptureID !== undefined || input.attachmentDraftIDs !== undefined || input.attachments !== undefined ||
    input.interactiveUiEnabled !== undefined ||
    input.items?.some(item => item.type !== "text") ? 2 : 1;
}
