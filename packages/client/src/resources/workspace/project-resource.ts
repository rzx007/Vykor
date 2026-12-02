import { decodeClearedSessionWorktreeBinding } from "@vykor/protocol";
import type {
  ClearSessionWorktreeBindingInput, ManagedProjectInspection, ManagedProjectRecord, ProjectGitState, SessionRecord,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };
type BranchInput = { path: string; branch: string };

export class ProjectResource {
  constructor(private readonly transport: HttpTransport) {}

  async list({ includeArchived, signal }: { includeArchived?: boolean; signal?: AbortSignal } = {}): Promise<ManagedProjectRecord[]> {
    const { projects } = await this.transport.request<{ projects: ManagedProjectRecord[] }>(
      "/projects", { query: { includeArchived }, signal },
    );
    return projects;
  }

  async init(input: { cwd: string }, options: RequestOptions = {}): Promise<string> {
    const { report } = await this.transport.request<{ report: string }>(
      "/project/init", { method: "POST", body: input, signal: options.signal },
    );
    return report;
  }

  inspect({ path }: { path: string }, options: RequestOptions = {}): Promise<ManagedProjectInspection> {
    return this.transport.request("/projects/inspect", { method: "POST", body: { path }, signal: options.signal });
  }

  rename({ projectId, name }: { projectId: string; name: string }, options: RequestOptions = {}): Promise<ManagedProjectRecord> {
    return this.patch(projectId, { name }, options);
  }

  setPinned({ projectId, pinned }: { projectId: string; pinned: boolean }, options: RequestOptions = {}): Promise<ManagedProjectRecord> {
    return this.patch(projectId, { pinned }, options);
  }

  setDefaultShell(
    { projectId, defaultShell }: { projectId: string; defaultShell: string | null },
    options: RequestOptions = {},
  ): Promise<ManagedProjectRecord> {
    return this.patch(projectId, { defaultShell }, options);
  }

  async rebind({ projectId, path }: { projectId: string; path: string }, options: RequestOptions = {}): Promise<ManagedProjectRecord> {
    const { project } = await this.transport.request<{ project: ManagedProjectRecord }>(
      `${projectPath(projectId)}/rebind`, { method: "POST", body: { path }, signal: options.signal },
    );
    return project;
  }

  async archive({ projectId }: { projectId: string }, options: RequestOptions = {}): Promise<ManagedProjectRecord> {
    const { project } = await this.transport.request<{ project: ManagedProjectRecord }>(
      projectPath(projectId), { method: "DELETE", signal: options.signal },
    );
    return project;
  }

  gitState({ path }: { path: string }, options: RequestOptions = {}): Promise<ProjectGitState> {
    return this.transport.request("/projects/git", { query: { path }, signal: options.signal });
  }

  checkoutBranch(input: BranchInput, options: RequestOptions = {}): Promise<ManagedProjectInspection> {
    return this.transport.request("/projects/branches/checkout", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  createBranch(input: BranchInput, options: RequestOptions = {}): Promise<ManagedProjectInspection> {
    return this.transport.request("/projects/branches/create", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  async clearWorktreeBinding(
    { sessionId, ...body }: ClearSessionWorktreeBindingInput & { sessionId: string },
    options: RequestOptions = {},
  ): Promise<SessionRecord> {
    const { session } = await this.transport.request<{ session: SessionRecord }>(
      `/sessions/${encodeURIComponent(sessionId)}/worktree-cleared`,
      { method: "POST", body, signal: options.signal },
    );
    return decodeClearedSessionWorktreeBinding(session, sessionId);
  }

  private async patch(
    projectId: string,
    body: { name?: string; pinned?: boolean; defaultShell?: string | null },
    options: RequestOptions,
  ): Promise<ManagedProjectRecord> {
    const { project } = await this.transport.request<{ project: ManagedProjectRecord }>(
      projectPath(projectId), { method: "PATCH", body, signal: options.signal },
    );
    return project;
  }
}

function projectPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}
