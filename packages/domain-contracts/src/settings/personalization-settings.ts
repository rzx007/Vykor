import type { MemoryEntryRecord } from "../memory/records.js";

export interface PersonalizationMemoryPreferences {
  enabled: boolean;
  autoExtractEnabled: boolean;
  sessionMemoryEnabled: boolean;
  autoDreamEnabled: boolean;
  autoDreamMinHours: number;
  autoDreamMinSessions: number;
}

export interface PersonalizationManagementSnapshot {
  effective: PersonalizationMemoryPreferences;
  configured: (Partial<PersonalizationMemoryPreferences> & {
    maxFiles?: number;
    maxEntrypointLines?: number;
  }) | null;
  sources: Record<string, string>;
  rules: string[];
  consolidation: {
    lastConsolidatedAt: number | null;
    status: string;
    taskId?: string;
    finishedAt?: number;
    error?: string;
  };
  projectId?: string;
  projectPath?: string;
  directory?: string;
  entries: MemoryEntryRecord[];
  managementAvailable: boolean;
}

export interface UpdatePersonalizationInput {
  projectId?: string;
  value: PersonalizationMemoryPreferences | null;
  expected: PersonalizationManagementSnapshot["configured"];
}
