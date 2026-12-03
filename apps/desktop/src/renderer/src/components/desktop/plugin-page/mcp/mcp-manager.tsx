import { VykorApiError, type McpConfigOperationResult, type McpResource } from "@rzx/client"
import type { OAuthOperationView } from "@vykor/protocol"
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Download, Globe, Pencil, Terminal, Trash2 } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@renderer/components/ui/alert"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@renderer/components/ui/alert-dialog"
import { Button } from "@renderer/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@renderer/components/ui/dialog"
import { Empty, EmptyHeader, EmptyTitle } from "@renderer/components/ui/empty"
import { Field, FieldError, FieldLabel } from "@renderer/components/ui/field"
import { Separator } from "@renderer/components/ui/separator"
import { Switch } from "@renderer/components/ui/switch"
import { Textarea } from "@renderer/components/ui/textarea"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@renderer/components/motion/tabs"
import { toast } from "@renderer/lib/toast"
import { useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type {
  DesktopMcpAuthMode,
  DesktopMcpAuthStatus,
  DesktopMcpRuntimeStatus,
  DesktopMcpServer,
  DesktopMcpSnapshot,
} from "@shared/mcp-types"
import type { McpConfig, McpDocument } from "./mcp-config"
import { McpEditor } from "./mcp-editor"

type LoginRequest = {
  name: string
  oauthInstanceId: string
  requestId: string
  sending: boolean
  browser: "idle" | "opening" | "opened"
  // The daemon request survives navigation. Browser consent belongs to the active page.
  openOn?: AbortSignal
  loginId?: string
}
type LoginOperation = Pick<OAuthOperationView, "name" | "state"> & { canResume?: boolean }
const loginRequests = new WeakMap<object, LoginRequest>()

export interface McpManagerProps {
  query: string
  addRequest: number
  refreshRequest: number
  notify: (message: string) => void
}

type Editor = {
  initial: McpDocument
  editingName?: string
  expectedConfig?: McpConfig
}

const authModeLabels: Record<DesktopMcpAuthMode, string> = {
  none: "无需认证",
  oauth: "OAuth",
  bearer: "Bearer",
  custom: "自定义",
}
const authStatusLabels: Record<DesktopMcpAuthStatus, string> = {
  "not-configured": "未配置",
  "not-logged-in": "未登录",
  valid: "已授权",
  "expired-refreshable": "凭据可刷新",
  "reauthentication-required": "需要重新授权",
  static: "静态凭据",
  unsupported: "不支持",
}
const runtimeStatusLabels: Record<DesktopMcpRuntimeStatus, string> = {
  connected: "已连接",
  disconnected: "未连接",
  error: "连接失败",
  unavailable: "无活动会话",
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请重试"
}

function newDocument(): McpDocument {
  return {
    servers: [{ name: "", config: { type: "stdio", command: "" } }],
    extras: {},
    wrapped: false,
  }
}

function serverDocument(server: DesktopMcpServer, config: McpConfig): McpDocument {
  return { servers: [{ name: server.name, config }], extras: {}, wrapped: false }
}

/** The single most relevant status for one list row. */
function statusLabel(server: DesktopMcpServer): string {
  if (!server.enabled) return "已停用"
  if (server.authStatus === "reauthentication-required") return "需要重新授权"
  if (server.authStatus === "not-logged-in") return "未登录"
  if (server.runtimeStatus === "error") return "连接失败"
  if (server.runtimeStatus === "connected") return "已连接"
  if (server.runtimeStatus === "disconnected") return "未连接"
  return "无活动会话"
}

function canAuthorize(server: DesktopMcpServer): boolean {
  return server.transport === "http" && server.authMode === "oauth"
}

export function McpManager(props: McpManagerProps): React.JSX.Element {
  const connection = useSidebarConnection()
  return <McpManagerContent key={connection?.readAccessId} {...props} connection={connection} />
}

function McpManagerContent({
  connection,
  query,
  addRequest,
  refreshRequest,
  notify,
}: McpManagerProps & { connection?: SidebarConnection }): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<DesktopMcpSnapshot | null>(null)
  const [loadError, setLoadError] = useState("")
  const [filter, setFilter] = useState("all")
  const [editor, setEditor] = useState<Editor | null>(null)
  const [detailName, setDetailName] = useState<string | null>(null)
  const [detailJson, setDetailJson] = useState("")
  const [removeName, setRemoveName] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState("")
  const [exportOpen, setExportOpen] = useState(false)
  const [exportJson, setExportJson] = useState("")
  const [exportError, setExportError] = useState("")
  const [busyName, setBusyName] = useState<string | null>(null)
  const [loginOperation, setLoginOperation] = useState<LoginOperation | null>(null)
  const oauthLifetime = useRef<AbortSignal>(undefined)
  const startingLogin = useRef(false)
  const seenAdd = useRef(addRequest)

  const servers = snapshot?.servers ?? []

  async function callMcp<T>(
    operation: (mcp: McpResource, signal: AbortSignal) => Promise<T>,
    signal = connection?.signal,
  ): Promise<T> {
    if (!connection?.platform || !signal) throw new Error("后台尚未连接，请在连接恢复后重试。")
    signal.throwIfAborted()
    const result = await operation(connection.platform.mcp, signal)
    signal.throwIfAborted()
    return result
  }

  async function changeMcp(operation: (mcp: McpResource, signal: AbortSignal) => Promise<McpConfigOperationResult>) {
    const result = await callMcp(operation)
    await load()
    connection?.signal.throwIfAborted()
    return result
  }

  async function load(signal?: AbortSignal): Promise<DesktopMcpSnapshot | null> {
    try {
      const next = await callMcp((mcp, signal) => mcp.list({ signal }), signal)
      setSnapshot(next)
      setLoadError("")
      return next
    } catch (error) {
      if (!signal?.aborted) setLoadError(errorMessage(error))
      return null
    }
  }

  useEffect(() => {
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) void load()
    })
    return () => {
      disposed = true
    }
  }, [refreshRequest, connection])

  useEffect(() => {
    if (addRequest <= seenAdd.current) {
      seenAdd.current = addRequest
      return
    }
    seenAdd.current = addRequest
    setDetailName(null)
    setEditor((current) => current ?? { initial: newDocument() })
  }, [addRequest])

  useLayoutEffect(() => {
    if (!connection) return
    const lifetime = new AbortController()
    oauthLifetime.current = AbortSignal.any([connection.signal, lifetime.signal])
    return () => lifetime.abort()
  }, [connection])

  useEffect(() => {
    const request = loginRequests.get(window.desktop)
    const signal = oauthLifetime.current
    if (!connection?.platform || !request || !signal) return
    let disposed = false
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      try {
        if (!request.sending) await checkLogin(request, signal)
      } catch (error) {
        if (!disposed && !signal.aborted && loginRequests.get(window.desktop) === request &&
          error instanceof VykorApiError && error.status === 409) {
          loginRequests.delete(window.desktop)
          setLoginOperation(null)
          notify("后台 OAuth 实例已变化，请重新发起授权。")
        }
      } finally {
        if (!disposed && !signal.aborted && loginRequests.get(window.desktop) === request)
          timer = window.setTimeout(poll, 800)
      }
    }
    timer = window.setTimeout(poll, 800)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [connection, loginOperation?.name])

  function reportResult(result: McpConfigOperationResult, action: string, name: string): void {
    if (!result.persisted) {
      notify(`服务配置仍在，但已退出登录：${name}`)
      return
    }
    if (result.runtimeFailures.length) {
      notify(`已保存 ${name}，但同步到活动会话失败；将在新会话中生效`)
      return
    }
    if (result.credentialRemoved) {
      notify(`已${action} ${name}；需要重新授权`)
      return
    }
    notify(`已${action} ${name}`)
  }

  async function saveEditor(incoming: McpDocument): Promise<void> {
    const entry = incoming.servers[0]
    if (!entry) throw new Error("请填写服务器配置")
    const config = entry.config as Record<string, unknown>
    const result = editor?.editingName
      ? await changeMcp((mcp, signal) => mcp.update({
          name: editor.editingName!,
          config,
          expectedConfig: (editor.expectedConfig ?? {}) as Record<string, unknown>,
        }, { signal }))
      : await changeMcp((mcp, signal) => mcp.add({ name: entry.name, config }, { signal }))
    reportResult(result, editor?.editingName ? "更新" : "添加", entry.name)
  }

  async function openEditor(server: DesktopMcpServer): Promise<void> {
    setDetailName(null)
    try {
      const config = (await callMcp((mcp, signal) => mcp.getConfig(server.name, { signal }))) as McpConfig
      setEditor({
        initial: serverDocument(server, config),
        editingName: server.name,
        expectedConfig: config,
      })
    } catch (error) {
      toast.error("MCP 操作失败", errorMessage(error))
      notify(errorMessage(error))
    }
  }

  async function openDetail(server: DesktopMcpServer): Promise<void> {
    setDetailName(server.name)
    setDetailJson("")
    try {
      const config = await callMcp((mcp, signal) => mcp.getConfig(server.name, { signal }))
      setDetailJson(JSON.stringify(config, null, 2))
    } catch {
      // Status still renders; the full JSON stays hidden.
    }
  }

  async function toggle(server: DesktopMcpServer, enabled: boolean): Promise<void> {
    setBusyName(server.name)
    try {
      const result = await changeMcp((mcp, signal) => mcp.setEnabled({ name: server.name, enabled }, { signal }))
      reportResult(result, enabled ? "启用" : "停用", server.name)
    } catch (error) {
      toast.error("MCP 操作失败", errorMessage(error))
      notify(errorMessage(error))
    } finally {
      setBusyName(null)
    }
  }

  async function remove(): Promise<void> {
    if (!removeName) return
    const name = removeName
    setBusyName(name)
    try {
      const result = await changeMcp((mcp, signal) => mcp.remove(name, { signal }))
      setRemoveName(null)
      setDetailName(null)
      if (!result.persisted) notify(`服务配置仍在，但已退出登录：${name}`)
      else notify(`已移除 ${name}`)
    } catch (error) {
      setRemoveError(errorMessage(error))
    } finally {
      setBusyName(null)
    }
  }

  async function showLogin(request: LoginRequest, view: OAuthOperationView, signal: AbortSignal): Promise<void> {
    const active = () => !signal.aborted && loginRequests.get(window.desktop) === request
    if (!active()) return
    request.loginId = view.loginId
    const operation = { name: view.name, state: view.state }
    setLoginOperation({
      ...operation,
      canResume: view.authorizationReady && request.browser === "idle" && request.openOn !== signal,
    })
    if (view.state !== "pending") {
      loginRequests.delete(window.desktop)
      await load(signal)
      if (signal.aborted) return
      const warning = Boolean(view.runtimeSync?.failures.length || view.runtimeSync?.status === "error")
      if (view.credentialCommitted && warning) notify(`授权已保存，但重连失败：${view.name}`)
      else if (view.credentialCommitted) notify(`${view.name} 授权已保存`)
      else if (view.state === "cancelled") notify(`${view.name} 授权已取消`)
      else if (view.state === "failed") notify(`授权失败：${view.errorCode ?? "请重试"}`)
      return
    }
    if (!view.authorizationReady || request.browser !== "idle" || request.openOn !== signal) return
    request.browser = "opening"
    try {
      const current = await callMcp((mcp, signal) => mcp.getLogin(view.loginId, { signal }), signal)
      if (!active() || request.openOn !== signal || current.state !== "pending" ||
        current.loginId !== view.loginId || current.name !== view.name || !current.authorizationUrl) return
      const url = new URL(current.authorizationUrl)
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("OAuth 授权地址无效。")
      await window.desktop.window.openExternal(url.href)
      request.browser = "opened"
    } catch (error) {
      if (active()) {
        request.openOn = undefined
        setLoginOperation({ ...operation, canResume: true })
        toast.error("无法打开 OAuth 授权页面", errorMessage(error))
      }
    } finally {
      if (request.browser === "opening") request.browser = "idle"
    }
  }

  async function checkLogin(request: LoginRequest, signal: AbortSignal): Promise<void> {
    try {
      const { operation } = await callMcp((mcp, signal) => mcp.getLoginRequest({
        name: request.name, requestId: request.requestId, oauthInstanceId: request.oauthInstanceId,
      }, { signal }), signal)
      await showLogin(request, operation, signal)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof VykorApiError && error.status === 404) {
        if (loginRequests.get(window.desktop) !== request) return
        loginRequests.delete(window.desktop)
        setLoginOperation(null)
        notify("后台未找到原授权请求，请重新发起授权。")
      } else throw error
    }
  }

  async function login(server: DesktopMcpServer): Promise<void> {
    const signal = oauthLifetime.current
    if (!connection?.platform || !signal || signal.aborted || startingLogin.current) return
    const previous = loginRequests.get(window.desktop)
    if (previous) {
      if (!previous.sending) await checkLogin(previous, signal).catch((error) => notify(errorMessage(error)))
      return
    }
    startingLogin.current = true
    setBusyName(server.name)
    let request: LoginRequest | undefined
    try {
      const oauthInstanceId = (await connection.capabilities({ signal })).mcpOAuth?.instanceId
      if (!oauthInstanceId) throw new Error("后台缺少 OAuth 实例标识。")
      signal.throwIfAborted()
      const origin: LoginRequest = {
        name: server.name, oauthInstanceId, requestId: globalThis.crypto.randomUUID(),
        sending: true, browser: "idle", openOn: signal,
      }
      request = origin
      loginRequests.set(window.desktop, origin)
      setLoginOperation({ name: origin.name, state: "pending" })
      try {
        const result = await callMcp((mcp, signal) => mcp.startLogin(origin.name, {
          oauthInstanceId, requestId: origin.requestId, callbackMode: "local", scopes: [],
        }, { signal }))
        await showLogin(origin, result.operation, signal)
      } catch (error) {
        if (!origin.loginId && error instanceof VykorApiError && error.status >= 400 && error.status < 500) {
          if (loginRequests.get(window.desktop) === origin) loginRequests.delete(window.desktop)
          if (!signal.aborted) setLoginOperation(null)
          throw error
        }
        if (!origin.loginId) {
          await checkLogin(origin, signal).catch(() => undefined)
          if (!origin.loginId && loginRequests.get(window.desktop) === origin && !signal.aborted) {
            notify("暂未确认授权请求，正在核对原授权。")
          }
        } else throw error
      }
    } catch (error) {
      if (signal.aborted) return
      const refreshed = await load(signal)
      if (signal.aborted) return
      const current = refreshed?.servers.find((item) => item.name === server.name)
      if (current?.authStatus === "valid" || current?.authStatus === "expired-refreshable") {
        notify(`授权已保存，但重连失败：${server.name}`)
      } else {
        toast.error("MCP 操作失败", errorMessage(error))
        notify(errorMessage(error))
      }
    } finally {
      startingLogin.current = false
      if (request) request.sending = false
      if (!signal.aborted) setBusyName(null)
    }
  }

  async function resumeLogin(): Promise<void> {
    const request = loginRequests.get(window.desktop)
    const signal = oauthLifetime.current
    if (!request || !signal || signal.aborted || request.sending ||
      request.browser !== "idle" || request.openOn === signal) return
    request.openOn = signal
    await checkLogin(request, signal).catch((error) => {
      if (!signal.aborted) notify(errorMessage(error))
    })
  }

  async function cancelLogin(): Promise<void> {
    const request = loginRequests.get(window.desktop)
    const signal = oauthLifetime.current
    if (!request || request.sending || !signal || signal.aborted) return
    request.openOn = undefined
    try {
      const view = await callMcp(async (mcp, signal) => {
        const { operation } = await mcp.getLoginRequest(request, { signal })
        if (operation.state !== "pending") return operation
        return mcp.cancelLogin(operation.loginId, { signal })
      }, signal)
      await showLogin(request, view, signal)
    } catch (error) {
      if (!signal.aborted) {
        await checkLogin(request, signal).catch(() => undefined)
        if (signal.aborted) return
        notify(errorMessage(error))
      }
    }
  }

  async function logout(server: DesktopMcpServer): Promise<void> {
    setBusyName(server.name)
    try {
      await callMcp((mcp, signal) => mcp.logout(server.name, { signal }))
      await load()
      connection?.signal.throwIfAborted()
      notify(`${server.name} 已退出登录`)
    } catch (error) {
      const refreshed = await load()
      const current = refreshed?.servers.find((item) => item.name === server.name)
      if (current?.authStatus === "not-logged-in") {
        notify(`已退出登录，但断开活动会话失败：${server.name}`)
      } else {
        toast.error("MCP 操作失败", errorMessage(error))
        notify(errorMessage(error))
      }
    } finally {
      setBusyName(null)
    }
  }

  async function openExport(): Promise<void> {
    setExportError("")
    try {
      const result = await callMcp((mcp, signal) => mcp.exportConfig({ signal }))
      setExportJson(JSON.stringify({ mcpServers: result.mcpServers }, null, 2))
      setExportOpen(true)
    } catch (error) {
      toast.error("MCP 操作失败", errorMessage(error))
      notify(errorMessage(error))
    }
  }

  function download(): void {
    let url: string | undefined
    try {
      url = URL.createObjectURL(new Blob([exportJson], { type: "application/json" }))
      const link = window.document.createElement("a")
      link.href = url
      link.download = "mcp-servers.json"
      window.document.body.append(link)
      try {
        link.click()
      } finally {
        link.remove()
      }
      notify("已发起 JSON 下载")
    } catch (error) {
      setExportError(`无法下载：${errorMessage(error)}。可选中上方 JSON 手动复制。`)
    } finally {
      if (url) {
        const objectUrl = url
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
      }
    }
  }

  const needle = query.trim().toLocaleLowerCase()
  const visible = servers.filter((server) => {
    const matchesFilter =
      filter === "all" || (filter === "enabled" ? server.enabled : !server.enabled)
    const matchesQuery =
      !needle ||
      `${server.name} ${server.summary} ${server.transport}`.toLocaleLowerCase().includes(needle)
    return matchesFilter && matchesQuery
  })
  const detail = servers.find((server) => server.name === detailName)

  return (
    <Tabs value={filter} onValueChange={setFilter} className="flex min-w-0 flex-col gap-6">
      {servers.length ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList
            aria-label="MCP 状态筛选"
            className="extension-tabs bg-transparent"
            wrapperClassName="w-auto"
          >
            <TabsTrigger value="all" aria-label="全部">
              全部
            </TabsTrigger>
            <TabsTrigger value="enabled" aria-label="已启用">
              已启用
            </TabsTrigger>
            <TabsTrigger value="disabled" aria-label="已停用">
              已停用
            </TabsTrigger>
          </TabsList>
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(loadError)}
            onClick={() => void openExport()}
          >
            <Download data-icon="inline-start" />
            导出 JSON
          </Button>
        </div>
      ) : null}
      {loadError ? (
        <Alert variant="destructive">
          <AlertTitle>MCP 状态未更新</AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      ) : null}
      <TabsContent value={filter} className="mt-0">
        {visible.length ? (
          <ul aria-label="已保存的 MCP 服务器">
            {visible.map((server, index) => {
              const Icon = server.transport === "stdio" ? Terminal : Globe
              const busy = busyName === server.name
              return (
                <Fragment key={server.name}>
                  {index > 0 && (
                    <li aria-hidden="true">
                      <Separator />
                    </li>
                  )}
                  <li
                    data-extension-row
                    data-enabled={server.enabled}
                    className={`flex min-h-18 items-center gap-3 py-3 ${server.enabled ? "" : "opacity-60"}`}
                  >
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <Icon className="size-5 text-muted-foreground" aria-hidden="true" />
                    </div>
                    <button
                      type="button"
                      className="min-w-0 flex-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={`查看 ${server.name} 的 MCP 配置`}
                      onClick={() => void openDetail(server)}
                    >
                      <span className="block truncate text-sm font-medium">{server.name}</span>
                      <span className="block truncate text-xs leading-5 text-muted-foreground">
                        {server.summary || "—"}
                      </span>
                      <span className="block text-xs text-muted-foreground sm:hidden">
                        {server.transport.toUpperCase()} · {statusLabel(server)}
                      </span>
                    </button>
                    <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">
                      {server.transport.toUpperCase()} · {statusLabel(server)}
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        size="sm"
                        aria-label={`${server.enabled ? "停用" : "启用"} ${server.name}`}
                        checked={server.enabled}
                        disabled={busy || Boolean(loadError)}
                        onCheckedChange={(checked) => void toggle(server, checked)}
                      />
                    </div>
                  </li>
                </Fragment>
              )
            })}
          </ul>
        ) : (
          <Empty className="py-8">
            <EmptyHeader>
              <EmptyTitle>
                {servers.length
                  ? "没有符合条件的服务器"
                  : loadError
                    ? "暂时无法显示 MCP 配置"
                    : "还没有 MCP"}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </TabsContent>
      {editor && (
        <McpEditor
          initial={editor.initial}
          editingName={editor.editingName}
          existingNames={servers
            .filter((item) => item.name !== editor.editingName)
            .map((item) => item.name)}
          onSave={saveEditor}
          onClose={() => {
            setEditor(null)
          }}
        />
      )}

      <Dialog
        open={Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) setDetailName(null)
        }}
      >
        <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-5 sm:max-w-xl">
          <DialogHeader className="pr-8">
            <DialogTitle className="break-all">{detail?.name}</DialogTitle>
            <DialogDescription>
              {detail ? `${detail.enabled ? "已启用" : "已停用"} · ${statusLabel(detail)}` : ""}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3 text-sm">
                <dt className="text-muted-foreground">传输方式</dt>
                <dd>{detail.transport.toUpperCase()}</dd>
                <dt className="text-muted-foreground">
                  {detail.transport === "stdio" ? "启动命令" : "地址"}
                </dt>
                <dd className="break-all">{detail.summary || "—"}</dd>
                <dt className="text-muted-foreground">启用状态</dt>
                <dd>{detail.enabled ? "已启用" : "已停用"}</dd>
                <dt className="text-muted-foreground">认证方式</dt>
                <dd>{authModeLabels[detail.authMode]}</dd>
                <dt className="text-muted-foreground">认证状态</dt>
                <dd>{authStatusLabels[detail.authStatus]}</dd>
                <dt className="text-muted-foreground">Runtime 状态</dt>
                <dd>{runtimeStatusLabels[detail.runtimeStatus]}</dd>
                <dt className="text-muted-foreground">已配置 scopes</dt>
                <dd>{detail.scopes.join(", ") || "（无）"}</dd>
              </dl>

              {canAuthorize(detail) ? (
                <div className="flex flex-wrap items-center gap-2">
                  {loginOperation?.name === detail.name && loginOperation.state === "pending" ? (
                    <>
                      <span role="status" className="text-xs text-muted-foreground">
                        等待浏览器授权
                      </span>
                      {loginOperation.canResume && (
                        <Button variant="outline" onClick={() => void resumeLogin()}>
                          继续浏览器授权
                        </Button>
                      )}
                      <Button variant="outline" onClick={() => void cancelLogin()}>
                        取消授权
                      </Button>
                    </>
                  ) : (
                    <>
                      {detail.authStatus === "valid" ||
                      detail.authStatus === "expired-refreshable" ? (
                        <Button
                          variant="outline"
                          disabled={busyName === detail.name}
                          onClick={() => void logout(detail)}
                        >
                          退出登录
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          disabled={busyName === detail.name}
                          onClick={() => void login(detail)}
                        >
                          {detail.authStatus === "reauthentication-required"
                            ? "重新授权"
                            : "浏览器授权"}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              ) : detail.authMode === "none" ? (
                <p className="text-xs text-muted-foreground">该服务无需认证。</p>
              ) : null}

              {detailJson && (
                <details className="text-sm">
                  <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    查看完整配置 JSON（可能包含环境变量值或请求头）
                  </summary>
                  <pre className="mt-3 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                    {detailJson}
                  </pre>
                </details>
              )}
            </div>
          )}
          <Separator />
          <DialogFooter className="shrink-0 flex-row justify-between sm:justify-between">
            <Button
              variant="destructive"
              disabled={busyName === detail?.name}
              onClick={() => {
                setRemoveError("")
                setRemoveName(detailName)
              }}
            >
              <Trash2 data-icon="inline-start" />
              移除
            </Button>
            <Button
              variant="outline"
              disabled={busyName === detail?.name}
              onClick={() => {
                if (detail) void openEditor(detail)
              }}
            >
              <Pencil data-icon="inline-start" />
              编辑配置
            </Button>
          </DialogFooter>
          <AlertDialog
            open={removeName !== null}
            onOpenChange={(open) => {
              if (!open) setRemoveName(null)
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>移除 MCP 服务？</AlertDialogTitle>
                <AlertDialogDescription>
                  将从全局配置移除「{removeName}」，并清理其本地 OAuth 凭据；已有会话会同步断开。
                </AlertDialogDescription>
              </AlertDialogHeader>
              {removeError && <FieldError>{removeError}</FieldError>}
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <Button variant="destructive" onClick={() => void remove()}>
                  移除配置
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </DialogContent>
      </Dialog>

      <Dialog open={exportOpen} onOpenChange={setExportOpen}>
        <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 sm:max-w-2xl">
          <DialogHeader className="pr-8">
            <DialogTitle>导出 MCP 配置</DialogTitle>
            <DialogDescription>
              包含全局 {servers.length} 个 MCP 服务的真实配置及启用状态。JSON
              可能包含环境变量值或请求头，请妥善保管；OAuth 令牌不会出现在这里。
            </DialogDescription>
          </DialogHeader>
          <Field className="min-h-0 overflow-y-auto">
            <FieldLabel htmlFor="mcp-export-json">导出 JSON</FieldLabel>
            <Textarea
              id="mcp-export-json"
              readOnly
              value={exportJson}
              className="[field-sizing:fixed] min-h-48 font-mono text-xs leading-5"
              spellCheck={false}
              onFocus={(event) => event.target.select()}
            />
          </Field>
          {exportError && <FieldError>{exportError}</FieldError>}
          <DialogFooter className="shrink-0">
            <Button variant="ghost" onClick={() => setExportOpen(false)}>
              关闭
            </Button>
            <Button onClick={download}>
              <Download data-icon="inline-start" />
              下载 JSON
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Tabs>
  )
}
