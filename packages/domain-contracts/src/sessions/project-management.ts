import type { ProjectRecord } from "./records.js";

export type ManagedProjectRecord = ProjectRecord & { available: boolean };

export interface ProjectGitState {
  git: boolean;
  branch: string | null;
  branches: string[];
}

export type ManagedProjectInspection = ProjectGitState & { project: ManagedProjectRecord };
