import { ProtocolDataError } from "@vykor/protocol";
import type {
  ManagedGitWorktree, ManagedProjectInspection, ManagedProjectRecord, ProjectGitState,
  ProjectGitSettings, ProjectGitSettingsInput, UpdateProjectGitIdentityInput,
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

  gitSettings({ projectId, environment }: ProjectGitSettingsInput, options: RequestOptions = {}): Promise<ProjectGitSettings> {
    return this.transport.request("/projects/git/settings", { query: { projectId, environment }, signal: options.signal });
  }

  updateGitIdentity(input: UpdateProjectGitIdentityInput, options: RequestOptions = {}): Promise<ProjectGitSettings> {
    return this.transport.request("/projects/git/identity", { method: "PATCH", body: input, signal: options.signal });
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

  async listWorktrees(options: RequestOptions = {}): Promise<ManagedGitWorktree[]> {
    const result = await this.transport.request<{ worktrees: ManagedGitWorktree[] }>("/worktrees", options);
    if (!Array.isArray(result?.worktrees)) throw new ProtocolDataError("Worktree list must contain worktrees", "worktrees");
    return result.worktrees;
  }

  async cleanupWorktree({ id }: { id: string }, options: RequestOptions = {}): Promise<void> {
    const result = await this.transport.request<{ removed: boolean }>(
      `/worktrees/${encodeURIComponent(id)}/cleanup`, { ...options, method: "POST", body: {} },
    );
    if (result?.removed !== true) throw new ProtocolDataError("Worktree cleanup was not confirmed", "removed");
  }

  async setWorktreeDisposable({ id, disposable }: { id: string; disposable: boolean }, options: RequestOptions = {}): Promise<void> {
    await this.transport.requestResponse(
      `/worktrees/${encodeURIComponent(id)}/disposable`,
      { ...options, method: "PATCH", body: JSON.stringify({ disposable }), headers: { "content-type": "application/json" } },
    );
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
