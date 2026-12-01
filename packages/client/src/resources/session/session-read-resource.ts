import {
  SESSION_ACCESS_FEATURE,
  SESSION_ACCESS_TOKEN_PATTERN,
  type ProjectRecord,
  type SearchSessionsOptions,
} from "@vykor/protocol";
import type { ListSessionsOptions } from "../../types/index.js";
import { VykorApiError, type HttpTransport } from "../../transport/http-transport.js";
import type { SessionResource } from "./session-resource.js";

type RequestOptions = { signal?: AbortSignal };

/** Read queries with object parameters and separate HTTP request options. */
export class SessionReadResource {
  constructor(
    private readonly sessions: SessionResource,
    private readonly transport: HttpTransport,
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

  private async requireScopedReadsIfUsed(signal?: AbortSignal): Promise<void> {
    if (!this.transport.token || !SESSION_ACCESS_TOKEN_PATTERN.test(this.transport.token)) return;
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[SESSION_ACCESS_FEATURE] ?? 0) < 1)
      throw new VykorApiError("当前 daemon 版本不支持限权会话查询。请更新 daemon。", 426, null);
  }
}
