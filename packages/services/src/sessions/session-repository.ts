import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDataRoot, getDesktopDataDir } from "@vykor/host-config/paths";
import { ORDINARY_PROMPT_ID_PATTERN } from "@vykor/domain-contracts/inputs";
import { eq } from "drizzle-orm";
import { ordinarySessionCreations } from "../session-runtime/schema.js";

import type { AppendEventInput } from "../conversations/commands.js";
import type { CreateSessionInput, ListSessionsOptions, UpdateSessionInput, ClearSessionWorktreeBindingInput, SessionWorktreeCleanupState } from "./commands.js";
import type { ProjectRecord, SessionEventRecord, SessionRecord } from "@vykor/domain-contracts/sessions";

import { atomicWrite } from "../database/transactions/atomic-write.js";
import type { StorageContext } from "../database/storage-context.js";
import {
  assertMutableSession,
  assertSession,
  clone,
  now,
} from "../session-runtime/persistence/store-state.js";

export interface SessionRepositoryOptions {
  storage: StorageContext;
  projects?: {
    get(id: string): ProjectRecord | undefined;
    inspect(path: string): ProjectRecord | undefined;
  };
  appendEvent?: (input: AppendEventInput) => SessionEventRecord;
  save?: () => void;
}

class SessionWorktreeBindingError extends Error {
  readonly code = "worktree_binding_conflict";
}

function isOutsideDirectory(pathFromRoot: string): boolean {
  return pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function matchesWorktree(value: Record<string, unknown> | undefined, expected: ClearSessionWorktreeBindingInput): boolean {
  return value?.id === expected.id && value.path === expected.path && value.branch === expected.branch;
}

function isRegisteredDesktopWorktree(input: CreateSessionInput, project: ProjectRecord, cwd: string): boolean {
  const desktop = input.metadata?.desktop as {
    settingsRoot?: unknown;
    worktree?: { id?: unknown; path?: unknown; branch?: unknown };
  } | undefined;
  const binding = desktop?.worktree;
  if (typeof binding?.id !== "string" || !binding.id ||
      typeof binding.branch !== "string" || !binding.branch ||
      typeof binding.path !== "string" || relative(cwd, binding.path) !== "" ||
      typeof desktop?.settingsRoot !== "string" || relative(project.path, desktop.settingsRoot) !== "") return false;
  try {
    const registry = JSON.parse(readFileSync(join(getDesktopDataDir(), "git-settings.json"), "utf8")) as {
      version?: unknown;
      worktrees?: unknown;
    } | null;
    if (registry?.version !== 1 || !Array.isArray(registry.worktrees)) return false;
    const managedRoot = join(realpathSync(getDataRoot()), "worktrees");
    const fromRoot = relative(managedRoot, realpathSync(cwd));
    if (!fromRoot || isOutsideDirectory(fromRoot)) return false;
    return registry.worktrees.some((entry) =>
      entry?.id === binding.id && entry.projectId === project.id && entry.branch === binding.branch &&
      entry.sessionId === undefined && typeof entry.path === "string" && relative(cwd, entry.path) === "" &&
      typeof entry.projectPath === "string" && relative(project.path, entry.projectPath) === ""
    );
  } catch {
    return false;
  }
}

export class SessionRepository {
  private readonly storage: StorageContext;
  private readonly projects?: {
    get(id: string): ProjectRecord | undefined;
    inspect(path: string): ProjectRecord | undefined;
  };
  private readonly appendEvent?: (input: AppendEventInput) => SessionEventRecord;
  private readonly saveChanges?: () => void;

  constructor(options: StorageContext | SessionRepositoryOptions) {
    if ("state" in options) {
      this.storage = options;
    } else {
      this.storage = options.storage;
      this.projects = options.projects;
      this.appendEvent = options.appendEvent;
      this.saveChanges = options.save;
    }
  }

  getOrdinaryCreation(id: string) {
    return this.storage.database.orm.select().from(ordinarySessionCreations)
      .where(eq(ordinarySessionCreations.id, id)).get();
  }

  reserveOrdinaryCreation(plan: typeof ordinarySessionCreations.$inferInsert): void {
    this.storage.atomic(() => this.storage.database.orm.insert(ordinarySessionCreations).values(plan).run());
  }

  create(input: CreateSessionInput): SessionRecord {
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const id = input.id ?? randomUUID();
      const plan = input.ordinaryCreation ? this.getOrdinaryCreation(id) : undefined;
      if (ORDINARY_PROMPT_ID_PATTERN.test(id) &&
          (!plan || plan.completed || input.parentId || input.storage === "memory" || plan.cwd !== input.cwd))
        throw new Error("Session ID is reserved for ordinary session creation");
      if (this.storage.state.sessions[id])
        throw new Error(`Session already exists: ${id}`);
      const timestamp = now();
      const parent = input.parentId ? this.storage.state.sessions[input.parentId] : undefined;
      if (parent?.storage === "memory" && input.storage === "sqlite") {
        throw new Error("A temporary chat cannot own a persistent child chat");
      }
      const storage = input.storage ?? parent?.storage ?? "sqlite";
      const { memorySessionNonce: _, ...metadata } = input.metadata ?? {};
      if (storage === "memory") metadata.memorySessionNonce = randomUUID();
      const projectId =
        input.projectId ??
        (input.parentId
          ? this.storage.state.sessions[input.parentId]?.projectId
          : undefined);
      const project = projectId
        ? this.projects?.get(projectId)
        : this.projects?.inspect(input.cwd);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const cwd = resolve(input.cwd);
      const cwdRelative = relative(project.path, cwd);
      const externalWorktree = !input.parentId && isOutsideDirectory(cwdRelative);
      if (externalWorktree) {
        const assigned = Object.values(this.storage.state.sessions).some((session) =>
          !session.parentId && session.projectId === project.id && relative(cwd, session.cwd) === ""
        );
        if (assigned || !(plan && plan.projectPath === project.path || isRegisteredDesktopWorktree(input, project, cwd)))
          throw new Error("Session cwd must be within the project directory");
      }
      const session: SessionRecord = {
        id,
        ...(input.parentId ? { parentId: input.parentId } : {}),
        projectId: project.id,
        cwd,
        ...(externalWorktree ? {} : { cwdRelative }),
        title: input.title ?? "",
        model: input.model,
        ...(input.agent ? { agent: input.agent } : {}),
        status: "idle",
        ...(storage === "memory" ? { storage: "memory" as const } : {}),
        metadata,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      this.storage.rollback?.capture(this.storage.state.sessions, id);
      this.storage.state.sessions[id] = session;
      this.storage.mutations.sessions.add(id);
      if (plan) this.storage.database.orm.update(ordinarySessionCreations)
        .set({ completed: true }).where(eq(ordinarySessionCreations.id, id)).run();
      this.appendEvent?.({
        type: "session.created",
        sessionId: id,
        payload: { session },
      });
      return clone(session);
    }, this.saveChanges);
  }

  update(sessionId: string, input: UpdateSessionInput): SessionRecord {
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const session = assertSession(this.storage.state, sessionId);
      assertMutableSession(session);
      const timestamp = now();
      this.storage.rollback?.capture(this.storage.state.sessions, sessionId);
      if (input.title !== undefined) session.title = input.title;
      if (input.model !== undefined) session.model = input.model;
      if (input.agent !== undefined) {
        if (input.agent === null) delete session.agent;
        else session.agent = input.agent;
      }
      if (input.metadata !== undefined) {
        const { memorySessionNonce: _, ...metadata } = input.metadata;
        if (session.storage === "memory") metadata.memorySessionNonce = session.metadata.memorySessionNonce;
        session.metadata = metadata;
      }
      session.updatedAt = timestamp;
      this.storage.mutations.sessions.add(sessionId);
      this.appendEvent?.({
        type: "session.updated",
        sessionId,
        payload: { session: clone(session) },
      });
      return clone(session);
    }, this.saveChanges);
  }

  /** This maintenance exception never unlocks ordinary edits to archived sessions. */
  getWorktreeCleanupState(sessionId: string): SessionWorktreeCleanupState | undefined {
    const session = this.storage.state.sessions[sessionId];
    const state = object(object(session?.metadata.desktop)?.worktreeCleanup);
    if (!state || typeof state.id !== "string" || typeof state.path !== "string" ||
        typeof state.branch !== "string" || typeof state.disposable !== "boolean" ||
        (state.status !== "ready" && state.status !== "removing" && state.status !== "removed")) return;
    return clone(state) as unknown as SessionWorktreeCleanupState;
  }

  recordWorktreeCleanupState(sessionId: string, state: SessionWorktreeCleanupState): void {
    atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const session = assertSession(this.storage.state, sessionId);
      const desktop = object(session.metadata.desktop);
      if (session.status !== "archived" || !matchesWorktree(object(desktop?.worktree), state) || state.status === "removed")
        throw new SessionWorktreeBindingError("Worktree binding changed before recording cleanup");
      this.storage.rollback?.capture(this.storage.state.sessions, sessionId);
      session.metadata = { ...session.metadata, desktop: { ...desktop, worktreeCleanup: clone(state) } };
      this.storage.mutations.sessions.add(sessionId);
    }, this.saveChanges);
  }

  clearWorktreeBinding(
    sessionId: string,
    expected: ClearSessionWorktreeBindingInput,
    cleanup?: SessionWorktreeCleanupState,
  ): SessionRecord {
    const session = assertSession(this.storage.state, sessionId);
    if (session.status !== "archived")
      throw new SessionWorktreeBindingError(
        "Only archived session worktree bindings can be cleared",
      );
    const desktop = session.metadata.desktop;
    if (desktop === undefined || desktop === null) return clone(session);
    if (typeof desktop !== "object" || Array.isArray(desktop))
      throw new SessionWorktreeBindingError(
        "Worktree binding metadata cannot be verified",
      );
    const fields = desktop as Record<string, unknown>;
    const current = fields.worktree;
    if (current === undefined || current === null) return clone(session);
    if (typeof current !== "object" || Array.isArray(current))
      throw new SessionWorktreeBindingError(
        "Worktree binding metadata cannot be verified",
      );
    const binding = current as Record<string, unknown>;
    if (!matchesWorktree(binding, expected))
      throw new SessionWorktreeBindingError(
        "Worktree binding changed; refresh before clearing it",
      );
    if (
      typeof expected.path !== "string" ||
      !isAbsolute(expected.path) ||
      expected.path.includes("\0")
    )
      throw new SessionWorktreeBindingError(
        "Worktree directory is not a verified absolute path",
      );
    let missing = false;
    try {
      lstatSync(expected.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new SessionWorktreeBindingError(
          "Cannot verify that the worktree directory was removed",
        );
      missing = true;
    }
    if (!missing)
      throw new SessionWorktreeBindingError(
        "Worktree directory still exists; retain its session binding",
      );
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      this.storage.rollback?.capture(this.storage.state.sessions, sessionId);
      const { worktree: _worktree, ...retained } = fields;
      session.metadata = { ...session.metadata, desktop: {
        ...retained,
        ...(cleanup && { worktreeCleanup: { ...cleanup, status: "removed" } satisfies SessionWorktreeCleanupState }),
      } };
      session.updatedAt = now();
      this.storage.mutations.sessions.add(sessionId);
      this.appendEvent?.({
        type: "session.updated",
        sessionId,
        payload: { session: clone(session) },
      });
      return clone(session);
    }, this.saveChanges);
  }

  beginArchive(sessionId: string): SessionRecord {
    const session = assertSession(this.storage.state, sessionId);
    if (session.status === "archived" || session.status === "closing")
      return clone(session);
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const timestamp = now();
      this.storage.rollback?.capture(this.storage.state.sessions, sessionId);
      session.status = "closing";
      session.updatedAt = timestamp;
      this.storage.mutations.sessions.add(sessionId);
      this.appendEvent?.({
        type: "session.closing",
        sessionId,
        payload: { sessionId },
      });
      return clone(session);
    }, this.saveChanges);
  }

  archive(sessionId: string): SessionRecord {
    const session = assertSession(this.storage.state, sessionId);
    if (session.status === "archived") return clone(session);
    return atomicWrite(this.storage, () => {
      this.storage.assertWritable();
      const timestamp = now();
      this.storage.rollback?.capture(this.storage.state.sessions, sessionId);
      session.status = "archived";
      session.updatedAt = timestamp;
      session.archivedAt = timestamp;
      this.storage.mutations.sessions.add(sessionId);
      this.appendEvent?.({
        type: "session.archived",
        sessionId,
        payload: { sessionId },
      });
      return clone(session);
    }, this.saveChanges);
  }

  get(sessionId: string): SessionRecord | undefined {
    const session = this.storage.state.sessions[sessionId];
    return session ? clone(session) : undefined;
  }

  list(options: ListSessionsOptions = {}): SessionRecord[] {
    const cwd = options.cwd ? resolve(options.cwd) : undefined;
    let sessions = Object.values(this.storage.state.sessions);
    if (options.filter) sessions = sessions.filter(options.filter);
    if (cwd) sessions = sessions.filter((session) => session.cwd === cwd);
    if (!options.includeArchived)
      sessions = sessions.filter((session) => session.status !== "archived");
    sessions = sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    if (options.limit !== undefined)
      sessions = sessions.slice(0, options.limit);
    return clone(sessions);
  }

  listChildren(
    parentId: string,
    options: { includeArchived?: boolean } = {},
  ): SessionRecord[] {
    assertSession(this.storage.state, parentId);
    return clone(
      Object.values(this.storage.state.sessions)
        .filter(
          (session) =>
            session.parentId === parentId &&
            (options.includeArchived || session.status !== "archived"),
        )
        .sort((a, b) => a.createdAt - b.createdAt),
    );
  }
}
