import { app, dialog, Notification, shell } from "electron"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { readDaemonRegistry } from "@vykor/server/daemon-host"
import { getDataDir, getDataRoot } from "@vykor/host-config/paths"
import { VykorClient } from "@rzx/client"
import type {
  DiagnosticExportInput,
  DiagnosticHostInfo,
  MaintenanceBackupResult,
  UsageExportInput,
  UsageReport,
} from "../../../shared/maintenance-settings-types"
import { desktopSessionService } from "../session/session-service"
import { createDesktopDaemonAutoStartController } from "../daemon-autostart/daemon-autostart-service"
import { getDesktopPreferences } from "./desktop-preferences"
import { DesktopBackupService } from "./desktop-backup-service"

export function usageCsv(report: UsageReport): string {
  const columns = [
    "id",
    "time",
    "project",
    "provider",
    "model",
    "sessionId",
    "runId",
    "status",
    "completeness",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheCreationTokens",
    "cost",
    "currency",
    "costKind",
    "costSource",
    "priceAdoptedAt",
    "inputPerMillion",
    "outputPerMillion",
    "cacheReadPerMillion",
    "cacheCreationPerMillion",
    "subscription",
  ]
  const cell = (value: unknown) => {
    const text = value === null || value === undefined ? "" : String(value)
    return `"${(/^\s*[=+\-@]/.test(text) ? "'" : "") + text.replaceAll('"', '""')}"`
  }
  return (
    "\uFEFF" +
    [
      columns.map(cell).join(","),
      ...report.requests.map((row) =>
        [
          row.id,
          new Date(row.time).toISOString(),
          row.project,
          row.provider,
          row.model,
          row.sessionId,
          row.runId,
          row.status,
          row.completeness,
          row.inputTokens,
          row.outputTokens,
          row.cacheReadTokens,
          row.cacheCreationTokens,
          row.cost?.amount,
          row.cost?.currency,
          row.cost?.kind,
          row.cost?.source,
          row.cost?.adoptedAt,
          row.cost?.price.inputPerMillion,
          row.cost?.price.outputPerMillion,
          row.cost?.price.cacheReadPerMillion,
          row.cost?.price.cacheCreationPerMillion,
          row.subscription ? "subscription" : "unknown",
        ]
          .map(cell)
          .join(",")
      ),
    ].join("\r\n")
  )
}
export class MaintenanceSettingsService {
  private budgetTimer: ReturnType<typeof setInterval> | null = null
  private lastBudgetNotice = ""
  backups({ client, signal }: { client: VykorClient; signal: AbortSignal }) {
    const assertCurrent = () => {
      signal.throwIfAborted()
      desktopSessionService.assertLocalDaemon(client)
    }
    assertCurrent()
    const liveRoot = getDataRoot()
    const dataDir = getDataDir()
    const { maintenance } = client
    return new DesktopBackupService({
      liveRoot: () => liveRoot,
      assertCurrent,
      // A dispatched write may still use its staging path after the window closes.
      // Let it settle on the original daemon, then recheck before continuing or publishing.
      createDaemon: (input) => maintenance.createBackup(input, { signal: AbortSignal.timeout(600_000) }),
      verifyDaemon: (source) => maintenance.verifyBackup({ source }, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
      }),
      restoreDaemon: (source, target) => maintenance.restoreBackup({ source, target }, {
        signal: AbortSignal.timeout(600_000),
      }),
      flushDesktop: async () =>
        (await import("../business-data/window-flush")).flushDesktopBusinessData(),
      backupNotes: async (destination) =>
        (await import("../notes/note-service")).desktopNoteService.backupTo(destination),
      validateNotes: async (directory) =>
        (await import("@vykor/services/notes")).validateDesktopNotes(directory),
      importNotes: async (input) => (await import("@vykor/services/notes")).importLegacyNotes(input),
      recordBackup: (result) => recordDesktopBackup(result, dataDir),
    })
  }
  startBudgetMonitor() {
    if (this.budgetTimer) return
    this.budgetTimer = setInterval(() => {
      void this.checkBudget().catch(() => {})
    }, 60_000)
    this.budgetTimer.unref()
  }
  private async checkBudget() {
    const settings = await this.daemonClient().maintenance.usageSettings()
    if (!settings.budget.enabled) {
      this.lastBudgetNotice = ""
      return
    }
    const start = new Date()
    start.setDate(1)
    start.setHours(0, 0, 0, 0)
    const report = await this.daemonClient().maintenance.usage({ from: start.getTime() })
    const budget = report.settings.budget
    if (!budget.enabled) return
    const tokens = report.totals.input + report.totals.output
    const exceeded =
      (budget.tokens !== null && tokens >= budget.tokens) ||
      (budget.amount !== null && (report.totals.costs[budget.currency] ?? 0) >= budget.amount)
    const key = `${readDaemonRegistry()?.storePath}:${start.getTime()}:${JSON.stringify(budget)}`
    if (!exceeded || this.lastBudgetNotice === key) return
    this.lastBudgetNotice = key
    if (Notification.isSupported() && getDesktopPreferences().notificationMode !== "never")
      new Notification({
        title: "Vykor 用量提醒",
        body: "本月已知用量或估算费用达到所设阈值。统计可能不完整；任务不会因此停止。",
        silent: true,
      }).show()
  }
  private connected?: { url: string; token: string; client: VykorClient }

  daemonClient(registry = maintenanceRegistry()): VykorClient {
    if (!registry) throw new Error("后台服务未连接；请使用重新连接。")
    if (this.connected?.url === registry.url && this.connected.token === registry.token) return this.connected.client
    const client = new VykorClient({ baseUrl: registry.url, token: registry.token })
    this.connected = { url: registry.url, token: registry.token, client }
    return client
  }

  async openDirectory() {
    const registry = readDaemonRegistry()
    if (!registry) throw new Error("后台服务未连接")
    const error = await shell.openPath(dirname(registry.storePath))
    if (error) throw new Error(error)
  }
  async chooseDirectory() {
    const choice = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] })
    return choice.canceled ? null : (choice.filePaths[0] ?? null)
  }
  async reconnect() {
    await desktopSessionService.refreshAgentClient()
  }
  async restart(expected: { client: VykorClient; signal: AbortSignal }) {
    await desktopSessionService.restartDaemon({ stopActive: false, expected })
  }
  async diagnosticHost(): Promise<DiagnosticHostInfo> {
    const registry = readDaemonRegistrySafely()
    const residency = await createDesktopDaemonAutoStartController().snapshot().catch(() => null)
    return {
      desktopVersion: app.getVersion(),
      platform: process.platform,
      architecture: process.arch,
      target: registry?.url ?? null,
      residencyEnabled: residency?.enabled ?? null,
    }
  }
  async exportUsage(input: UsageExportInput) {
    const { filter, format, report } = input ?? {}
    if (format !== "csv" && format !== "json") throw new Error("导出格式无效")
    if (!filter || typeof filter !== "object" || !Array.isArray(report?.requests)) {
      throw new Error("缺少可导出的用量报告")
    }
    const { scannedAt, requests, warnings, options, totals, settings } = report
    return this.saveExport(
      `vykor-usage.${format}`,
      format === "csv"
        ? usageCsv(report)
        : JSON.stringify({ version: 1, filter, scannedAt, requests, warnings, options, totals, settings }, null, 2)
    )
  }
  async exportDiagnostics({ kind, content }: DiagnosticExportInput) {
    if ((kind !== "diagnostics" && kind !== "logs") || typeof content !== "string" || content.length > 3_000_000)
      throw new Error("诊断导出内容无效。")
    return this.saveExport(`vykor-${kind}.json`, content)
  }
  private async saveExport(name: string, content: string) {
    const choice = await dialog.showSaveDialog({ defaultPath: name })
    if (choice.canceled || !choice.filePath) return null
    await writeFile(choice.filePath, content, { encoding: "utf-8", mode: 0o600 })
    return choice.filePath
  }
}
export const desktopMaintenanceSettingsService = new MaintenanceSettingsService()

async function recordDesktopBackup(result: MaintenanceBackupResult, dataDir: string): Promise<void> {
  const { path, manifest, desktopNotes, totalBytes } = result
  if (!/^[\w-]+$/.test(manifest.backupId)) throw new Error("无效的备份记录标识。")
  const history = join(dataDir, "backup-audits")
  await mkdir(history, { recursive: true })
  await writeFile(
    join(history, `${manifest.backupId}.json`),
    JSON.stringify({
      version: 1,
      path,
      createdAt: manifest.createdAt,
      manifest,
      desktopNotes,
      bytes: totalBytes ?? 0,
    }),
    { flag: "wx", mode: 0o600 }
  )
}
function maintenanceRegistry() {
  try {
    return readDaemonRegistry()
  } catch {
    throw new Error("后台注册记录无法读取；请重新连接或在诊断页检查服务状态。")
  }
}
function readDaemonRegistrySafely() {
  try {
    return readDaemonRegistry()
  } catch {
    return undefined
  }
}
