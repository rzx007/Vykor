import type { PermissionRequestRecord, SessionRecord } from "./records.js";

/** Classifies read targets only. The daemon still verifies their project against the grant. */
export function isOrdinarySessionReadTarget(session: Pick<SessionRecord, "storage" | "parentId" | "metadata">): boolean {
  if (session.storage === "memory") return false;
  if (!session.parentId) return true;
  const fork = session.metadata.fork;
  return !!fork && typeof fork === "object" && !Array.isArray(fork)
    && "sourceSessionId" in fork && fork.sourceSessionId === session.parentId
    && session.metadata.childId === undefined && session.metadata.origin !== "child_session";
}

export const SESSION_READ_OPERATIONS = [
  "list", "search", "projects", "file.list", "file.readText",
  "library", "snapshot", "messagePart", "eventReplay", "subscribe",
  "models", "composer.catalog", "session.usage", "goal.read", "workflow.read",
] as const;

export const SESSION_BUSINESS_OPERATIONS = [
  "session.rename", "session.pin", "session.configure", "session.fork",
  "session.archive", "session.delete", "session.compact", "prompt.edit",
  "goal.write", "workflow.cancel",
] as const;

export const SESSION_WRITE_OPERATIONS = [
  "auxiliary.destroy",
  "prompt", "prompt.reconcile", "create", "create.reconcile", "prompt.steer", "prompt.promote", "prompt.cancel", "interrupt", "permission.reply",
  ...SESSION_BUSINESS_OPERATIONS,
] as const;

export type SessionWriteOperation = (typeof SESSION_WRITE_OPERATIONS)[number];

export interface SessionAccessInput {
  /** Trusted issuer's client identity, retained when overlapping grants renew the same client. */
  clientId?: string;
  /** Omit to snapshot the current project IDs unless allRegisteredProjects is set. */
  projectIds?: string[];
  /** Allow current and future registered projects. Cannot be combined with projectIds. */
  allRegisteredProjects?: true;
  includeUnassigned?: boolean;
  allowManagedOutsideProject?: boolean;
  ttlSeconds?: number;
  origin?: string;
  readDesktopExtensions?: boolean;
  operations?: SessionWriteOperation[];
}

export interface SessionAccessGrant {
  id: string;
  token: string;
  expiresAt: number;
  /** Project IDs at issuance. When allRegisteredProjects is true, the daemon checks the current registry. */
  projectIds: string[];
  allRegisteredProjects?: true;
  includeUnassigned: boolean;
  allowManagedOutsideProject?: true;
  readDesktopExtensions?: true;
  operations: readonly ((typeof SESSION_READ_OPERATIONS)[number] | SessionWriteOperation)[];
}

export function isOrdinarySessionTool(toolName: string): boolean {
  return !["Browser", "BrowserDeveloper", "Computer", "McpConfigure", "PluginInstall"].includes(toolName);
}

/** Reads the saved tool request's reply target. Desktop Computer uses its private host route. */
export function desktopPermissionReplyTarget(
  request: Pick<PermissionRequestRecord, "sessionId" | "runId" | "toolName" | "payload">,
): { sessionID: string; runID: string } | undefined {
  if (request.toolName === "Computer" || request.payload.computerApproval === true) return;
  const { childSessionId, childRunId } = request.payload;
  if (childSessionId === undefined && childRunId === undefined && request.runId)
    return { sessionID: request.sessionId, runID: request.runId };
  if (!request.runId && typeof childSessionId === "string" && childSessionId && childSessionId !== request.sessionId &&
      typeof childRunId === "string" && childRunId)
    return { sessionID: childSessionId, runID: childRunId };
  return undefined;
}
