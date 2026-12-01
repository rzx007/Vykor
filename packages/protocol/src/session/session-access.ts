import type { SessionRecord } from "./session.js";

/** Classifies read targets only. The daemon still verifies their project against the grant. */
export function isOrdinarySessionReadTarget(session: Pick<SessionRecord, "storage" | "parentId" | "metadata">): boolean {
  if (session.storage === "memory") return false;
  if (!session.parentId) return true;
  const fork = session.metadata.fork;
  return !!fork && typeof fork === "object" && !Array.isArray(fork)
    && "sourceSessionId" in fork && fork.sourceSessionId === session.parentId
    && session.metadata.childId === undefined && session.metadata.origin !== "child_session";
}

/** The installed Desktop shell has a registered, non-opaque Chromium origin. */
export const DESKTOP_SESSION_ORIGIN = "vykor-desktop://app";
export const SESSION_ACCESS_FEATURE = "scopedSessionReads";
export const SESSION_ACCESS_TOKEN_PREFIX = "vks1_";
/** Reserve only daemon-issued token syntax. Older custom instance tokens with similar prefixes still work. */
export const SESSION_ACCESS_TOKEN_PATTERN = /^vks1_[0-9a-f]{64}$/;
export const SESSION_READ_OPERATIONS = [
  "list", "search", "projects", "file.list", "file.readText",
  "library", "snapshot", "messagePart", "eventReplay", "subscribe",
] as const;

export interface SessionAccessInput {
  /** Omit to snapshot the current project IDs unless allRegisteredProjects is set. */
  projectIds?: string[];
  /** Allow current and future registered projects. Cannot be combined with projectIds. */
  allRegisteredProjects?: true;
  includeUnassigned?: boolean;
  ttlSeconds?: number;
  origin?: string;
}

export interface SessionAccessGrant {
  id: string;
  token: string;
  expiresAt: number;
  /** Project IDs at issuance. When allRegisteredProjects is true, the daemon checks the current registry. */
  projectIds: string[];
  allRegisteredProjects?: true;
  includeUnassigned: boolean;
  operations: typeof SESSION_READ_OPERATIONS;
}
