import type { ProjectRecord } from "./records.js";

export type ManagedProjectRecord = ProjectRecord & { available: boolean };

export interface ProjectGitState {
  git: boolean;
  branch: string | null;
  branches: string[];
}

export type ManagedProjectInspection = ProjectGitState & { project: ManagedProjectRecord };

export interface ManagedGitWorktree {
  id: string;
  projectId: string;
  projectPath: string;
  path: string;
  branch: string;
  sessionId?: string;
  task?: string;
  bytes: number | null;
  dirty: boolean | null;
  active: boolean;
  preserved: boolean;
  disposable: boolean;
  cleanupAllowed: boolean;
  directoryRemoved?: boolean;
  reason?: string;
}
