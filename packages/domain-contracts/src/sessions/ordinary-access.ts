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
  /** Native Desktop document identity used only to retain owned memory sessions across grant renewal. */
  desktopDocumentId?: string;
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
