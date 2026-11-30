import type { ApprovalMode, WorkMode } from "@vykor/agent-contracts/permissions";

export interface RuntimeDefaults {
  model?: string;
  provider?: string;
  modelDisabled: boolean;
  approvalMode: ApprovalMode;
  workMode: WorkMode;
  maxTurns?: number;
  showReasoning: boolean;
  pluginsEnabled: boolean;
}

export type CommandKind = "session" | "template";
export type CommandSelection = "execute" | "submenu" | "insert";
export type CommandSource = "builtin" | "bundled" | "user" | "plugin" | "project";

interface CommandCatalogEntryBase {
  name: string;
  displayName?: string;
  description?: string;
  source?: CommandSource;
  argumentHint?: string;
  selection?: CommandSelection;
  requiresEmptyComposer?: boolean;
}

/** Requires a client-side action or a specific SDK resource method. */
export interface SessionCommandCatalogEntry extends CommandCatalogEntryBase {
  kind: "session";
  path?: never;
  skillName?: never;
}

/** Submit this entry as a skill reference in a normal prompt. */
export interface TemplateCommandCatalogEntry extends CommandCatalogEntryBase {
  kind: "template";
  skillName: string;
  path: string;
}

export type CommandCatalogEntry = SessionCommandCatalogEntry | TemplateCommandCatalogEntry;
