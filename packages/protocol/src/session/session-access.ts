/** The installed Desktop shell has a registered, non-opaque Chromium origin. */
export const DESKTOP_SESSION_ORIGIN = "vykor-desktop://app";
export const SESSION_ACCESS_FEATURE = "scopedSessionReads";
export const SESSION_ACCESS_TOKEN_PREFIX = "vks1_";
/** Reserve only daemon-issued token syntax. Older custom instance tokens with similar prefixes still work. */
export const SESSION_ACCESS_TOKEN_PATTERN = /^vks1_[0-9a-f]{64}$/;
export const SESSION_READ_OPERATIONS = ["list", "search", "projects"] as const;

export interface SessionAccessInput {
  /** Omit to snapshot the current project IDs (trusted Desktop's default). */
  projectIds?: string[];
  includeUnassigned?: boolean;
  ttlSeconds?: number;
  origin?: string;
}

export interface SessionAccessGrant {
  id: string;
  token: string;
  expiresAt: number;
  projectIds: string[];
  includeUnassigned: boolean;
  operations: typeof SESSION_READ_OPERATIONS;
}
