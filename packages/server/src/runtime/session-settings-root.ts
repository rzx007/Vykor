import { isAbsolute } from "node:path";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import type { SessionStore } from "@vykor/services";

/** The registered owner can differ from the active cwd of a task worktree or subdirectory. */
export function sessionProjectSkillRoot(projects: Pick<SessionStore["projects"], "get">, session: SessionRecord): string | undefined {
  const project = session.projectId ? projects.get(session.projectId) : undefined;
  return project && project.archivedAt === undefined ? project.path : undefined;
}

/** A task worktree executes in its own cwd but keeps its owning project's settings. */
export function sessionSettingsRoot(session: SessionRecord): string {
  const desktop = session.metadata?.desktop;
  if (!desktop || typeof desktop !== "object" || Array.isArray(desktop)) return session.cwd;
  const path = (desktop as Record<string, unknown>).settingsRoot;
  return typeof path === "string" && isAbsolute(path) ? path : session.cwd;
}
