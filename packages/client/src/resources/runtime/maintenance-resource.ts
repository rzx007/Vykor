import type {
  CleanupPreview, CleanupResult, DiagnosticLog, DiagnosticRunError, MaintenanceBackupManifest, RuntimeEnvironmentCheck, StorageReport,
  StorageRetentionPolicy, UsageFilter, UsagePrice, UsageReport, UsageSettings,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };

export interface DaemonRestartPreview {
  runs: Array<{ id: string; sessionId: string; status: string }>;
  tasks: Array<{ id: string; sessionId: string; status: string }>;
  terminals: Array<{ id: string; status: string }>;
}

export interface DaemonBackupResult {
  path: string;
  manifest: MaintenanceBackupManifest;
  totalBytes?: number;
  excludes?: string[];
  settingsExcluded?: boolean;
  settingsSnapshotPath?: string;
}

export class MaintenanceResource {
  constructor(private readonly transport: HttpTransport) {}

  readiness(options: RequestOptions = {}): Promise<{ phase: string; accepting: boolean }> {
    return this.transport.request("/maintenance/readiness", { signal: options.signal });
  }

  storageHealth(options: RequestOptions = {}): Promise<{ writable: boolean; availableBytes: number | null; logsDirectory?: string }> {
    return this.transport.request("/maintenance/storage/health", { signal: options.signal });
  }

  restartPreview(options: RequestOptions = {}): Promise<DaemonRestartPreview> {
    return this.transport.request("/maintenance/restart-preview", { signal: options.signal });
  }

  prepareRestart(options: RequestOptions = {}): Promise<{ prepared: true }> {
    return this.transport.request("/maintenance/prepare-restart", { method: "POST", signal: options.signal });
  }

  prepareRootMigration(options: RequestOptions = {}): Promise<{ prepared: true }> {
    return this.transport.request("/maintenance/prepare-root-migration", { method: "POST", signal: options.signal });
  }

  runtimeSnapshot(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return this.transport.request("/debug/runtime", { signal: options.signal });
  }

  processIdentity(options: RequestOptions = {}): Promise<{ pid: number }> {
    return this.transport.request("/debug/process", { signal: options.signal });
  }

  storagePolicy(options: RequestOptions = {}): Promise<StorageRetentionPolicy> {
    return this.transport.request("/maintenance/cleanup/policy", { signal: options.signal });
  }

  updateStoragePolicy(input: { enabled: boolean; days: number; expected: { enabled: boolean; days: number } }, options: RequestOptions = {}): Promise<StorageRetentionPolicy> {
    return this.transport.request("/maintenance/cleanup/policy", { method: "POST", body: input, signal: options.signal });
  }

  runStoragePolicy(options: RequestOptions = {}): Promise<unknown> {
    return this.transport.request("/maintenance/cleanup/policy/run", { method: "POST", signal: options.signal });
  }

  errors(options: RequestOptions = {}): Promise<{ errors: DiagnosticRunError[] }> {
    return this.transport.request("/maintenance/errors", { signal: options.signal });
  }

  environment(options: RequestOptions = {}): Promise<{ kind: string; distribution?: string; checks: RuntimeEnvironmentCheck[] }> {
    return this.transport.request("/maintenance/environment", { signal: options.signal });
  }

  cleanupPreview(input: { kind: "session" | "log"; olderThan: number }, options: RequestOptions = {}): Promise<CleanupPreview> {
    return this.transport.request("/maintenance/cleanup/preview", { method: "POST", body: input, signal: options.signal });
  }

  cleanupExecute(input: { previewId: string; ids: string[] }, options: RequestOptions = {}): Promise<CleanupResult> {
    return this.transport.request("/maintenance/cleanup/execute", { method: "POST", body: input, signal: options.signal });
  }

  cleanupAudits(options: RequestOptions = {}): Promise<{ audits: Record<string, unknown>[] }> {
    return this.transport.request("/maintenance/cleanup/audits", { signal: options.signal });
  }

  diagnosticDetails(options: RequestOptions = {}): Promise<{ expiresAt: number | null }> {
    return this.transport.request("/maintenance/diagnostics/details", { signal: options.signal });
  }

  updateDiagnosticDetails(input: { minutes: number }, options: RequestOptions = {}): Promise<{ expiresAt: number | null }> {
    return this.transport.request("/maintenance/diagnostics/details", { method: "POST", body: input, signal: options.signal });
  }

  logs(options: RequestOptions = {}): Promise<{ logs: DiagnosticLog[] }> {
    return this.transport.request("/maintenance/logs", { signal: options.signal });
  }

  usage(input: UsageFilter, options: RequestOptions = {}): Promise<UsageReport> {
    return this.transport.request("/maintenance/usage", { method: "POST", body: input, signal: options.signal });
  }

  usageSettings(options: RequestOptions = {}): Promise<UsageSettings> {
    return this.transport.request("/maintenance/usage/settings", { signal: options.signal });
  }

  addUsagePrice(input: Omit<UsagePrice, "adoptedAt">, options: RequestOptions = {}): Promise<UsageSettings> {
    return this.transport.request("/maintenance/usage/price", { method: "POST", body: input, signal: options.signal });
  }

  updateUsageBudget(input: UsageSettings["budget"] & { expected?: UsageSettings["budget"] }, options: RequestOptions = {}): Promise<UsageSettings> {
    return this.transport.request("/maintenance/usage/budget", { method: "POST", body: input, signal: options.signal });
  }

  storage(options: RequestOptions = {}): Promise<StorageReport> {
    return this.transport.request("/maintenance/storage", { signal: options.signal });
  }

  createBackup(input: { destination: string; includeMemory: boolean; includeOutput: boolean }, options: RequestOptions = {}): Promise<DaemonBackupResult> {
    return this.transport.request("/maintenance/backup", { method: "POST", body: input, signal: options.signal });
  }

  verifyBackup(input: { source: string }, options: RequestOptions = {}): Promise<DaemonBackupResult> {
    return this.transport.request("/maintenance/backup/verify", { method: "POST", body: input, signal: options.signal });
  }

  restoreBackup(input: { source: string; target: string }, options: RequestOptions = {}): Promise<DaemonBackupResult> {
    return this.transport.request("/maintenance/backup/restore", { method: "POST", body: input, signal: options.signal });
  }
}
