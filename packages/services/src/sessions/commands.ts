import type { SessionRecord, SessionStorage } from "@vykor/domain-contracts/sessions";
export interface CreateSessionInput {
  /** The daemon has reserved and verified this ordinary workspace. */
  ordinaryCreation?: true;
  id?: string;
  storage?: SessionStorage;
  parentId?: string;
  projectId?: string;
  cwd: string;
  title?: string;
  model: string;
  agent?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateSessionInput {
  title?: string;
  model?: string;
  agent?: string | null;
  metadata?: Record<string, unknown>;
}

/** Narrow maintenance input: clear only a matching, already-removed worktree binding. */
export interface ClearSessionWorktreeBindingInput {
  id: string;
  path: string;
  branch: string;
}

/** Durable daemon state tied to one exact session worktree binding. */
export interface SessionWorktreeCleanupState extends ClearSessionWorktreeBindingInput {
  disposable: boolean;
  status: "ready" | "removing" | "removed";
  identity?: { device: string; inode: string; created?: string };
  missing?: true;
}

export interface ListSessionsOptions {
  filter?: (session: SessionRecord) => boolean;
  cwd?: string;
  includeArchived?: boolean;
  limit?: number;
}
