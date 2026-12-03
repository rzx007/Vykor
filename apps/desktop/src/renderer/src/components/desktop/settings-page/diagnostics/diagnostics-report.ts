import { VykorClient } from "@rzx/client"
import type {
  DiagnosticCheck,
  DiagnosticExportInput,
  DiagnosticFilter,
  DiagnosticHostInfo,
  DiagnosticReport,
} from "@shared/maintenance-settings-types"
import { filterDiagnosticLogRecords } from "@shared/diagnostic-log-filter"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

type CheckResult = Pick<DiagnosticCheck, "status" | "detail">

function cancelHostRead(host: Promise<DiagnosticHostInfo>, signal: AbortSignal) {
  return new Promise<DiagnosticHostInfo | null>((resolve) => {
    if (signal.aborted) {
      void host.catch(() => {})
      return resolve(null)
    }
    const cancelled = () => resolve(null)
    signal.addEventListener("abort", cancelled, { once: true })
    void host.then(resolve, cancelled).finally(() => signal.removeEventListener("abort", cancelled))
  })
}

export async function diagnoseDaemon(
  connection: SidebarConnection | undefined,
  localHost: Promise<DiagnosticHostInfo>,
  signal: AbortSignal
): Promise<DiagnosticReport> {
  const checkedAt = Date.now()
  const platform = connection?.platform
  const options = { signal }
  const host = cancelHostRead(localHost, signal)
  const protocol = platform?.protocol ?? (await host.then((info) =>
    info?.target ? new VykorClient({ baseUrl: info.target }).protocol : undefined
  ).catch(() => undefined))
  const missing: string[] = []
  const unavailable = () => { throw new Error("后台服务未连接。") }
  const check = async (
    id: string,
    name: string,
    run: () => Promise<CheckResult>
  ): Promise<DiagnosticCheck> => {
    try {
      signal.throwIfAborted()
      const result = await run()
      signal.throwIfAborted()
      if (result.status === "unsupported") missing.push(name)
      return { id, name, ...result }
    } catch {
      missing.push(name)
      const status = signal.aborted
        ? signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled"
        : "failed"
      const detail = status === "timeout" ? "检查超过 15 秒"
        : status === "cancelled" ? "已取消检查"
        : id === "protocol" ? "协议检查失败或协议不兼容，请对齐桌面和后台版本。"
        : "后台不可达、无权读取或检查失败，重新连接后再检查。"
      return { id, name, status, detail }
    }
  }
  const read = async <T>(name: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      signal.throwIfAborted()
      const result = await run()
      signal.throwIfAborted()
      return result
    } catch {
      missing.push(name)
      return undefined
    }
  }
  const success = (detail: string): CheckResult => ({ status: "success", detail })
  const [checks, environment, liveLogs, errors, activeWork, desktop] = await Promise.all([
    Promise.all([
      check("health", "后台服务与版本", async () => {
        const value = await (protocol?.health(options) ?? unavailable())
        if (!value.ok) throw new Error("后台服务未就绪")
        const desktop = await host
        return {
          status: desktop && value.version !== desktop.desktopVersion ? "warning" : "success",
          detail: "后台版本 " + (value.version ?? "未知") + " · 活动 " + (value.activeRunCount ?? 0) + " · 排队 " + (value.queuedRunCount ?? 0),
        }
      }),
      check("readiness", "后台准入与就绪", async () => {
        const state = await (platform?.maintenance.readiness(options) ?? unavailable())
        if (state.phase === "unknown")
          return { status: "unsupported", detail: "后台未提供只读就绪状态，存活响应无法确认任务准入。" }
        if (state.phase !== "ready" || !state.accepting)
          return { status: "failed", detail: "后台实际阶段 " + state.phase + "，当前不接收新任务。请查看最近错误后再安全重启。" }
        return success("后台已就绪，正在接受新任务。")
      }),
      check("protocol", "协议兼容性", async () => {
        const capability = await (protocol?.capabilities(options) ?? unavailable())
        return success("协议 " + capability.protocol.version + " · 后台版本 " + capability.serverVersion)
      }),
      check("runtime", "任务与待批准操作", async () => {
        const state = await (platform?.maintenance.runtimeSnapshot(options) ?? unavailable())
        const counts = state.permissions as { byStatus?: { pending?: number } } | undefined
        return success("待批准 " + (counts?.byStatus?.pending ?? 0) + " · 运行计数 " + JSON.stringify(state.coordinator ?? {}))
      }),
      check("storage", "数据目录可写性与剩余空间", async () => {
        const state = await (platform?.maintenance.storageHealth(options) ?? unavailable())
        if (!state.writable) return { status: "failed", detail: "数据目录不可写。" }
        return success(state.availableBytes === null ? "可写，文件系统不支持查询剩余空间。" : "可写，剩余 " + state.availableBytes + " 字节。")
      }),
      check("auth", "模型认证配置", async () => {
        const state = await (platform?.auth.providerConnections(options) ?? unavailable())
        return {
          status: !state.storedProviders.length && !state.codex.configured ? "warning" : "success",
          detail: "供应商凭据 " + state.storedProviders.length + " 项 · Codex " + (state.codex.configured ? "已配置" : "未配置") + "。未调用模型。",
        }
      }),
      check("mcp", "MCP 连接摘要", async () => {
        const state = await (platform?.mcp.authStatus(options) ?? unavailable())
        const statuses = state.servers.map(({ runtimeStatus }) => runtimeStatus)
        return {
          status: statuses.some((status) => status === "error" || status === "unavailable") ? "warning" : "success",
          detail: "已配置 " + statuses.length + " 项 · " + (statuses.join("、") || "尚无连接") + "。未建立新连接。",
        }
      }),
      check("residency", "系统常驻服务", async () => {
        const desktop = await host
        if (desktop?.residencyEnabled == null) throw new Error("未取得系统常驻服务状态")
        return success(desktop.residencyEnabled ? "常驻已启用" : "常驻未启用")
      }),
    ]),
    read("Shell 与 Git 环境", () => platform?.maintenance.environment(options) ?? unavailable()),
    read("当前服务运行日志", () => platform?.maintenance.logs(options) ?? unavailable()),
    read("持久运行错误", () => platform?.maintenance.errors(options) ?? unavailable()),
    read("活动任务与终端清单", () => platform?.maintenance.restartPreview(options) ?? unavailable()),
    host,
  ])
  if (environment) {
    checks.push({
      id: "environment", name: "实际默认执行环境", status: "success",
      detail: [environment.kind, environment.distribution].filter(Boolean).join(" / "),
    })
    checks.push(...environment.checks.map(({ name, status, detail }, index): DiagnosticCheck => ({
      id: "environment-" + index, name, status: status === "ok" ? "success" : status, detail,
    })))
  } else {
    checks.push(await check("environment", "Shell 与 Git 环境", unavailable))
  }
  const logs = [
    ...(liveLogs?.logs ?? []),
    ...(errors?.errors ?? []).map(({ timestamp, category, ...error }) => ({
      ...error, time: timestamp, module: category,
    })),
  ].sort((a, b) => b.time - a.time).slice(0, 1000)
  if (!logs.length) missing.push("磁盘结构化日志未提供或为空")
  return {
    checkedAt,
    desktopVersion: desktop?.desktopVersion ?? "未知",
    platform: desktop?.platform ?? "未知",
    architecture: desktop?.architecture ?? "未知",
    target: connection?.baseUrl ?? desktop?.target ?? null,
    checks, logs, missing: [...new Set(missing)], activeWork,
  }
}

export function formatDiagnosticExport(
  report: DiagnosticReport,
  filter: DiagnosticFilter,
  kind: DiagnosticExportInput["kind"],
  detailsExpiry: number | null
): DiagnosticExportInput {
  const detailed = detailsExpiry !== null && detailsExpiry > Date.now()
  const permitted = detailed ? report.logs : report.logs.map(({ toolName: _tool, method: _method, requestId: _request, ...log }) => log)
  const logs = filterDiagnosticLogRecords(permitted, filter)
  const { query: _query, ...exportFilter } = filter
  const checks = report.checks.map((check) => ({
    ...check,
    detail: check.detail.replace(/[A-Za-z]:[\\/][^\s，；]+/g, "<path>").replace(/(?:^|\s)\/[^\s，；]+/g, " <path>"),
  }))
  const payload = kind === "logs"
    ? { version: 1, filter: exportFilter, logs }
    : {
        version: 1, ...report, checks, logs,
        target: report.target ? new URL(report.target).origin : null,
        includes: ["版本与平台", "只读检查结果", "最多1000条脱敏运行日志"],
        excludes: ["消息", "源码", "用户指令", "凭据", "机密变量", "绝对路径"],
      }
  return { kind, content: JSON.stringify(payload, null, 2) }
}
