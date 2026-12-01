export const SESSION_READ_OPERATIONS = [
  "list", "search", "projects", "file.list", "file.readText",
  "library", "snapshot", "messagePart", "eventReplay", "subscribe",
] as const;

export const SESSION_WRITE_OPERATIONS = [
  "prompt", "prompt.reconcile", "create", "create.reconcile", "prompt.steer", "prompt.promote", "prompt.cancel", "interrupt", "permission.reply",
] as const;

export type SessionWriteOperation = (typeof SESSION_WRITE_OPERATIONS)[number];

export interface SessionAccessInput {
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
