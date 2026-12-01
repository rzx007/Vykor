import {
  ORDINARY_PROMPT_FEATURE,
  ORDINARY_CREATE_FEATURE,
  ORDINARY_CONTROL_FEATURE,
  SESSION_ACCESS_FEATURE,
  SESSION_ACCESS_TOKEN_PATTERN,
  type ProjectRecord,
  type SearchSessionsOptions,
  type OrdinaryPromptReceipt,
  type OrdinaryPromptReconciliation,
  type SessionWriteOperation,
  type OrdinarySessionCreateInput,
  type OrdinarySessionCreation,
  type OrdinarySessionCreationReconciliation,
  type OrdinarySessionModels,
} from "@vykor/protocol";
import type { AdmitClientPromptInput, ListSessionsOptions } from "../../types/index.js";
import { VykorApiError, type HttpTransport } from "../../transport/http-transport.js";
import type { SessionResource } from "./session-resource.js";
import type { PermissionResource } from "../configuration/permission-resource.js";
import { syncEvents, type SyncEventsClient } from "../../state/sync.js";
import {
  selectSessionInputs, selectSessionOrderedMessages, selectSessionParts,
  selectSessionPermissions, selectSessionRuns, selectSessionTasks,
} from "../../state/selectors.js";
import type { SessionEventRecord, SessionRecord } from "../../types/index.js";

type RequestOptions = { signal?: AbortSignal };

export type OrdinaryPromptInput = {
  sessionID: string;
  inputID?: string;
  libraryID?: string;
} & Pick<AdmitClientPromptInput, "delivery" | "expectedActiveRunId" | "outputSchema">
  & ({ text: string; items?: never } | { items: AdmitClientPromptInput["items"]; text?: never });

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
  ) {}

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
    libraryID?: string; operations: SessionWriteOperation[]; outsideProject?: boolean;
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

  async create({ sessionID, ...input }: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreation> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal);
    return this.transport.request("/sessions", { ...options, method: "POST", body: { ...input, id: sessionID } });
  }

  async reconcileCreation({ sessionID, ...input }: OrdinarySessionCreateInput, options: RequestOptions = {}): Promise<OrdinarySessionCreationReconciliation> {
    await this.requireOrdinaryFeature(ORDINARY_CREATE_FEATURE, options.signal);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/creation/reconcile`,
      { ...options, method: "POST", body: { ...input, id: sessionID } });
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
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal);
    const { sessionID, inputID = "ordinary-" + globalThis.crypto.randomUUID(), libraryID, text, items, ...delivery } = input;
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, libraryID: libraryID ?? await this.library(options), items: items ?? [{ type: "text", text }] },
    });
  }

  async reconcilePrompt({ sessionID, inputID, libraryID, text, items, ...delivery }:
    OrdinaryPromptInput & { inputID: string; libraryID: string }, options: RequestOptions = {}): Promise<OrdinaryPromptReconciliation> {
    await this.requireOrdinaryFeature(ORDINARY_PROMPT_FEATURE, options.signal);
    return this.transport.request(`/sessions/${encodeURIComponent(sessionID)}/prompts/${encodeURIComponent(inputID)}/reconcile`, {
      ...options, method: "POST",
      body: { ...delivery, id: inputID, libraryID, items: items ?? [{ type: "text", text }] },
    });
  }

  private async requireOrdinaryFeature(feature: string, signal?: AbortSignal): Promise<void> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if (!capabilities.features[feature])
      throw new VykorApiError("当前 daemon 版本缺少所需的普通会话操作。请更新 daemon。", 426, null);
    if (!this.transport.token || !SESSION_ACCESS_TOKEN_PATTERN.test(this.transport.token))
      throw new VykorApiError("普通会话发送需要限权凭据。", 403, null);
  }

  messagePart({ sessionID, messageID, partID }: { sessionID: string; messageID: string; partID: string }, options: RequestOptions = {}) {
    return this.sessions.getMessagePart(sessionID, messageID, partID, options);
  }

  /** Snapshot first, then authorised events for exactly one session. */
  async *subscribe({ sessionID, signal }: { sessionID: string; signal?: AbortSignal }): AsyncIterable<SessionSubscriptionView> {
    if (!sessionID.trim()) throw new Error("sessionID is required");
    let libraryID: string | undefined;
    let cursor = 0;
    const client: SyncEventsClient = {
      sessions: { getState: async (id, options) => {
        const current = await this.library({ signal: options?.signal });
        if (libraryID !== undefined && current !== libraryID) {
          throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
        }
        libraryID = current;
        const snapshot = await this.sessions.getState(id, options);
        // A reducer can retain an old view. Only the raw reply can verify recovery.
        if (snapshot.session.id !== sessionID || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < cursor)
          throw new Error("后台快照与当前会话不同步。");
        return snapshot;
      } },
      events: this.events,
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
