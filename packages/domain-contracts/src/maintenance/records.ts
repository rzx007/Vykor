export interface StorageRetentionPolicy { version: 1; enabled: boolean; days: number; lastRunAt: number | null }

export interface DiagnosticLog {
  time: number;
  level: string;
  module: string;
  event: string;
  runId?: string;
  sessionId?: string;
  traceId?: string;
  status?: string;
  durationMs?: number;
  requestId?: string;
  toolName?: string;
  method?: string;
}
export interface DiagnosticRunError {
  timestamp: number;
  category: string;
  sessionId: string;
  runId: string;
  level: "error" | "warn";
  event: string;
}

type BackupDirectories = Record<"artifacts" | "memory" | "execution-output", boolean>;

interface BackupManifestFields {
  backupId: string; createdAt: number; database: "database.sqlite";
  attachments?: { assets: number; uniqueBlobs: number; physicalBytes: number; consistency: { errors: number; warnings: number; issueCounts: Record<string, number> } };
  recovery: { reviveLiveProcesses: false; closeActiveRecordsOnStartup: true };
}

export interface DaemonMaintenanceBackupManifest extends BackupManifestFields {
  version: 4;
  scope: "daemon-only";
  directories: BackupDirectories & { attachments: boolean; notes?: never };
}

export type MaintenanceBackupManifest = DaemonMaintenanceBackupManifest | (BackupManifestFields & {
  version: 1 | 2 | 3;
  directories: BackupDirectories & { attachments?: boolean; notes?: boolean };
});
