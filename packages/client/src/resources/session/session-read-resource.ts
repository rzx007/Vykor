import {
  SESSION_ACCESS_FEATURE,
  SESSION_ACCESS_TOKEN_PATTERN,
  type ProjectRecord,
  type SearchSessionsOptions,
} from "@vykor/protocol";
import type { ListSessionsOptions } from "../../types/index.js";
import { VykorApiError, type HttpTransport } from "../../transport/http-transport.js";
import type { SessionResource } from "./session-resource.js";
import { syncEvents, type SyncEventsClient } from "../../state/sync.js";
import {
  selectSessionInputs, selectSessionOrderedMessages, selectSessionParts,
  selectSessionPermissions, selectSessionRuns, selectSessionTasks,
} from "../../state/selectors.js";
import type { SessionEventRecord, SessionRecord } from "../../types/index.js";

type RequestOptions = { signal?: AbortSignal };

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

  messagePart({ sessionID, messageID, partID }: { sessionID: string; messageID: string; partID: string }, options: RequestOptions = {}) {
    return this.sessions.getMessagePart(sessionID, messageID, partID, options);
  }

  /** Snapshot first, then authorised events for exactly one session. */
  async *subscribe({ sessionID, signal }: { sessionID: string; signal?: AbortSignal }): AsyncIterable<SessionSubscriptionView> {
    if (!sessionID.trim()) throw new Error("sessionID is required");
    let libraryID: string | undefined;
    const client: SyncEventsClient = {
      sessions: { getState: async (id, options) => {
        const current = await this.library({ signal: options?.signal });
        if (libraryID !== undefined && current !== libraryID) {
          throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
        }
        libraryID = current;
        return this.sessions.getState(id, options);
      } },
      events: this.events,
    };
    for await (const update of syncEvents(client, { sessionId: sessionID, signal, partView: "summary" })) {
      const bucket = update.state.buckets[sessionID];
      if (signal?.aborted || libraryID === undefined) return;
      if (!bucket?.session) throw new VykorApiError("会话已删除或不可用，请选择其他会话。", 404, null);
      yield {
        libraryID,
        session: bucket.session,
        status: update.source === "reconnecting" ? "reconnecting" : "connected",
        cursor: update.state.lastSeq,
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
