import { Link } from "@tanstack/react-router"
import { isOptionalDesktopPermission } from "@vykor/protocol"
import { VykorApiError, type PluginArchivePreview, type PluginGitPreview } from "@rzx/client"
import { useDesktopExtensions } from "../../shell/desktop-extensions/context"
import { desktopExtensionKey } from "@shared/desktop-extension-types"
import { InstallPermissionFields } from "./install-permission-fields"
import { Marketplace } from "./marketplace"
import { useEffect, useRef, useState } from "react"
import { CircleAlert, Ellipsis, Trash2 } from "lucide-react"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@renderer/components/ui/alert-dialog"
import { Button, buttonVariants } from "@renderer/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@renderer/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@renderer/components/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@renderer/components/ui/empty"
import { Input } from "@renderer/components/ui/input"
import { Separator } from "@renderer/components/ui/separator"
import { Skeleton } from "@renderer/components/ui/skeleton"
import { Spinner } from "@renderer/components/ui/spinner"
import { Switch } from "@renderer/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@renderer/components/motion/tabs"
import { toast } from "@renderer/lib/toast"
import { PLUGIN_UPDATE_BUSY_MESSAGE, pluginErrorMessage as errorText } from "@renderer/lib/plugin-error"
import { sidebarQuery, useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type {
  DesktopPluginArchiveConfirmResult,
  DesktopPluginArchiveFailureDetail,
  DesktopPluginInfo,
  DesktopPluginSnapshot,
} from "@shared/plugin-types"
import { selectedPluginPermissions } from "@shared/plugin-types"
import { PluginDetailsDialog } from "@renderer/components/desktop/settings-page/plugins/plugin-settings-content"
import { ExtensionRow } from "../shared/plugin-catalog"
import { PluginDetail } from "./plugin-detail"
export interface PluginManagerProps {
  query: string
  sourceAddRequest?: number
  addRequest: number
  gitAddRequest: number
  refreshRequest: number
  projectPath: string
  notify: (message: string) => void
  onDetailChange?: (open: boolean) => void
  onUse?: (plugin: DesktopPluginInfo, prompt: string) => Promise<void>
}
const pluginKey = (plugin: DesktopPluginInfo) => `${plugin.scope}::${plugin.identity.id}`

export function PluginManager(props: PluginManagerProps): React.JSX.Element {
  const connection = useSidebarConnection()
  const scope = JSON.stringify([sidebarQuery.revision(), props.projectPath])
  const [previousScope, setPreviousScope] = useState(scope)
  const [snapshot, setSnapshot] = useState<DesktopPluginSnapshot | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const [mode, setMode] = useState("installed")
  const [marketDetail, setMarketDetail] = useState(false)
  const [installedDetail, setInstalledDetail] = useState(false)
  const detailOpen = mode === "marketplace" ? marketDetail : installedDetail
  useEffect(() => {
    props.onDetailChange?.(detailOpen)
  }, [detailOpen, props.onDetailChange])
  useEffect(() => {
    if (props.sourceAddRequest) setMode("marketplace")
  }, [props.sourceAddRequest])
  useEffect(() => {
    if (props.addRequest || props.gitAddRequest) setMode("installed")
  }, [props.addRequest, props.gitAddRequest])
  // Reset before the new installed list captures its initial snapshot.
  if (previousScope !== scope) {
    setPreviousScope(scope)
    setSnapshot(null)
    setDetailKey(null)
    setInstalledDetail(false)
  }
  function updateInstalled(next: DesktopPluginSnapshot, openId?: string) {
    setSnapshot(next)
    const target =
      openId && next.plugins.find((plugin) => plugin.identity.id === openId && plugin.scope === "user")
    if (target) {
      setDetailKey(pluginKey(target))
      setMode("installed")
    }
  }
  return (
    <div className="flex flex-col gap-5">
      {!detailOpen ? (
        <Tabs value={mode} onValueChange={setMode}>
          <TabsList
            className="extension-tabs bg-transparent"
            wrapperClassName="w-auto"
            aria-label="插件浏览方式"
          >
            <TabsTrigger value="marketplace">浏览市场</TabsTrigger>
            <TabsTrigger value="installed">已安装</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      <div hidden={mode !== "marketplace"}>
        <Marketplace
          {...props}
          isActive={mode === "marketplace"}
          notify={toast.success}
          onDetailChange={setMarketDetail}
          onInstalledSnapshot={updateInstalled}
        />
      </div>
      <div hidden={mode !== "installed"}>
        <InstalledPluginManager
          key={scope}
          connection={connection}
          {...props}
          snapshot={snapshot}
          setSnapshot={setSnapshot}
          detailKey={detailKey}
          setDetailKey={setDetailKey}
          onDetailChange={setInstalledDetail}
        />
      </div>
    </div>
  )
}

type PluginSelection = { cwd: string; signal: AbortSignal; expiresAt: number } & (
  | { archive: File; preview: PluginArchivePreview }
  | { url: string; ref?: string; preview: PluginGitPreview }
)
type PluginTarget = Pick<PluginSelection, "cwd" | "signal">
const displayName = (plugin: DesktopPluginInfo): string =>
  plugin.identity.displayName ?? plugin.identity.name ?? plugin.identity.id
const needsAttention = (plugin: DesktopPluginInfo): boolean =>
  plugin.runtimeStatus.state === "failed" || plugin.runtimeStatus.state === "degraded"
const pluginRuntimeLabel = (plugin: DesktopPluginInfo): string => plugin.runtimeStatus.message
function InstalledPluginManager({
  connection,
  snapshot,
  setSnapshot,
  detailKey,
  setDetailKey,
  query,
  addRequest,
  gitAddRequest,
  refreshRequest,
  projectPath,
  notify,
  onDetailChange,
  onUse,
}: PluginManagerProps & {
  connection: SidebarConnection | undefined
  snapshot: DesktopPluginSnapshot | null
  setSnapshot: React.Dispatch<React.SetStateAction<DesktopPluginSnapshot | null>>
  detailKey: string | null
  setDetailKey: (key: string | null) => void
}): React.JSX.Element {
  const pluginClient = connection?.platform?.plugins
  const signal = connection?.signal
  const archiveInput = useRef<HTMLInputElement>(null)
  const pickerTarget = useRef<PluginTarget | null>(null)
  const currentTarget = useRef({ cwd: projectPath, signal })
  currentTarget.current = { cwd: projectPath, signal }
  const catalog = useDesktopExtensions()?.snapshot
  const [loading, setLoading] = useState(Boolean(pluginClient))
  const [busy, setBusy] = useState(Boolean(pluginClient))
  const [filter, setFilter] = useState("all")
  const [manageOpen, setManageOpen] = useState(false)
  const [removal, setRemoval] = useState<{ key: string; name: string } | null>(null)
  const [uninstallError, setUninstallError] = useState<string | null>(null)
  const [optionalPermissions, setOptionalPermissions] = useState<string[]>([])
  const [approval, setApproval] = useState<PluginSelection | null>(null)
  const [gitDialogOpen, setGitDialogOpen] = useState(false)
  const [gitUrl, setGitUrl] = useState("")
  const [gitRef, setGitRef] = useState("")
  const [queuedArchive, setQueuedArchive] = useState<{ file: File; cwd: string; signal: AbortSignal } | null>(null)
  const lock = useRef(false)
  const mounted = useRef(true)
  const loadId = useRef(0)
  const previousRefresh = useRef(refreshRequest)
  const previousAdd = useRef(addRequest)
  const previousGitAdd = useRef(gitAddRequest)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  function reportFeedback(
    message: string,
    options: { details?: DesktopPluginArchiveFailureDetail[]; destructive?: boolean } = {}
  ): void {
    const description = options.details?.length
      ? options.details.map((detail) => detail.code).join("；")
      : undefined
    if (options.destructive) toast.error(message, description)
    else toast.success(message, description)
  }
  function isCurrent(target: PluginTarget): boolean {
    return mounted.current && !target.signal.aborted &&
      currentTarget.current.signal === target.signal && currentTarget.current.cwd === target.cwd
  }
  async function readPlugins(): Promise<DesktopPluginSnapshot> {
    if (!pluginClient || !signal) throw new Error("后台插件管理暂不可用。")
    return { cwd: projectPath, ...await pluginClient.list({ cwd: projectPath, signal }) }
  }
  useEffect(() => {
    if (!pluginClient || !signal) {
      setLoading(false)
      setBusy(false)
      return
    }
    const requestId = ++loadId.current
    let cancelled = false
    lock.current = true
    void readPlugins()
      .then((value) => {
        if (!cancelled && !signal.aborted) setSnapshot((current) => (current === snapshot ? value : current))
      })
      .catch((cause) => {
        if (!cancelled) reportFeedback(errorText(cause), { destructive: true })
      })
      .finally(() => {
        if (requestId === loadId.current) lock.current = false
        if (!cancelled) {
          setLoading(false)
          setBusy(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [pluginClient, signal, projectPath])
  function applyImportResult(
    result: DesktopPluginArchiveConfirmResult,
    requestedPermissions: string[]
  ): void {
    if (result.status === "installed") {
      if (result.snapshot) setSnapshot(result.snapshot)
      const next = requestedPermissions.includes("desktop:render")
        ? "可在「已安装」打开或查看插件。"
        : "将在下次对话中生效。"
      notify(
        `${result.pluginName} 已安装或更新，${next}${result.snapshot ? "" : "插件列表可刷新。"}`
      )
      return
    }
    if (result.status === "unknown") {
      reportFeedback(result.message, { details: result.details })
      return
    }
    if (result.details[0]?.code === "plugin_in_use") {
      toast.info(PLUGIN_UPDATE_BUSY_MESSAGE)
      return
    }
    reportFeedback(result.message || "导入插件失败，请重试。", {
      details: result.details,
      destructive: true,
    })
  }
  async function previewArchive(archive: File): Promise<void> {
    if (!pluginClient || !signal || signal.aborted || lock.current) return
    const target = { cwd: projectPath, signal }
    lock.current = true
    setBusy(true)
    try {
      const preview = await pluginClient.previewArchive({ cwd: projectPath, archive }, { signal })
      await processInstallPreview({ ...target, archive, preview, expiresAt: Date.now() + 600_000 })
    } catch (cause) {
      if (isCurrent(target)) reportFeedback("导入插件包失败，请检查插件包后重试。", {
        destructive: true, details: pluginFailureDetails(cause),
      })
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function confirmInstall(): Promise<void> {
    if (!approval || lock.current) return
    lock.current = true
    setBusy(true)
    setApproval(null)
    try {
      const result = await installSelected(approval, optionalPermissions)
      if (!isCurrent(approval)) return
      applyImportResult(result, approval.preview.requestedPermissions)
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (!addRequest || addRequest === previousAdd.current) return
    previousAdd.current = addRequest
    if (!pluginClient || !signal || signal.aborted) {
      reportFeedback("后台插件管理暂不可用。", { destructive: true })
      return
    }
    pickerTarget.current = { cwd: projectPath, signal }
    archiveInput.current?.click()
  }, [addRequest, pluginClient, signal, projectPath])
  useEffect(() => {
    if (!queuedArchive || busy || lock.current) return
    setQueuedArchive(null)
    if (queuedArchive.cwd === projectPath && queuedArchive.signal === signal)
      void previewArchive(queuedArchive.file)
  }, [busy, queuedArchive, projectPath, signal])
  useEffect(() => {
    setApproval(null)
  }, [projectPath, signal])
  useEffect(() => {
    if (!gitAddRequest || gitAddRequest === previousGitAdd.current) return
    previousGitAdd.current = gitAddRequest
    setGitDialogOpen(true)
  }, [gitAddRequest])
  async function importGit(): Promise<void> {
    if (!pluginClient || !signal || lock.current) return
    const url = gitUrl.trim()
    const ref = gitRef.trim()
    if (!url) {
      reportFeedback("请输入 Git 地址。", { destructive: true })
      return
    }
    lock.current = true
    setBusy(true)
    try {
      setGitDialogOpen(false)
      const input = { cwd: projectPath, url, ...(ref ? { ref } : {}) }
      const preview = await pluginClient.previewGit(input, { signal })
      await processInstallPreview({ ...input, signal, preview, expiresAt: Date.now() + 600_000 })
    } catch (cause) {
      if (mounted.current && !signal.aborted) reportFeedback(errorText(cause), { destructive: true })
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function processInstallPreview(candidate: PluginSelection): Promise<void> {
    if (!isCurrent(candidate)) return
    if (candidate.preview.approvalRequired || candidate.preview.replacementRequired) {
      setOptionalPermissions([])
      setApproval(candidate)
      return
    }
    const result = await installSelected(candidate, [])
    if (isCurrent(candidate))
      applyImportResult(result, candidate.preview.requestedPermissions)
  }
  async function installSelected(candidate: PluginSelection, optionalPermissions: string[]): Promise<DesktopPluginArchiveConfirmResult> {
    if (!pluginClient || !signal || !isCurrent(candidate) || candidate.expiresAt <= Date.now()) {
      return { status: "failed", message: "请重新选择并预览插件。", details: [] }
    }
    const { cwd, preview } = candidate
    const pluginName = preview.identity.displayName ?? preview.identity.name
    const permissionSelection = {
      cwd,
      approvedPermissions: selectedPluginPermissions(preview.requestedPermissions, optionalPermissions),
      ...(preview.replacementRequired ? { allowSourceChange: true } : {}),
    }
    try {
      if ("archive" in candidate) {
        await pluginClient.installArchive({
          ...permissionSelection, archive: candidate.archive, expectedArchiveDigest: candidate.preview.archiveDigest,
        }, { signal })
      } else {
        await pluginClient.installGit({
          ...permissionSelection, url: candidate.url, ...(candidate.ref ? { ref: candidate.ref } : {}),
          expectedSourceDigest: candidate.preview.sourceDigest,
        }, { signal })
      }
    } catch (cause) {
      if (cause instanceof VykorApiError && cause.status >= 400 && cause.status < 500) {
        const details = pluginFailureDetails(cause)
        const message = "archive" in candidate
          ? details[0]?.code === "plugin_archive_changed"
            ? "请重新选择插件包。"
            : "导入插件包失败，请检查插件包后重试。"
          : errorText(cause)
        return { status: "failed", message, details }
      }
      const snapshot = await readPlugins().catch(() => undefined)
      if (snapshot && isCurrent(candidate)) setSnapshot(snapshot)
      return { status: "unknown", pluginName, message: "安装结果暂时无法确认，请刷新插件列表。" }
    }
    const snapshot = await readPlugins().catch(() => undefined)
    return snapshot ? { status: "installed", pluginName, snapshot } : { status: "installed", pluginName, refreshPending: true }
  }
  useEffect(() => {
    if (refreshRequest === previousRefresh.current || !pluginClient || !signal || busy || lock.current) return
    previousRefresh.current = refreshRequest
    lock.current = true
    setBusy(true)
    void readPlugins()
      .then((value) => {
        if (mounted.current && !signal.aborted) {
          setSnapshot(value)
          notify("插件列表已刷新。")
        }
      })
      .catch((cause) => {
        if (mounted.current) reportFeedback(errorText(cause), { destructive: true })
      })
      .finally(() => {
        lock.current = false
        if (mounted.current) setBusy(false)
      })
  }, [pluginClient, signal, notify, projectPath, refreshRequest, busy])
  async function mutate(plugin: DesktopPluginInfo, uninstall = false): Promise<void> {
    if (!pluginClient || !signal || lock.current || plugin.scope === "managed") return
    lock.current = true
    setBusy(true)
    if (uninstall) setUninstallError(null)
    try {
      const input = { cwd: projectPath }
      const id = plugin.identity.id
      await (uninstall
        ? pluginClient.uninstall(id, input, { signal })
        : plugin.enabled
          ? pluginClient.disable(id, input, { signal })
          : pluginClient.enable(id, input, { signal }))
      const result = await readPlugins()
      if (!mounted.current || signal.aborted) return
      setSnapshot(result)
      if (uninstall) {
        setRemoval(null)
        setDetailKey(null)
        setManageOpen(false)
      }
      notify(`${displayName(plugin)} 已${uninstall ? "卸载" : plugin.enabled ? "禁用" : "启用"}。`)
    } catch (cause) {
      if (mounted.current && !signal.aborted) {
        const message = errorText(cause)
        const snapshot = await readPlugins().catch(() => undefined)
        if (!mounted.current || signal.aborted) return
        if (snapshot) setSnapshot(snapshot)
        if (uninstall) setUninstallError(message)
        reportFeedback(message, { destructive: true })
      }
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const matches = (...values: (string | undefined)[]): boolean =>
    values.join(" ").toLocaleLowerCase().includes(normalizedQuery)
  const plugins = snapshot?.plugins ?? []
  const visiblePlugins = plugins.filter(
    (plugin) =>
      matches(
        displayName(plugin),
        plugin.identity.id,
        plugin.identity.version,
        plugin.presentation?.description,
        plugin.sourceFormat
      ) &&
      (filter === "all" || (filter === "enabled" ? plugin.enabled : needsAttention(plugin)))
  )
  const detail = plugins.find((plugin) => pluginKey(plugin) === detailKey) ?? null
  function desktopEntries(plugin: DesktopPluginInfo) {
    if (!plugin.enabled || plugin.installation !== "installed" || !catalog?.online) return []
    return catalog.entries.filter(
      (entry) =>
        entry.pluginId === plugin.identity.id &&
        entry.version === plugin.identity.version &&
        entry.scope === plugin.scope
    )
  }
  const detailOpen = Boolean(detail)
  useEffect(() => {
    onDetailChange?.(detailOpen)
  }, [detailOpen, onDetailChange])
  return (
    <div className="flex flex-col gap-9">
      {detail ? (
        <PluginDetail
          key={pluginKey(detail)}
          plugin={detail}
          hasDesktopEntries={desktopEntries(detail).length > 0}
          onUse={onUse}
          onBack={() => {
            setDetailKey(null)
            setManageOpen(false)
          }}
          onManage={() => setManageOpen(true)}
        />
      ) : (
        <>
          {snapshot?.warnings.length ? (
            <Alert>
              <CircleAlert />
              <AlertDescription>{snapshot.warnings.join("；")}</AlertDescription>
            </Alert>
          ) : null}
          {loading ? (
            <div className="flex gap-6 py-2" aria-label="正在加载插件">
              {[1, 2, 3, 4].map((id) => (
                <Skeleton key={id} className="size-11 rounded-xl" />
              ))}
            </div>
          ) : !plugins.length ? (
            <NoPlugins />
          ) : (
            <section className="flex flex-col gap-3" aria-labelledby="plugin-list-title">
              <Tabs
                value={filter}
                onValueChange={setFilter}
                className="flex min-w-0 flex-col gap-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 id="plugin-list-title" className="text-sm font-medium">
                    我的插件
                  </h2>
                  <TabsList
                    className="extension-tabs bg-transparent"
                    wrapperClassName="w-auto"
                    aria-label="插件状态"
                  >
                    <TabsTrigger value="all" aria-label="全部">
                      全部
                    </TabsTrigger>
                    <TabsTrigger value="enabled" aria-label="已启用">
                      已启用
                    </TabsTrigger>
                    <TabsTrigger value="attention" aria-label="需处理">
                      需处理
                    </TabsTrigger>
                  </TabsList>
                </div>
                <Separator />
                <TabsContent value={filter} className="mt-0">
                  {visiblePlugins.length ? (
                    <div className="grid grid-cols-1 gap-x-10 md:grid-cols-2">
                      {visiblePlugins.map((plugin) => {
                        const workbenches = desktopEntries(plugin).filter(
                          (entry) => entry.placement === "main.page"
                        )
                        return (
                          <ExtensionRow
                            key={pluginKey(plugin)}
                            name={displayName(plugin)}
                            icon={plugin.presentation?.icon}
                            description={
                              plugin.presentation?.description ||
                              `${plugin.identity.version} · ${plugin.scope === "managed" ? "由组织管理" : "个人安装"} · ${pluginRuntimeLabel(plugin)}`
                            }
                            status={
                              plugin.presentation?.description
                                ? pluginRuntimeLabel(plugin)
                                : undefined
                            }
                            onClick={() => setDetailKey(pluginKey(plugin))}
                            action={
                              <div className="flex items-center gap-2">
                                {workbenches.length === 1 && (
                                  <Link
                                    to="/workbench/$contributionKey"
                                    params={{
                                      contributionKey: desktopExtensionKey(workbenches[0]!),
                                    }}
                                    className={buttonVariants({
                                      variant: "outline",
                                      shape: "pill",
                                      size: "sm",
                                    })}
                                    aria-label={"打开 " + workbenches[0]!.title}
                                  >
                                    打开工作台
                                  </Link>
                                )}
                                {workbenches.length > 1 && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    shape="pill"
                                    onClick={() => setDetailKey(pluginKey(plugin))}
                                  >
                                    选择工作台
                                  </Button>
                                )}
                                <Switch
                                  size="sm"
                                  checked={plugin.enabled}
                                  disabled={busy || plugin.scope === "managed"}
                                  aria-label={`${plugin.enabled ? "禁用" : "启用"} ${displayName(plugin)}`}
                                  onCheckedChange={() => void mutate(plugin)}
                                />
                                <DropdownMenu>
                                  <DropdownMenuTrigger
                                    render={<Button variant="ghost" size="icon-sm" />}
                                    aria-label={`${displayName(plugin)} 更多操作`}
                                  >
                                    <Ellipsis />
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuGroup>
                                      <DropdownMenuItem
                                        onClick={() => setDetailKey(pluginKey(plugin))}
                                      >
                                        查看详情
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        disabled={busy || plugin.scope === "managed"}
                                        variant="destructive"
                                        onClick={() =>
                                          setRemoval({
                                            key: pluginKey(plugin),
                                            name: displayName(plugin),
                                          })
                                        }
                                      >
                                        卸载
                                      </DropdownMenuItem>
                                    </DropdownMenuGroup>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            }
                          />
                        )
                      })}
                    </div>
                  ) : (
                    <NoPlugins searched={Boolean(normalizedQuery) || filter !== "all"} />
                  )}
                </TabsContent>
              </Tabs>
            </section>
          )}
        </>
      )}
      <PluginDetailsDialog
        error=""
        plugin={manageOpen ? detail : null}
        onOpenChange={(open) => !open && setManageOpen(false)}
        actions={
          detail ? (
            <div className="flex items-center justify-between gap-3 py-2">
              <label className="flex items-center gap-3">
                <Switch
                  checked={detail.enabled}
                  disabled={busy || detail.scope === "managed"}
                  onCheckedChange={() => void mutate(detail)}
                />
                {detail.scope === "managed" ? "由组织管理" : detail.enabled ? "已启用" : "已禁用"}
              </label>
              <Button
                variant="destructive"
                disabled={busy || detail.scope === "managed"}
                onClick={() => setRemoval({ key: pluginKey(detail), name: displayName(detail) })}
              >
                <Trash2 data-icon="inline-start" />
                卸载
              </Button>
            </div>
          ) : null
        }
      />
      <Dialog
        open={gitDialogOpen}
        onOpenChange={(open) => {
          if (!busy) setGitDialogOpen(open)
        }}
      >
        <DialogContent className="gap-5 p-6 sm:max-w-lg">
          <DialogHeader className="pr-8">
            <DialogTitle>从 Git 安装插件</DialogTitle>
            <DialogDescription>
              输入 Native Plugin 仓库地址；branch、tag 或 commit 可不填。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Input
              value={gitUrl}
              disabled={busy || !pluginClient}
              placeholder="https://github.com/acme/plugin.git"
              aria-label="Git 插件地址"
              onChange={(event) => setGitUrl(event.target.value)}
            />
            <Input
              value={gitRef}
              disabled={busy || !pluginClient}
              placeholder="branch / tag / commit，可空"
              aria-label="Git ref"
              onChange={(event) => setGitRef(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setGitDialogOpen(false)}>
              取消
            </Button>
            <Button disabled={busy || !pluginClient || !gitUrl.trim()} onClick={() => void importGit()}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              安装
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={Boolean(removal)}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setRemoval(null)
            setUninstallError(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>卸载插件 {removal?.name}？</AlertDialogTitle>
            <AlertDialogDescription>
              将移除插件安装记录与缓存。本地链接插件的源目录不会被删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {uninstallError ? (
            <p role="alert" className="text-sm break-words whitespace-pre-wrap text-destructive">
              {uninstallError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                const plugin = plugins.find((item) => pluginKey(item) === removal?.key)
                if (plugin) void mutate(plugin, true)
              }}
            >
              {busy ? <Spinner data-icon="inline-start" /> : null}
              确认卸载
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <input
        ref={archiveInput}
        type="file"
        accept=".zip,.tar,.tgz,.tar.gz"
        aria-label="选择插件包"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          const target = pickerTarget.current
          pickerTarget.current = null
          if (file && target && isCurrent(target)) setQueuedArchive({ file, ...target })
        }}
      />
      <AlertDialog
        open={Boolean(approval)}
        onOpenChange={(open) => {
          if (!open && !busy) setApproval(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>安装「{approval?.preview.identity.displayName ?? approval?.preview.identity.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              {approval?.preview.replacementRequired
                ? "将替换现有插件并更换安装来源，请确认此操作及以下权限。"
                : approval?.preview.requestedPermissions.some(isOptionalDesktopPermission)
                  ? "确认安装权限并选择要开放的会话能力。"
                  : "该插件需要以下权限才能正常工作。"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <InstallPermissionFields
            requested={approval?.preview.requestedPermissions ?? []}
            selected={optionalPermissions}
            select={setOptionalPermissions}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => void confirmInstall()}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              安装
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
function pluginFailureDetails(error: unknown): DesktopPluginArchiveFailureDetail[] {
  if (!(error instanceof VykorApiError) || !error.body || typeof error.body !== "object")
    return []
  const body = error.body as { code?: unknown; diagnostics?: unknown }
  const codes = [body.code]
  if (Array.isArray(body.diagnostics)) {
    for (const diagnostic of body.diagnostics) codes.push(diagnostic?.code)
  }
  return [...new Set(codes)]
    .filter((code): code is string => typeof code === "string" && /^[a-z0-9_-]+$/i.test(code))
    .map((code) => ({ code }))
}
function NoPlugins({ searched }: { searched?: boolean }): React.JSX.Element {
  return (
    <Empty className="py-8">
      <EmptyHeader>
        <EmptyTitle>{searched ? "没有找到匹配的插件" : "还没有插件"}</EmptyTitle>
        {searched ? <EmptyDescription>试试其他关键词或切换筛选条件。</EmptyDescription> : null}
      </EmptyHeader>
    </Empty>
  )
}
