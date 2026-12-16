import type { SessionRecord } from "./session.js";
import type { PermissionRequestRecord } from "@vykor/domain-contracts/sessions";
import { isOrdinarySessionTool } from "@vykor/domain-contracts/sessions";
export { ORDINARY_PROMPT_ID_PATTERN } from "@vykor/domain-contracts/inputs";
export {
  desktopPermissionReplyTarget, isOrdinarySessionReadTarget, SESSION_BUSINESS_OPERATIONS,
  SESSION_READ_OPERATIONS, SESSION_WRITE_OPERATIONS,
} from "@vykor/domain-contracts/sessions";
export type { SessionAccessInput, SessionAccessGrant, SessionWriteOperation } from "@vykor/domain-contracts/sessions";

/** The installed Desktop shell has a registered, non-opaque Chromium origin. */
export const DESKTOP_SESSION_ORIGIN = "vykor-desktop://app";
export const DESKTOP_DOCUMENT_HEADER = "x-vykor-desktop-document";
export const SESSION_ACCESS_FEATURE = "scopedSessionReads";
export const ORDINARY_PROMPT_FEATURE = "ordinarySessionPrompt";
export const SESSION_ACCESS_TOKEN_PREFIX = "vks1_";
/** Reserve only daemon-issued token syntax. Older custom instance tokens with similar prefixes still work. */
export const SESSION_ACCESS_TOKEN_PATTERN = /^vks1_[0-9a-f]{64}$/;
export const ORDINARY_CREATE_FEATURE = "ordinarySessionCreate";
export const ORDINARY_CONTROL_FEATURE = "ordinarySessionControl";
export const AUXILIARY_SESSION_FEATURE = "auxiliarySessions";

export type TemporarySessionStatus =
  | { status: "created"; session: SessionRecord }
  | { status: "unknown" | "destroying" | "destroyed" };

export interface AgentSessionStatus {
  sessionID: string;
  status: SessionRecord["status"];
  needsInput: boolean;
  model?: { startedAt: number; lastStreamAt?: number; lastProgressAt?: number };
}
export const ORDINARY_SESSION_OPERATIONS_FEATURE = "ordinarySessionOperations";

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
  effort?: string;
  permissionMode?: "ask" | "auto_review" | "full_access";
  workMode?: "execute" | "plan";
}

export interface OrdinarySessionCreation {
  status: "created";
  session: SessionRecord;
}

export type OrdinarySessionCreationReconciliation = OrdinarySessionCreation | { status: "not_created" | "preparing" | "unknown" };

export interface OrdinarySessionModels {
  model?: string;
  provider?: string;
  approvalMode?: "ask" | "auto_review" | "full_access";
  workMode?: "plan" | "execute";
  models: {
    id: string; label: string; provider: string; providerLabel?: string; hint?: string;
    contextWindow?: number; outputLimit?: number; reasoning?: boolean; reasoningEfforts?: string[];
    vision?: boolean; inputModalities?: string[];
    inputCapabilities?: { image: "native" | "unsupported" | "unknown" };
    toolCalling?: boolean; status?: "active" | "beta";
  }[];
}

/** Ordinary clients cannot answer approvals from a private host or App Run. */
export function isHostPermissionRun(run: { metadata: Record<string, unknown> } | undefined): boolean {
  return !!run && (run.metadata.pluginAppAction !== undefined || run.metadata.hostPrivate === true);
}

/** These approvals act on host-wide state even when the Run is an ordinary conversation. */
export function requiresTrustedPermissionReply(request: Pick<PermissionRequestRecord, "toolName">): boolean {
  return request.toolName === "EditPersonalMemory";
}

/** The live Run and credential scope are checked separately by the daemon. */
export function isOrdinaryPermissionRequest(request: Pick<PermissionRequestRecord, "runId" | "toolName" | "payload">): boolean {
  return !!request.runId && request.payload.childSessionId === undefined &&
    request.payload.computerApproval !== true && !requiresTrustedPermissionReply(request) &&
    isOrdinarySessionTool(request.toolName);
}
