import type {
  GitReviewChangesOptions, GitReviewChangesResult, GitReviewFileDiffOptions, GitReviewFileDiffResult,
  GitReviewRepositoryResult, HookInfo,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };

export class DevelopmentResource {
  constructor(private readonly transport: HttpTransport) {}

  async listHooks({ cwd, sessionId, signal }: { cwd: string; sessionId?: string; signal?: AbortSignal }): Promise<HookInfo[]> {
    const { hooks } = await this.transport.request<{ hooks: HookInfo[] }>(
      "/hooks", { query: { cwd, sessionId }, signal },
    );
    return hooks;
  }

  async getGitDiff({ cwd, full, signal }: { cwd: string; full?: boolean; signal?: AbortSignal }): Promise<string> {
    const { output } = await this.transport.request<{ output: string }>(
      "/git/diff", { query: { cwd, full }, signal },
    );
    return output;
  }

  async getGitBranch({ cwd, list, signal }: { cwd: string; list?: boolean; signal?: AbortSignal }): Promise<string> {
    const { output } = await this.transport.request<{ output: string }>(
      "/git/branch", { query: { cwd, list }, signal },
    );
    return output;
  }

  async getGitStatus({ cwd, signal }: { cwd: string; signal?: AbortSignal }): Promise<string> {
    const { output } = await this.transport.request<{ output: string }>(
      "/git/status", { query: { cwd }, signal },
    );
    return output;
  }

  async gitCommit(input: { cwd: string; message: string }, options: RequestOptions = {}): Promise<string> {
    const { output } = await this.transport.request<{ output: string }>(
      "/git/commit", { method: "POST", body: input, signal: options.signal },
    );
    return output;
  }

  isRepository({ sessionId }: { sessionId: string }, options: RequestOptions = {}): Promise<GitReviewRepositoryResult> {
    return this.transport.request("/git/workspace", { query: { sessionId }, signal: options.signal });
  }

  changes(
    { sessionId, scope, ignoreWhitespace }: GitReviewChangesOptions & { sessionId: string },
    options: RequestOptions = {},
  ): Promise<GitReviewChangesResult> {
    return this.transport.request("/git/changes", {
      query: { sessionId, scope, ignoreWhitespace }, signal: options.signal,
    });
  }

  fileDiff(
    { sessionId, path, status, scope, ignoreWhitespace }: GitReviewFileDiffOptions & { sessionId: string; path: string },
    options: RequestOptions = {},
  ): Promise<GitReviewFileDiffResult> {
    return this.transport.request("/git/file-diff", {
      query: { sessionId, path, status, scope, ignoreWhitespace }, signal: options.signal,
    });
  }
}
