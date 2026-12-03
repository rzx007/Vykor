import { afterEach, describe, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { UsageReport } from "../../../shared/maintenance-settings-types"
const showSaveDialog = vi.hoisted(() => vi.fn<() => Promise<Electron.SaveDialogReturnValue>>())
vi.mock("electron", () => ({ app: { getVersion: () => "1.0" }, dialog: { showSaveDialog }, shell: {}, Notification: { isSupported: () => false } }))
vi.mock("@vykor/server/daemon-host", () => ({ readDaemonRegistry: () => ({ url: "http://127.0.0.1:7777", token: "secret", storePath: "D:/data/sessions.db" }) }))
vi.mock("../session/session-service", () => ({ desktopSessionService: {} }))
vi.mock("../daemon-autostart/daemon-autostart-service", () => ({ createDesktopDaemonAutoStartController: () => ({ snapshot: async () => ({ enabled: false }) }) }))
vi.mock("./desktop-preferences", () => ({ getDesktopPreferences: () => ({ notificationMode: "always" }) }))
import { MaintenanceSettingsService, usageCsv } from "./maintenance-settings-service"
describe("maintenance export boundary", () => {
  afterEach(() => vi.unstubAllGlobals())
  it("sends authenticated versioned requests rather than bypassing the wire guard", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => Response.json(
      new URL(String(input)).pathname === "/capabilities"
        ? { serverVersion: "1.0", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} }
        : { dataDirectory: "D:/data" }
    ))
    vi.stubGlobal("fetch", fetch)
    await new MaintenanceSettingsService().daemonClient().maintenance.usageSettings()
    expect(fetch.mock.calls.find(([input]) => String(input).endsWith("/maintenance/usage/settings"))?.[1])
      .toMatchObject({ headers: { authorization: "Bearer secret", "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION) } })
  })
  it("CSV distinguishes unknown from zero and neutralizes spreadsheet formulas", () => {
    const csv = usageCsv({ requests: [{ id: "r", time: 1, project: "=malicious()", provider: "p", model: "m", sessionId: "s", runId: "r", status: "failed", completeness: "unknown", inputTokens: null, outputTokens: 0, cacheReadTokens: null, cacheCreationTokens: null, cost: null }] } as never)
    expect(csv).toContain("\"'=malicious()\""); expect(csv).toContain('"unknown","","0","",""')
    expect(csv).not.toContain("apiKey")
  })
  it("saves the provided scoped report without querying the daemon", async () => {
    const fetch = vi.fn(async () => { throw new Error("Export must not query the daemon") })
    vi.stubGlobal("fetch", fetch)
    const directory = await mkdtemp(join(tmpdir(), "vykor-usage-export-"))
    const report: UsageReport = {
      scannedAt: 42,
      requests: [{
        id: "scoped-request", time: 1, project: "scoped-project", provider: "p", model: "m",
        sessionId: "s", runId: "r", status: "completed", completeness: "complete", inputTokens: 14,
        outputTokens: 0, cacheReadTokens: null, cacheCreationTokens: null, cost: null,
      }],
      warnings: [],
      options: { projects: ["scoped-project"], providers: ["p"], models: ["m"] },
      totals: { requests: 1, unknown: 0, partial: 0, input: 14, output: 0, cacheRead: 0, cacheCreation: 0, costs: {} },
      settings: { version: 1, prices: [], budget: { enabled: false, tokens: null, amount: null, currency: "USD" } },
    }
    const filter = { from: 1, to: 4 }
    const service = new MaintenanceSettingsService()
    try {
      const csv = join(directory, "report.csv")
      const json = join(directory, "report.json")
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: csv })
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: json })
      showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: "" })
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: join(directory, "missing", "report.json") })
      await expect(service.exportUsage({ filter, report, format: "csv" })).resolves.toBe(csv)
      await expect(service.exportUsage({ filter, report, format: "json" })).resolves.toBe(json)
      expect(await readFile(csv, "utf8")).toBe(usageCsv(report))
      expect(JSON.parse(await readFile(json, "utf8"))).toEqual({ version: 1, filter, ...report })
      await expect(service.exportUsage({ filter, report, format: "csv" })).resolves.toBeNull()
      await expect(service.exportUsage({ filter, report, format: "json" })).rejects.toThrow("ENOENT")
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  it("saves the diagnostic payload without obtaining any daemon transport", async () => {
    const fetch = vi.fn(async () => { throw new Error("Saving must not query the daemon") })
    vi.stubGlobal("fetch", fetch)
    const directory = await mkdtemp(join(tmpdir(), "vykor-diagnostics-export-"))
    try {
      const target = join(directory, "diagnostics.json")
      const content = JSON.stringify({ version: 1, logs: [{ event: "diagnostics" }] })
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
      await expect(new MaintenanceSettingsService().exportDiagnostics({ kind: "diagnostics", content })).resolves.toBe(target)
      expect(await readFile(target, "utf8")).toBe(content)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
