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
  type OrdinarySessionCreateInput,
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
import {
  selectSessionInputs, selectSessionOrderedMessages, selectSessionParts,
  selectSessionPermissions, selectSessionRuns, selectSessionTasks,
} from "../../state/selectors.js";
import type { SessionEventRecord, SessionRecord } from "../../types/index.js";

type RequestOptions = { signal?: AbortSignal };
type SessionTarget = { sessionID: string };
type SessionWriteTarget = SessionTarget & { libraryID: string };
type TemporarySessionTarget = SessionWriteTarget & { clientID: string };
type WorkspaceTarget = { projectId?: string; sessionID?: string };

export type OrdinaryPromptInput = {
  sessionID: string;
  inputID?: string;
  libraryID?: string;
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

/** Read queries with object parameters and separate HTTP request options. */
export class SessionReadResource {
  constructor(
    private readonly sessions: SessionResource,
    private readonly transport: HttpTransport,
    private readonly events: SyncEventsClient["events"],
    private readonly permissions: PermissionResource,
    private readonly sse: SseTransport,
  ) {}

  /** Baseline of permitted sessions, then changes. Reconnects start with a fresh baseline. */
  async *activity(options: RequestOptions = {}): AsyncIterable<SessionActivityUpdate> {
    const capabilities = await this.transport.ensureProtocol(options.signal);
    if (!capabilities.features[SESSION_ACTIVITY_FEATURE])
      throw new VykorApiError("当前 daemon 版本不支持限权会话活动。", 501, null);
    let libraryID: string | undefined;
    let cursor = -1;
    for await (const update of this.sse.stream<SessionActivityUpdate>(
      this.transport.resolveUrl("/session-sidebar/activity"),
      { signal: options.signal, reconnect: true, idleTimeoutMs: 35_000 },
    )) {
      options.signal?.throwIfAborted();
      if (!update || typeof update.libraryID !== "string" || !update.libraryID ||
        !Number.isSafeInteger(update.cursor) || update.cursor < 0 || !Array.isArray(update.sessions) ||
        (update.delivery !== "baseline" && update.delivery !== "live") ||
        (libraryID === undefined && update.delivery !== "baseline"))
        throw new Error("会话活动数据无效。");
      if (libraryID !== undefined && update.libraryID !== libraryID)
        throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
      libraryID = update.libraryID;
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
    await this.requireScopedReadsIfUsed(options.signal, 2);
    const response = await this.transport.request<{ id: string }>("/session-sidebar/library", options);
    if (typeof response.id !== "string" || !response.id) throw new Error("Invalid session library identity");
    return response.id;
  }

  async writeAccess(options: RequestOptions = {}): Promise<{
    libraryID?: string; clientID?: string; operations: SessionWriteOperation[]; outsideProject?: boolean;
  }> {
    const capabilities = await this.transport.ensureProtocol(options.signal);
    if (!capabilities.features[ORDINARY_PROMPT_FEATURE]) return { operations: [] };
    return this.transport.request("/session-sidebar/write-access", options);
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

  fork({ forkID = "fork-" + globalThis.crypto.randomUUID(), ...input }: SessionWriteTarget & {
    forkID?: string; beforeMessageId?: string; afterMessageId?: string; copyHistory?: boolean;
  }, options: RequestOptions = {}) {
    const request = { ...input, forkID };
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

  async goalRequest({ sessionID, requestID }: SessionTarget & { requestID: string }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<{ request: { status: string } | null }>(
      `/sessions/${encodeURIComponent(sessionID)}/goal-requests/${encodeURIComponent(requestID)}`, options,
    ).then(result => result.request);
  }

  async listWorkflows({ sessionID }: SessionTarget, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request<JobListResult>(`/sessions/${encodeURIComponent(sessionID)}/workflows`, options);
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

  private async writeOperation<T>(path: string, { sessionID, ...body }: SessionWriteTarget, options: RequestOptions): Promise<T> {
    await this.requireOrdinaryFeature(ORDINARY_SESSION_OPERATIONS_FEATURE, options.signal);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/${path}`, { ...options, method: "POST", body });
  }

  async create({ sessionID, ...input }: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal, creationFeature(input));
    return this.transport.request("/sessions", { ...options, method: "POST", body: { ...input, id: sessionID } });
  }

  async reconcileCreation({ sessionID, ...input }: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreationReconciliation> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal, creationFeature(input));
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/creation/reconcile`,
      { ...options, method: "POST", body: { ...input, id: sessionID } });
  }

  async createTemporary({ sessionID, libraryID, clientID, projectId }: TemporarySessionTarget & { projectId: string }, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    return this.transport.request("/sessions/temporary", {
      ...options, method: "POST", body: { id: sessionID, libraryID, clientID, projectId },
    });
  }

  async forkSideChat({ parentSessionID, sessionID, libraryID, clientID }: TemporarySessionTarget & { parentSessionID: string }, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    return this.transport.request(`/sessions/${encodeURIComponent(parentSessionID)}/side-chat`, {
      ...options, method: "POST", body: { id: sessionID, libraryID, clientID },
    });
  }

  async temporaryStatus({ sessionID, libraryID, clientID, parentSessionID }: TemporarySessionTarget & { parentSessionID?: string }, options: RequestOptions = {}): Promise<TemporarySessionStatus> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/temporary/status`, {
      ...options, query: { libraryID, clientID, parentId: parentSessionID },
    });
  }

  async destroyTemporary({ sessionID, libraryID, clientID, parentSessionID }: TemporarySessionTarget & { parentSessionID?: string }, options: RequestOptions = {}): Promise<{ status: "destroyed" }> {
    await this.requireOrdinaryFeature(AUXILIARY_SESSION_FEATURE, options.signal, 2);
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
    sessionID: string; inputID: string; libraryID: string; queuedRunId: string; expectedActiveRunId: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.promoteQueuedPrompt(sessionID, inputID, input, options);
  }

  async cancelQueuedPrompt({ sessionID, inputID, ...input }: {
    sessionID: string; inputID: string; libraryID: string; queuedRunId: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.cancelQueuedPrompt(sessionID, inputID, input, options);
  }

  async interrupt({ sessionID, ...input }: { sessionID: string; libraryID: string; expectedRunId: string }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.sessions.interrupt(sessionID, { ...input, ...options });
  }

  async replyPermission({ requestID, ...input }: {
    sessionID: string; requestID: string; runID: string; libraryID: string;
    status: "approved" | "denied"; decision?: "once"; answer?: string;
  }, options: RequestOptions = {}) {
    await this.requireOrdinaryFeature(ORDINARY_CONTROL_FEATURE, options.signal);
    return this.permissions.reply(requestID, input, options);
  }

  async prompt(input: OrdinaryPromptInput, options: RequestOptions = {}): Promise<OrdinaryPromptReceipt> {
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal, promptFeature(input));
    const { sessionID, inputID = "ordinary-" + globalThis.crypto.randomUUID(), libraryID, text, items, ...delivery } = input;
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, libraryID: libraryID ?? await this.library(options), items: items ?? [{ type: "text", text }] },
    });
  }

  async reconcilePrompt({ sessionID, inputID, libraryID, text, items, ...delivery }:
    OrdinaryPromptInput & { inputID: string; libraryID: string }, options: RequestOptions = {}): Promise<OrdinaryPromptReconciliation> {
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal, promptFeature({ ...delivery, items }));
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts/${encodeURIComponent(inputID)}/reconcile`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, libraryID, items: items ?? [{ type: "text", text }] },
    });
  }

  private async requireOrdinaryFeature(feature: string, signal?: AbortSignal, minimum = 1): Promise<void> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[feature] ?? 0) < minimum)
      throw new VykorApiError("当前 daemon 版本缺少所需的普通会话操作。请更新 daemon。", 426, null);
    if (!this.transport.token || !SESSION_ACCESS_TOKEN_PATTERN.test(this.transport.token))
      throw new VykorApiError("普通会话操作需要限权凭据。", 403, null);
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
  async *subscribe({ sessionID, signal, agent }: {
    sessionID: string; signal?: AbortSignal; agent?: AgentSessionViewTarget;
  }): AsyncIterable<SessionSubscriptionView> {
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
        libraryID,
        session: bucket.session,
        status: update.source === "reconnecting" ? "reconnecting" : "connected",
        cursor,
        event: update.event,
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

  private async requireScopedReadsIfUsed(signal?: AbortSignal, minimum = 1): Promise<void> {
    if (!this.transport.token || !SESSION_ACCESS_TOKEN_PATTERN.test(this.transport.token)) return;
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[SESSION_ACCESS_FEATURE] ?? 0) < minimum)
      throw new VykorApiError("当前 daemon 版本不支持限权会话查询。请更新 daemon。", 426, null);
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
