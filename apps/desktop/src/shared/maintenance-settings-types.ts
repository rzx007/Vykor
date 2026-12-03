import type { DaemonBackupResult } from "@rzx/client"
import type { CleanupPreview, CleanupResult, DiagnosticLog, StorageReport as DaemonStorageReport, StorageRetentionPolicy, UsageFilter, UsagePrice, UsageReport, UsageSettings } from "@vykor/protocol"
export type { CleanupPreview, CleanupResult, DiagnosticLog, StorageRetentionPolicy, UsageFilter, UsagePrice, UsageReport, UsageSettings }
export type StorageReport = Omit<DaemonStorageReport, "backups"> & {
  backups?: Array<NonNullable<DaemonStorageReport["backups"]>[number] & { desktopNotes?: boolean }>
}
export type MaintenanceBackupResult = DaemonBackupResult & {
  desktopNotes?: boolean
  historyRecorded?: false
}
export interface UsageExportInput { filter: UsageFilter; report: UsageReport; format: "csv" | "json" }
export interface DiagnosticCheck { id: string; name: string; status: "success" | "warning" | "failed" | "unsupported" | "timeout" | "cancelled"; detail: string }
export interface DiagnosticReport { checkedAt: number; desktopVersion: string; platform: string; architecture: string; target: string | null; checks: DiagnosticCheck[]; logs: DiagnosticLog[]; missing: string[]; activeWork?: { runs: Array<{ id: string; sessionId: string; status: string }>; tasks: Array<{ id: string; sessionId: string; status: string }>; terminals: Array<{ id: string; status: string }> } }
export interface DiagnosticFilter { from?: number; level?: string; module?: string; runId?: string; query?: string }
export type DiagnosticHostInfo = Pick<DiagnosticReport, "desktopVersion" | "platform" | "architecture" | "target"> & { residencyEnabled: boolean | null }
export interface DiagnosticExportInput { kind: "diagnostics" | "logs"; content: string }
export interface DataRootInfo { currentRoot: string; source: string; retainedProfile: string; unresolvedComposer: { count: number; reason: "session-not-found"; sourceDigest: string } | null }
export interface DataRootPreview { sourceRoot: string; targetRoot: string; files: number; bytes: number; blockers: Array<{ code: string; path?: string; message: string }>; entries: Array<{ source: string; target: string; kind: string; bytes: number }>; impacts: string[]; requiredValidations: string[] }
export interface DataRootOperation { phase: string; operation?: string; failedOperation?: string; journalPath?: string; usableRoot: string; startup?: string; error?: string }
export const MaintenanceSettingsChannels = {
  dataRootInfo: "settings:maintenance:data-root-info", inspectDataRoot: "settings:maintenance:inspect-data-root", migrateDataRoot: "settings:maintenance:migrate-data-root", recoverDataRoot: "settings:maintenance:recover-data-root",
  exportUsage: "settings:maintenance:export-usage",
  openDirectory: "settings:maintenance:open-directory", chooseDirectory: "settings:maintenance:choose-directory",
  backup: "settings:maintenance:backup", verifyBackup: "settings:maintenance:verify-backup", restore: "settings:maintenance:restore",
  diagnosticHost: "settings:maintenance:diagnostic-host", exportDiagnostics: "settings:maintenance:export-diagnostics", reconnect: "settings:maintenance:reconnect", restart: "settings:maintenance:restart",
} as const
export interface MaintenanceSettingsIpcMap {
  [MaintenanceSettingsChannels.dataRootInfo]: { args: []; result: DataRootInfo }
  [MaintenanceSettingsChannels.inspectDataRoot]: { args: [string]; result: DataRootPreview }
  [MaintenanceSettingsChannels.migrateDataRoot]: { args: [string]; result: DataRootOperation }
  [MaintenanceSettingsChannels.recoverDataRoot]: { args: [string]; result: DataRootOperation }
  [MaintenanceSettingsChannels.exportUsage]: { args: [UsageExportInput]; result: string | null }
  [MaintenanceSettingsChannels.openDirectory]: { args: []; result: void }
  [MaintenanceSettingsChannels.chooseDirectory]: { args: []; result: string | null }
  [MaintenanceSettingsChannels.backup]: { args: [input: { destination: string; includeMemory: boolean; includeOutput: boolean }, connectionId: string]; result: MaintenanceBackupResult }
  [MaintenanceSettingsChannels.verifyBackup]: { args: [source: string, connectionId: string]; result: MaintenanceBackupResult }
  [MaintenanceSettingsChannels.restore]: { args: [input: { source: string; target: string }, connectionId: string]; result: MaintenanceBackupResult }
  [MaintenanceSettingsChannels.diagnosticHost]: { args: []; result: DiagnosticHostInfo }
  [MaintenanceSettingsChannels.exportDiagnostics]: { args: [DiagnosticExportInput]; result: string | null }
  [MaintenanceSettingsChannels.reconnect]: { args: []; result: void }
  [MaintenanceSettingsChannels.restart]: { args: [connectionId: string]; result: void }
}
export interface MaintenanceSettingsAPI {
  dataRootInfo(): Promise<DataRootInfo>
  inspectDataRoot(target: string): Promise<DataRootPreview>
  migrateDataRoot(target: string): Promise<DataRootOperation>
  recoverDataRoot(journal: string): Promise<DataRootOperation>
  exportUsage(input: UsageExportInput): Promise<string | null>
  openDirectory(): Promise<void>
  chooseDirectory(): Promise<string | null>
  backup(input: { destination: string; includeMemory: boolean; includeOutput: boolean }, connectionId: string): Promise<MaintenanceBackupResult>
  verifyBackup(source: string, connectionId: string): Promise<MaintenanceBackupResult>
  restore(input: { source: string; target: string }, connectionId: string): Promise<MaintenanceBackupResult>
  diagnosticHost(): Promise<DiagnosticHostInfo>
  exportDiagnostics(input: DiagnosticExportInput): Promise<string | null>
  reconnect(): Promise<void>
  restart(connectionId: string): Promise<void>
}
