import { InstallPermissionFields } from "./install-permission-fields"
import { useEffect, useRef, useState } from "react"
import { VykorApiError } from "@rzx/client"
import type { MarketplaceCatalog, MarketplaceEntry, MarketplaceOperation, MarketplacePreview } from "@vykor/protocol"
import type {
  DesktopPluginSnapshot,
  DesktopPluginInfo,
} from "@shared/plugin-types"
import { selectedPluginPermissions } from "@shared/plugin-types"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Switch } from "@renderer/components/ui/switch"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@renderer/components/ui/dialog"
import { PLUGIN_UPDATE_BUSY_MESSAGE, pluginErrorMessage } from "@renderer/lib/plugin-error"
import { toast } from "@renderer/lib/toast"
import { useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { CircleCheck, Plus, RefreshCw, Settings2 } from "lucide-react"
import { Skeleton } from "@renderer/components/ui/skeleton"
import { ExtensionRow } from "../shared/plugin-catalog"
import { MarketplaceDetail } from "./marketplace-detail"

type Candidate = { cwd: string; library: string; connection: SidebarConnection; preview: MarketplacePreview; entry: MarketplaceEntry }
type OperationScope = { id: string; cwd: string; library: string }
const emptyCatalog: MarketplaceCatalog = { entries: [], sources: [] }

function marketplaceInstallation(snapshot: DesktopPluginSnapshot | null, pluginId?: string) {
  return snapshot?.plugins.find((item) => item.scope === "user" && item.identity.id === pluginId)
}

function matchesInstalledDesktop(
  entry: MarketplaceEntry,
  snapshot: DesktopPluginSnapshot | null
): boolean {
  const plugin = marketplaceInstallation(snapshot, entry.plugin.id)
  return (
    plugin?.installation === "installed" &&
    plugin.identity.version === entry.plugin.version &&
    plugin.provenance?.sourceId === entry.sourceId
  )
}

export function Marketplace({
  query,
  projectPath,
  refreshRequest,
  sourceAddRequest = 0,
  notify,
  onUse,
  onDetailChange,
  onInstalledSnapshot,
  isActive = true,
}: {
  query: string
  projectPath: string
  refreshRequest: number
  sourceAddRequest?: number
  notify: (message: string) => void
  onUse?: (plugin: DesktopPluginInfo, prompt: string) => Promise<void>
  onInstalledSnapshot: (snapshot: DesktopPluginSnapshot, openId?: string) => void
  onDetailChange?: (open: boolean) => void
  isActive?: boolean
}): React.JSX.Element {
  const connection = useSidebarConnection()
  const api = connection?.platform?.plugins
  const signal = connection?.signal
  const [currentLibrary, setCurrentLibrary] = useState<{ connection: SidebarConnection; cwd: string; id: string }>()
  const [loadedCatalog, setCatalog] = useState<MarketplaceCatalog>(emptyCatalog)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [url, setUrl] = useState("")
  const [selected, setSelected] = useState<MarketplaceEntry | null>(null)
  const [optionalPermissions, setOptionalPermissions] = useState<string[]>([])
  const [approval, setApproval] = useState<MarketplacePreview | null>(null)
  const [operation, setOperation] = useState<MarketplaceOperation | null>(null)
  const [installed, setInstalled] = useState<DesktopPluginSnapshot | null>(null)
  const generation = useRef(0)
  const navigation = useRef(0)
  const handle = useRef<Candidate | null>(null)
  const lock = useRef(false)
  const previousRefresh = useRef(refreshRequest)
  const previousAdd = useRef(sourceAddRequest)
  const operationScope = useRef<OperationScope | null>(null)
  const operationEntry = useRef<MarketplaceEntry | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const wasDetailOpen = useRef(false)
  const sameScope = currentLibrary?.connection === connection && currentLibrary?.cwd === projectPath
  const catalog = sameScope ? loadedCatalog : emptyCatalog
  const detail =
    selected &&
    catalog.entries.find(
      (entry) => entry.sourceId === selected.sourceId && entry.plugin.id === selected.plugin.id
    )
  const detailOpen = Boolean(detail)
  function browse(entry: MarketplaceEntry | null) {
    navigation.current++
    setSelected(entry)
  }
  useEffect(() => {
    if (!isActive) navigation.current++
  }, [isActive])
  useEffect(() => {
    if (wasDetailOpen.current && !detailOpen) heading.current?.focus({ preventScroll: true })
    wasDetailOpen.current = detailOpen
    onDetailChange?.(detailOpen)
  }, [detailOpen, onDetailChange])
  async function load(refresh = false) {
    if (!api || !connection || !signal) {
      setLoading(false)
      return
    }
    const current = generation.current
    try {
      const [result, plugins, id] = await Promise.all([
        api.marketplaceCatalog({ cwd: projectPath, refresh }, { signal }),
        api.list({ cwd: projectPath, signal }),
        connection.library({ signal }),
      ])
      const snapshot = { cwd: projectPath, ...plugins }
      if (current === generation.current && !signal.aborted) {
        setCurrentLibrary({ connection, cwd: projectPath, id })
        setCatalog(result)
        setInstalled(snapshot ?? null)
        setError("")
        return { catalog: result, snapshot }
      }
    } catch (cause) {
      if (current === generation.current) setError(pluginErrorMessage(cause))
    } finally {
      if (current === generation.current) setLoading(false)
    }
    return undefined
  }
  useEffect(() => {
    if (!isActive) return
    generation.current++
    void load()
    return () => {
      generation.current++
      const candidate = handle.current
      handle.current = null
      if (candidate) void discard(candidate)
    }
  }, [projectPath, connection, isActive])
  useEffect(() => {
    if (previousRefresh.current === refreshRequest) return
    previousRefresh.current = refreshRequest
    if (isActive) void load(true)
  }, [refreshRequest])
  useEffect(() => {
    if (previousAdd.current === sourceAddRequest) return
    previousAdd.current = sourceAddRequest
    setSourcesOpen(true)
  }, [sourceAddRequest])
  async function receive(
    result: MarketplaceOperation,
    stillBrowsing: () => boolean,
    owner = operationEntry.current
  ): Promise<void> {
    const current = generation.current
    operationEntry.current = owner
    setOperation(result)
    if (result.status === "failed" && result.code === "plugin_marketplace_plugin_in_use") {
      toast.info(PLUGIN_UPDATE_BUSY_MESSAGE)
    } else if (result.status === "installed") {
      if (owner?.plugin.componentTypes.includes("desktop")) {
        notify(`${result.message} 使用入口见插件详情。`)
      } else notify(result.message)
      const fresh = await load()
      if (!fresh?.snapshot || current !== generation.current) return
      const installedDesktop =
        stillBrowsing() &&
        owner?.plugin.componentTypes.includes("desktop") &&
        result.pluginId === owner.plugin.id &&
        matchesInstalledDesktop(owner, fresh.snapshot)
      if (installedDesktop) setSelected(null)
      onInstalledSnapshot(fresh.snapshot, installedDesktop ? result.pluginId : undefined)
    }
  }
  async function run(action: (stillBrowsing: () => boolean) => Promise<void>): Promise<void> {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    const current = generation.current
    const view = navigation.current
    try {
      await action(() => view === navigation.current && current === generation.current)
    } catch (cause) {
      if (current === generation.current) setError(pluginErrorMessage(cause))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  async function preview(entry: MarketplaceEntry): Promise<void> {
    if (!api || !connection || !signal || !sameScope || !currentLibrary) return
    const current = generation.current
    await run(async (stillBrowsing) => {
      const result = await api.marketplacePreview({
        cwd: projectPath,
        sourceId: entry.sourceId,
        pluginId: entry.plugin.id,
        version: entry.plugin.version,
      }, { signal })
      const candidate = { cwd: projectPath, library: currentLibrary.id, connection, preview: result, entry }
      if (signal.aborted || current !== generation.current || !stillBrowsing()) {
        await discard(candidate)
        return
      }
      handle.current = candidate
      if (!result.approvalRequired && !result.replacementRequired) await install(stillBrowsing, [])
      else {
        setOptionalPermissions([])
        setApproval(result)
      }
    })
  }
  async function discard(candidate: Candidate): Promise<void> {
    await candidate.connection.platform?.plugins.marketplaceCancel(
      { candidateId: candidate.preview.candidateId }, { signal: candidate.connection.signal },
    ).catch(() => undefined)
  }
  async function cancel(): Promise<void> {
    const candidate = handle.current
    handle.current = null
    setApproval(null)
    if (candidate) await discard(candidate)
  }
  async function install(stillBrowsing: () => boolean, optional: string[]): Promise<void> {
    const candidate = handle.current
    if (!api || !signal || !candidate || candidate.connection !== connection || candidate.cwd !== projectPath) return
    signal.throwIfAborted()
    handle.current = null
    setApproval(null)
    const current = generation.current
    const id = globalThis.crypto.randomUUID()
    const scope = { id, cwd: candidate.cwd, library: candidate.library }
    operationScope.current = scope
    operationEntry.current = candidate.entry
    const unknown = { operationId: id, status: "unknown" as const, message: "安装结果暂时无法确认，请检查安装结果。" }
    setOperation({ ...unknown, status: "pending" })
    const { candidateId, approvalRequired, replacementRequired, requestedPermissions } = candidate.preview
    let result: MarketplaceOperation
    try {
      result = await api.marketplaceInstall({
        cwd: scope.cwd, candidateId, operationId: id,
        approvedPermissions: approvalRequired || replacementRequired ? selectedPluginPermissions(requestedPermissions, optional) : [],
        ...(replacementRequired ? { allowSourceChange: true } : {}),
      }, { signal })
    } catch (cause) {
      result = cause instanceof VykorApiError && cause.status >= 400 && cause.status < 500
        ? { operationId: id, status: "failed", message: pluginErrorMessage(cause) }
        : await api.marketplaceOperation(id, { signal }).catch(() => unknown)
    }
    if (!signal.aborted && current === generation.current && result.operationId === id) {
      await receive(result, stillBrowsing, candidate.entry)
    }
  }
  async function checkOperation(stillBrowsing: () => boolean): Promise<void> {
    const scope = operationScope.current
    if (!api || !connection || !signal || !scope || scope.cwd !== projectPath) return
    const current = generation.current
    if (await connection.library({ signal }) !== scope.library) return
    const result = await api.marketplaceOperation(scope.id, { signal })
    if (!signal.aborted && current === generation.current && result.operationId === scope.id) await receive(result, stillBrowsing)
  }
  const entries = catalog.entries.filter((entry) =>
    [entry.plugin.displayName, entry.plugin.name, entry.plugin.description, entry.plugin.category]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase())
  )
  const sourceName = (id: string): string => catalog.sources.find((s) => s.id === id)?.name ?? id
  const ownsReceipt = Boolean(
    detail &&
    operationEntry.current?.sourceId === detail.sourceId &&
    operationEntry.current.plugin.id === detail.plugin.id
  )
  const usablePlugin = marketplaceInstallation(installed, detail?.plugin.id)
  const installedDesktop =
    detail &&
    detail.plugin.componentTypes.includes("desktop") &&
    detail.installedSourceId === detail.sourceId &&
    !detail.updateAvailable &&
    matchesInstalledDesktop(detail, installed)
  const canUseInstalled =
    !(
      detail?.plugin.componentTypes.length === 1 && detail.plugin.componentTypes[0] === "desktop"
    ) &&
    usablePlugin?.identity.id === detail?.plugin.id &&
    usablePlugin?.identity.version === detail?.plugin.version &&
    usablePlugin?.enabled &&
    usablePlugin?.installation === "installed" &&
    usablePlugin?.permissions.missing.length === 0 &&
    usablePlugin?.runtimeStatus.state !== "failed" &&
    detail?.installedSourceId === detail?.sourceId &&
    !detail?.updateAvailable
  function useInstalled(prompt = ""): void {
    if (!canUseInstalled || !usablePlugin || !onUse) return
    void run(async () => {
      await onUse(usablePlugin, prompt)
    })
  }
  function action(entry: MarketplaceEntry, inDetail = false): React.JSX.Element {
    const installed = Boolean(entry.installedVersion)
    const sameSource = entry.installedSourceId === entry.sourceId
    const sourceChange = installed && !sameSource
    const alreadyInstalled = installed && sameSource && !entry.updateAvailable
    const label = !entry.compatible
      ? "不兼容"
      : sourceChange
        ? entry.installedSourceId
          ? "更换来源"
          : "关联来源"
        : entry.updateAvailable
          ? "更新"
          : installed
            ? "已安装"
            : "安装"
    const addIcon = !inDetail && label === "安装"
    return (
      <Button
        shape={addIcon ? "circle" : "pill"}
        size={addIcon ? "icon-sm" : "sm"}
        variant={inDetail && !alreadyInstalled ? "default" : "ghost"}
        aria-label={addIcon ? `安装 ${entry.plugin.displayName ?? entry.plugin.name}` : label}
        title={entry.compatible ? label : (entry.incompatibility ?? label)}
        disabled={busy || !entry.compatible || alreadyInstalled}
        onClick={() => void preview(entry)}
      >
        {addIcon ? (
          <Plus />
        ) : (
          <>
            {alreadyInstalled ? <CircleCheck data-icon="inline-start" /> : null}
            {label}
          </>
        )}
      </Button>
    )
  }
  return (
    <div className="flex flex-col gap-5">
      {!detail ? (
        <div className="flex items-center justify-between gap-3">
          <h2 ref={heading} tabIndex={-1} className="text-[15px] font-semibold">
            全部插件
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {loading ? "" : entries.length}
            </span>
          </h2>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              shape="circle"
              aria-label="刷新市场"
              title="刷新市场"
              disabled={busy}
              onClick={() => void load(true)}
            >
              <RefreshCw />
            </Button>
            <Button variant="ghost" size="sm" shape="pill" onClick={() => setSourcesOpen(true)}>
              <Settings2 data-icon="inline-start" />
              管理插件源
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {catalog.sources
        .filter((s) => s.stale || s.error)
        .map((s) => (
          <p key={s.id} role="status" className="text-xs text-muted-foreground">
            {s.name}：{s.error ?? "当前显示离线缓存"}
            {s.updatedAt ? ` · 缓存时间 ${new Date(s.updatedAt).toLocaleString()}` : ""}
          </p>
        ))}
      {operation && operation.status !== "installed" && sameScope &&
      operationScope.current?.library === currentLibrary?.id && operationScope.current?.cwd === projectPath && (!detail || ownsReceipt) ? (
        <div role="status" className="flex items-center gap-3 text-sm">
          <span>{operation.message}</span>
          {operation.status === "unknown" || operation.status === "pending" ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run(checkOperation)}
            >
              检查安装结果
            </Button>
          ) : null}
        </div>
      ) : null}
      {detail ? (
        <MarketplaceDetail
          entry={detail}
          sourceName={sourceName(detail.sourceId)}
          installedSourceName={
            detail.installedSourceId ? sourceName(detail.installedSourceId) : undefined
          }
          onBack={() => browse(null)}
          starting={busy}
          onPrompt={canUseInstalled && onUse ? useInstalled : undefined}
          action={
            installedDesktop ? (
              <Button
                shape="pill"
                disabled={busy}
                onClick={() =>
                  void run(async (stillBrowsing) => {
                    const fresh = await load()
                    if (
                      fresh?.snapshot &&
                      stillBrowsing() &&
                      matchesInstalledDesktop(detail, fresh.snapshot)
                    ) {
                      setSelected(null)
                      onInstalledSnapshot(fresh.snapshot, detail.plugin.id)
                    }
                  })
                }
              >
                查看已安装插件
              </Button>
            ) : canUseInstalled && usablePlugin && onUse ? (
              <Button shape="pill" disabled={busy} onClick={() => useInstalled()}>
                新建对话使用
              </Button>
            ) : (
              action(detail, true)
            )
          }
          receipt={
            ownsReceipt && operation ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">安装回执 · {operation.message}</summary>
                <p className="mt-2 break-all">{operation.operationId}</p>
              </details>
            ) : undefined
          }
        />
      ) : loading ? (
        <div
          role="status"
          aria-label="正在加载市场"
          className="grid grid-cols-1 gap-x-10 md:grid-cols-2"
        >
          {[1, 2, 3, 4].map((key) => (
            <div key={key} className="flex items-center gap-3 py-3">
              <Skeleton className="size-11 rounded-xl" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-3 w-3/4" />
              </div>
            </div>
          ))}
        </div>
      ) : entries.length ? (
        <div className="grid grid-cols-1 gap-x-10 md:grid-cols-2" aria-label="市场插件">
          {entries.map((entry) => (
            <ExtensionRow
              key={`${entry.sourceId}:${entry.plugin.id}`}
              name={entry.plugin.displayName ?? entry.plugin.name}
              icon={entry.plugin.icon}
              description={entry.plugin.description}
              onClick={() => browse(entry)}
              action={action(entry)}
            />
          ))}
        </div>
      ) : (
        <p className="py-6 text-sm text-muted-foreground">没有找到匹配的市场插件。</p>
      )}
      <Dialog
        open={sameScope && Boolean(approval) && Boolean(handle.current)}
        onOpenChange={(open) => {
          if (!open && !busy) void cancel()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>安装「{approval?.identity.displayName ?? approval?.identity.name}」？</DialogTitle>
            <DialogDescription>
              {approval?.replacementRequired
                ? `将用「${approval.sourceName}」提供的版本替换现有安装，并更换其来源。`
                : `来自「${approval?.sourceName}」。请确认插件实际申请的权限。`}
            </DialogDescription>
          </DialogHeader>
          <InstallPermissionFields
            requested={approval?.requestedPermissions ?? []}
            selected={optionalPermissions}
            select={setOptionalPermissions}
          />
          {!approval?.requestedPermissions.length ? (
            <p className="text-sm text-muted-foreground">此插件未申请权限。</p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => void cancel()}>
              取消
            </Button>
            <Button
              disabled={busy}
              onClick={() => void run((stillBrowsing) => install(stillBrowsing, optionalPermissions))}
            >
              确认安装
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={sourcesOpen} onOpenChange={setSourcesOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>插件源</DialogTitle>
            <DialogDescription>
              添加 HTTPS 市场索引。移除来源会保留已安装插件及数据。
            </DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <Input
              aria-label="插件源地址"
              placeholder="https://example.com/marketplace.json"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
            <Button
              disabled={busy || !url.trim()}
              onClick={() =>
                void run(async () => {
                  if (!api) return
                  await api.marketplaceAddSource({ url: url.trim() }, { signal })
                  setUrl("")
                  await load(true)
                })
              }
            >
              添加插件源
            </Button>
          </div>
          <div className="divide-y divide-border/50">
            {catalog.sources.map((source) => (
              <div key={source.id} className="flex items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm">
                    {source.name}
                    {source.builtin ? "（内置）" : ""}
                  </p>
                  <p className="text-xs break-all text-muted-foreground">{source.url}</p>
                </div>
                <Switch
                  aria-label={`${source.enabled ? "禁用" : "启用"} ${source.name}`}
                  checked={source.enabled}
                  disabled={busy}
                  onCheckedChange={(enabled) =>
                    void run(async () => {
                      if (!api) return
                      await cancel()
                      await api.marketplaceSetSourceEnabled(source.id, { enabled }, { signal })
                      await load(true)
                    })
                  }
                />
                {!source.builtin ? (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        if (!api) return
                        await cancel()
                        await api.marketplaceRemoveSource(source.id, { signal })
                        await load(true)
                      })
                    }
                  >
                    移除 {source.name}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
