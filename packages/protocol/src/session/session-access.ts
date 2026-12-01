import type { SessionRecord } from "./session.js";
import type { PermissionRequestRecord } from "@vykor/domain-contracts/sessions";
import { isOrdinarySessionTool } from "@vykor/domain-contracts/sessions";
export { ORDINARY_PROMPT_ID_PATTERN } from "@vykor/domain-contracts/inputs";
export { SESSION_READ_OPERATIONS, SESSION_WRITE_OPERATIONS } from "@vykor/domain-contracts/sessions";
export type { SessionAccessInput, SessionAccessGrant, SessionWriteOperation } from "@vykor/domain-contracts/sessions";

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
export const ORDINARY_PROMPT_FEATURE = "ordinarySessionPrompt";
export const SESSION_ACCESS_TOKEN_PREFIX = "vks1_";
/** Reserve only daemon-issued token syntax. Older custom instance tokens with similar prefixes still work. */
export const SESSION_ACCESS_TOKEN_PATTERN = /^vks1_[0-9a-f]{64}$/;
export const ORDINARY_CREATE_FEATURE = "ordinarySessionCreate";
export const ORDINARY_CONTROL_FEATURE = "ordinarySessionControl";

export interface OrdinaryPromptReceipt {
  status: "admitted";
  sessionID: string;
  inputID: string;
  runID?: string;
}

export type OrdinaryPromptReconciliation = OrdinaryPromptReceipt | { status: "not_admitted" | "unknown" };

export interface OrdinarySessionCreateInput {
  sessionID: string;
  libraryID: string;
  projectId?: string;
  location: "current" | "worktree";
  model?: string;
  provider?: string;
}

export interface OrdinarySessionCreation {
  status: "created";
  session: SessionRecord;
}

export type OrdinarySessionCreationReconciliation = OrdinarySessionCreation | { status: "not_created" | "preparing" | "unknown" };

export interface OrdinarySessionModels {
  model?: string;
  provider?: string;
  models: { id: string; label: string; provider: string }[];
}

/** The live Run and credential scope are checked separately by the daemon. */
export function isOrdinaryPermissionRequest(request: Pick<PermissionRequestRecord, "runId" | "toolName" | "payload">): boolean {
  return !!request.runId && request.payload.childSessionId === undefined &&
    request.payload.computerApproval !== true && isOrdinarySessionTool(request.toolName);
}
