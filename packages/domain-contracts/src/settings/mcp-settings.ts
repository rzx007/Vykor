export type McpAuthMode = "none" | "oauth" | "bearer" | "custom";

export type McpOAuthAuthStatus =
  | "not-configured"
  | "not-logged-in"
  | "valid"
  | "expired-refreshable"
  | "reauthentication-required"
  | "static"
  | "unsupported";

export type McpRuntimeStatus = "connected" | "disconnected" | "error" | "unavailable";

export interface McpRuntimeSyncResult {
  status: McpRuntimeStatus;
  affectedRuntimes: number;
  failures: Array<{ runtimeId: string; message: string }>;
}

/** Secret-free list row for one globally configured MCP server. */
export interface McpServerSummary {
  name: string;
  enabled: boolean;
  transport: "stdio" | "http" | "sse";
  /** Endpoint without userinfo, query, or fragment, or the stdio command. */
  summary: string;
  authMode: McpAuthMode;
  authStatus: McpOAuthAuthStatus;
  scopes: string[];
  runtimeStatus: McpRuntimeStatus;
}

export interface McpConfigOperationResult {
  persisted: boolean;
  credentialRemoved: boolean;
  runtimeFailures: McpRuntimeSyncResult["failures"];
}
