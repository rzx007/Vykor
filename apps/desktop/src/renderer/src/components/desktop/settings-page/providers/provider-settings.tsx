import { Plus, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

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
import { Button } from "@renderer/components/ui/button"
import { Skeleton } from "@renderer/components/ui/skeleton"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select"
import { ProviderDefaultsControl } from "./provider-defaults-control"
import type { ProviderDefaultsSnapshot } from "@shared/provider-defaults-types"
import { Tooltip, TooltipContent, TooltipTrigger } from "@renderer/components/ui/tooltip"
import { toast } from "@renderer/lib/toast"
import { cn } from "@renderer/lib/utils"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type {
  DesktopCustomProviderInput,
  DesktopProviderInfo,
  DesktopProviderSnapshot,
} from "@shared/provider-types"
import {
  ProviderConnectionDialog,
  type ProviderConnectionSubmitValue,
} from "./provider-connection-dialog"
import { CustomProviderDialog } from "./custom-provider-dialog"
import { DesktopProviderService } from "./provider-settings-service"
import { readProviderDefaults } from "./provider-defaults-service"
import {
  MoreProvidersDialog,
  ProviderList,
  providerDisplayName,
} from "./provider-settings-list"

const popularProviderNames = [
  "openai",
  "anthropic",
  "deepseek",
  "openrouter",
  "gemini",
  "dashscope",
  "zhipu",
  "zhipuai-coding-plan",
  "moonshot",
  "minimax",
  "xiaomi",
]

export function ProviderSettings(): React.JSX.Element {
  const connection = useSidebarConnection()
  const platform = connection?.platform
  const signal = connection?.signal
  const service = useMemo(() => platform && signal ? new DesktopProviderService(platform, { signal }) : null, [platform, signal])
  const [snapshot, setSnapshot] = useState<DesktopProviderSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyProvider, setBusyProvider] = useState<string | null>(null)
  const [connectTarget, setConnectTarget] = useState<DesktopProviderInfo | null>(null)
  const [disconnectTarget, setDisconnectTarget] = useState<DesktopProviderInfo | null>(null)
  const [moreProvidersOpen, setMoreProvidersOpen] = useState(false)
  const [providerQuery, setProviderQuery] = useState("")
  const [customDialogOpen, setCustomDialogOpen] = useState(false)
  const [customEditTarget, setCustomEditTarget] = useState<DesktopProviderInfo | null>(null)
  const [customRemoveTarget, setCustomRemoveTarget] = useState<DesktopProviderInfo | null>(null)
  const mutationInFlight = useRef(false)
  const [defaults, setDefaults] = useState<ProviderDefaultsSnapshot | null>(null)
  const [replacementKey, setReplacementKey] = useState("")
  const [removalRevision, setRemovalRevision] = useState<string | null>(null)
  const [testTarget, setTestTarget] = useState<DesktopProviderInfo | null>(null)
  const [testModel, setTestModel] = useState("")

  const refreshDefaults = useCallback(async () => {
    if (!platform || !signal || signal.aborted) return
    const [defaults] = await Promise.all([
      readProviderDefaults(platform.providers, { signal }),
      useDesktopSessionStore.getState().refreshModelCatalog(),
    ])
    if (!signal.aborted) setDefaults(defaults)
  }, [platform, signal])

  const load = useCallback(async (): Promise<void> => {
    if (!service || !platform || !signal || signal.aborted) return
    setLoading(true)
    try {
      setSnapshot(await service.snapshot({ refresh: true }))
      await refreshDefaults()
    } catch (loadError) {
      if (!signal.aborted) toast.error(errorMessage(loadError))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [service, platform, signal, refreshDefaults])

  useEffect(() => {
    setSnapshot(null)
    setDefaults(null)
    setConnectTarget(null)
    setDisconnectTarget(null)
    setCustomDialogOpen(false)
    setCustomEditTarget(null)
    setCustomRemoveTarget(null)
    setTestTarget(null)
    setBusyProvider(null)
    if (!service || !platform || !signal) {
      setLoading(false)
      return
    }
    setLoading(true)
    let cancelled = false
    void service
      .snapshot()
      .then((nextSnapshot) => {
        if (!cancelled && !signal.aborted) setSnapshot(nextSnapshot)
      })
      .catch((loadError: unknown) => {
        if (!cancelled && !signal.aborted) toast.error(errorMessage(loadError))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void readProviderDefaults(platform.providers, { signal })
      .then((value) => {
        if (!cancelled && !signal.aborted) setDefaults(value)
      })
      .catch((failure) => {
        if (!cancelled && !signal.aborted) toast.error(`默认模型状态读取失败：${errorMessage(failure)}`)
      })
    return () => {
      cancelled = true
    }
  }, [service, platform, signal])

  const connectedProviders = useMemo(
    () => snapshot?.providers.filter((provider) => provider.connected) ?? [],
    [snapshot]
  )
  const availableProviders = useMemo(() => {
    const providers =
      snapshot?.providers.filter((provider) => !provider.connected && provider.name !== "codex") ??
      []
    return [...providers].sort((left, right) => {
      const leftIndex = popularProviderNames.indexOf(left.name)
      const rightIndex = popularProviderNames.indexOf(right.name)
      if (leftIndex === -1 && rightIndex === -1) {
        return left.displayName.localeCompare(right.displayName)
      }
      if (leftIndex === -1) return 1
      if (rightIndex === -1) return -1
      return leftIndex - rightIndex
    })
  }, [snapshot])
  const visibleAvailableProviders = useMemo(
    () =>
      popularProviderNames.flatMap((name) => {
        const provider = availableProviders.find((item) => item.name === name)
        return provider ? [provider] : []
      }),
    [availableProviders]
  )
  const additionalAvailableProviders = useMemo(
    () => availableProviders.filter((provider) => !popularProviderNames.includes(provider.name)),
    [availableProviders]
  )
  const filteredAdditionalProviders = useMemo(() => {
    const query = providerQuery.trim().toLocaleLowerCase()
    if (!query) return additionalAvailableProviders
    return additionalAvailableProviders.filter((provider) =>
      `${providerDisplayName(provider)} ${provider.displayName} ${provider.name}`
        .toLocaleLowerCase()
        .includes(query)
    )
  }, [additionalAvailableProviders, providerQuery])

  const runMutation = async (
    providerName: string,
    operation: () => Promise<DesktopProviderSnapshot>,
    successMessage: string
  ): Promise<boolean> => {
    if (mutationInFlight.current || !signal || signal.aborted) return false
    mutationInFlight.current = true
    setBusyProvider(providerName)
    try {
      const nextSnapshot = await operation()
      signal.throwIfAborted()
      setSnapshot(nextSnapshot)
      if (nextSnapshot.mutationNotice) {
        setDefaults(null)
        toast.error(nextSnapshot.mutationNotice)
        return false
      }
      try {
        await refreshDefaults()
      } catch (refreshError) {
        toast.error(`供应商设置已生效，但对话模型刷新失败：${errorMessage(refreshError)}`)
        return true
      }
      toast.success(successMessage)
      return true
    } catch (mutationError) {
      if (signal.aborted) return false
      console.error("供应商设置失败", mutationError)
      setDefaults(null)
      toast.error(errorMessage(mutationError))
      return false
    } finally {
      mutationInFlight.current = false
      if (!signal.aborted) setBusyProvider(null)
    }
  }

  const connect = (value: ProviderConnectionSubmitValue): void => {
    if (
      !service || !connectTarget ||
      (!value.apiKey.trim() &&
        !(connectTarget.source === "catalog" && value.headers !== undefined)) ||
      busyProvider
    )
      return
    const target = connectTarget
    void runMutation(
      target.name,
      () =>
        value.apiKey.trim()
          ? service.connect({
              provider: target.name,
              apiKey: value.apiKey,
              ...(value.headers !== undefined ? { headers: value.headers } : {}),
              ...(value.secretHeaders !== undefined ? { secretHeaders: value.secretHeaders } : {}),
            })
          : service.updateCatalogHeaders({
              provider: target.name,
              headers: value.headers ?? {},
              ...(value.secretHeaders !== undefined ? { secretHeaders: value.secretHeaders } : {}),
            }),
      `已配置 ${providerDisplayName(target)}。`
    ).then((succeeded) => {
      if (!succeeded) return
      setConnectTarget(null)
    })
  }

  const openConnectDialog = (provider: DesktopProviderInfo): void => {
    setMoreProvidersOpen(false)
    setProviderQuery("")
    setConnectTarget(provider)
  }

  const disconnect = (): void => {
    const choice = removalChoice()
    if (!service || !disconnectTarget || !choice || busyProvider) return
    const target = disconnectTarget
    void runMutation(
      target.name,
      () => service.disconnect({ provider: target.name, ...choice }),
      `已断开 ${providerDisplayName(target)}。`
    ).then(() => setDisconnectTarget(null))
  }

  const saveCustomProvider = (value: DesktopCustomProviderInput): void => {
    if (!service) return
    const target = customEditTarget
    void runMutation(
      target?.name ?? value.id,
      () =>
        target
          ? service.updateCustom({ provider: target.name, value })
          : service.createCustom(value),
      target ? `已更新 ${value.displayName}。` : `已添加 ${value.displayName}。`
    ).then((succeeded) => {
      if (!succeeded) return
      setCustomDialogOpen(false)
      setCustomEditTarget(null)
    })
  }

  const removeCustomProvider = (): void => {
    const choice = removalChoice()
    if (!service || !customRemoveTarget || !choice || busyProvider) return
    const target = customRemoveTarget
    void runMutation(
      target.name,
      () => service.removeCustom({ provider: target.name, ...choice }),
      `已删除 ${target.displayName}。`
    ).then(() => setCustomRemoveTarget(null))
  }

  function removalChoice() {
    if (!removalRevision || defaults?.revision !== removalRevision) return null
    const expectedRevision = removalRevision
    if (replacementKey === "__disabled") return { expectedRevision, disableDefault: true }
    const model = defaults.models.find(
      (item) => `${item.providerName}:${item.id}` === replacementKey
    )
    return model
      ? { expectedRevision, replacement: { provider: model.providerName, model: model.id } }
      : { expectedRevision }
  }

  function removalDisabled(target: DesktopProviderInfo | null) {
    const choice = removalChoice()
    return (
      !target ||
      busyProvider !== null ||
      !choice ||
      (removalNeedsReplacement(target) && !choice.replacement && !choice.disableDefault)
    )
  }

  function removalNeedsReplacement(target: DesktopProviderInfo) {
    return (
      defaults !== null &&
      !defaults.disabled &&
      (defaults.provider === target.name || defaults.configuredProvider === target.name)
    )
  }

  async function testConnection() {
    if (!platform || !signal || signal.aborted || !testTarget || !testModel || busyProvider) return
    setBusyProvider(testTarget.name)
    try {
      const result = await platform.providers.testConnection({
        provider: testTarget.name,
        model: testModel,
      }, { signal })
      signal.throwIfAborted()
      if (result.status === "verified") toast.success(result.detail)
      else
        toast.error(
          `${{ authentication: "认证", address: "服务地址", network: "网络", model: "模型", unsupported: "不支持", service: "服务异常" }[result.category ?? "service"]}：${result.detail}`
        )
      setDefaults(await readProviderDefaults(platform.providers, { signal }))
    } catch (failure) {
      if (!signal.aborted) toast.error(errorMessage(failure))
    } finally {
      if (!signal.aborted) {
        setBusyProvider(null)
        setTestTarget(null)
      }
    }
  }

  function replacementControl(target: DesktopProviderInfo | null) {
    if (!target) return null
    if (!defaults)
      return (
        <p role="alert" className="text-sm text-destructive">
          默认模型状态尚未读取，请先重新检测供应商后选择替代结果。
        </p>
      )
    if (defaults.revision !== removalRevision)
      return <p role="alert">默认模型状态已变化，请关闭并重新打开此窗口。</p>
    if (!removalNeedsReplacement(target)) return null
    const models = defaults.models.filter((model) => model.providerName !== target.name)
    return (
      <div className="space-y-2 text-sm">
        <p>
          这是当前默认连接。请选择替代默认模型；删除后已有会话保留自己的模型，后续请求可能因连接移除失败。
        </p>
        <Select
          value={replacementKey}
          onValueChange={(key) => {
            if (typeof key === "string") setReplacementKey(key)
          }}
        >
          <SelectTrigger aria-label="移除连接后的默认模型" disabled={busyProvider !== null}>
            <SelectValue placeholder="明确选择替代结果" />
          </SelectTrigger>
          <SelectContent>
            {models.map((model) => (
              <SelectItem
                key={`${model.providerName}:${model.id}`}
                value={`${model.providerName}:${model.id}`}
              >
                {model.provider} / {model.label}
              </SelectItem>
            ))}
            {!models.length && <SelectItem value="__disabled">关闭新任务默认模型</SelectItem>}
          </SelectContent>
        </Select>
        {!models.length && (
          <p className="text-xs text-destructive">
            没有可替代连接。确认关闭后，新模型任务无法启动，直到重新选择可用默认模型；不会自动发送到其他供应商。
          </p>
        )}
      </div>
    )
  }

  if (loading && !snapshot) return <ProviderSettingsSkeleton />

  return (
    <div className="flex flex-col gap-8">
      <ProviderDefaultsControl
        key={JSON.stringify([
          snapshot?.activeProvider,
          snapshot?.activeModel,
          snapshot?.providers.map((provider) => [
            provider.name,
            provider.models.map((model) => model.id),
          ]),
        ])}
        onChanged={load}
      />
      <section className="flex flex-col gap-4" aria-labelledby="provider-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h2 id="provider-heading" className="font-heading text-[0.9375rem] font-semibold">
              模型连接
            </h2>
            <Button
              type="button"
              variant="outline"
              shape="pill"
              disabled={busyProvider !== null}
              onClick={() => {
                setCustomEditTarget(null)
                setCustomDialogOpen(true)
              }}
            >
              <Plus data-icon="inline-start" />
              添加自定义供应商
            </Button>
          </div>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  shape="circle"
                  aria-label="重新检测供应商"
                  disabled={loading}
                  onClick={() => void load()}
                />
              }
            >
              <RefreshCw data-icon="inline-start" className={cn(loading && "animate-spin")} />
            </TooltipTrigger>
            <TooltipContent>重新检测供应商</TooltipContent>
          </Tooltip>
        </div>
        <ProviderList
          connectedProviders={connectedProviders}
          availableProviders={visibleAvailableProviders}
          additionalProviderCount={additionalAvailableProviders.length}
          busyProvider={busyProvider}
          onShowMore={() => setMoreProvidersOpen(true)}
          onConnect={openConnectDialog}
          onDisconnect={(provider) => {
            setDisconnectTarget(provider)
            setReplacementKey("")
            setRemovalRevision(defaults?.revision ?? null)
          }}
          verified={defaults?.verified ?? {}}
          onTest={(provider) => {
            setTestTarget(provider)
            setTestModel(provider.models[0]?.id ?? "")
          }}
          onEditCustom={(provider) => {
            setCustomEditTarget(provider)
            setCustomDialogOpen(true)
          }}
          onRemoveCustom={(provider) => {
            setCustomRemoveTarget(provider)
            setReplacementKey("")
            setRemovalRevision(defaults?.revision ?? null)
          }}
        />
      </section>

      <MoreProvidersDialog
        open={moreProvidersOpen}
        query={providerQuery}
        providers={filteredAdditionalProviders}
        totalCount={additionalAvailableProviders.length}
        busyProvider={busyProvider}
        onOpenChange={(open) => {
          setMoreProvidersOpen(open)
          if (!open) setProviderQuery("")
        }}
        onQueryChange={setProviderQuery}
        onConnect={openConnectDialog}
      />

      <CustomProviderDialog
        open={customDialogOpen}
        provider={customEditTarget ?? undefined}
        busy={busyProvider !== null}
        onOpenChange={(open) => {
          setCustomDialogOpen(open)
          if (!open) setCustomEditTarget(null)
        }}
        onSubmit={saveCustomProvider}
      />

      <ProviderConnectionDialog
        open={connectTarget !== null}
        provider={connectTarget}
        busy={busyProvider !== null}
        onOpenChange={(open) => {
          if (open || busyProvider) return
          setConnectTarget(null)
        }}
        onSubmit={connect}
      />

      <AlertDialog
        open={disconnectTarget !== null}
        onOpenChange={(open) => !open && !busyProvider && setDisconnectTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>断开 {disconnectTarget?.displayName}？</AlertDialogTitle>
            <AlertDialogDescription>
              这会删除 Vykor 保存的该供应商凭证，不会影响供应商网站上的账户或订阅。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {replacementControl(disconnectTarget)}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyProvider !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removalDisabled(disconnectTarget)}
              onClick={disconnect}
            >
              {busyProvider ? "断开中..." : "断开连接"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={customRemoveTarget !== null}
        onOpenChange={(open) => !open && !busyProvider && setCustomRemoveTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除 {customRemoveTarget?.displayName}？</AlertDialogTitle>
            <AlertDialogDescription>
              这会移除自定义连接、模型和 Vykor 保存的对应凭证。该操作不会影响远端服务。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {replacementControl(customRemoveTarget)}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyProvider !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removalDisabled(customRemoveTarget)}
              onClick={removeCustomProvider}
            >
              {busyProvider ? "删除中..." : "删除供应商"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={testTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busyProvider) setTestTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>测试 {testTarget?.displayName} 连接</AlertDialogTitle>
            <AlertDialogDescription>
              将使用已保存的认证向服务请求模型列表并检查所选模型，不发送任务正文或模型生成请求。上游可能按自己的规则收取费用。验证不保证未来生成请求成功，结果仅在本次启动内保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Select
            value={testModel}
            onValueChange={(model) => {
              if (typeof model === "string") setTestModel(model)
            }}
          >
            <SelectTrigger aria-label="连接测试模型">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {testTarget?.models.map((model) => (
                <SelectItem key={model.id} value={model.id}>
                  {model.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyProvider !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busyProvider !== null || !testModel}
              onClick={() => void testConnection()}
            >
              发送测试请求
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function ProviderSettingsSkeleton(): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4" aria-label="正在加载供应商">
      <div className="flex items-center gap-3">
        <Skeleton className="h-5 w-20" />
        <Skeleton className="h-8 w-36 rounded-full" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center gap-3 border-t border-border/70 py-3">
          <Skeleton className="size-8 rounded-lg" />
          <Skeleton className="h-4 w-32" />
        </div>
      ))}
    </div>
  )
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (
    raw.includes("Cannot update authentication while session runs are active") ||
    raw.includes("Cannot update providers while session runs are active")
  ) {
    return "当前有任务正在运行。请等待任务结束或停止任务后，再修改供应商认证。"
  }
  return raw.replace(/^Error invoking remote method '[^']+': Error: /, "")
}
