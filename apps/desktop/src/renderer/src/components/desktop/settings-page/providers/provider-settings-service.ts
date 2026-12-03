import {
  IncompatibleProtocolError,
  VykorApiError,
  type ModelProviderInfo,
  type ProviderAuthConnectionStatus,
  type ProviderInfo,
  type RemoveProviderConnectionInput,
  type VykorClient,
} from "@rzx/client"

import type {
  ConnectDesktopProviderInput,
  DesktopProviderCredentialSource,
  DesktopProviderInfo,
  DesktopProviderSnapshot,
  DisconnectDesktopProviderInput,
  DesktopCustomProviderInput,
  UpdateDesktopCatalogProviderHeadersInput,
  UpdateDesktopCustomProviderInput,
  RemoveDesktopCustomProviderInput,
} from "@shared/provider-types"
import { resolveDesktopRuntimeSnapshot } from "@shared/runtime-selection"

type ProviderClient = Pick<VykorClient, "auth" | "providers" | "runtime">
type RequestOptions = { signal: AbortSignal }

export class DesktopProviderService {
  constructor(
    private readonly client: ProviderClient,
    private readonly options: RequestOptions
  ) {}

  snapshot(options: { refresh?: boolean } = {}): Promise<DesktopProviderSnapshot> {
    return readProviderSnapshot(this.client, this.options, options.refresh === true)
  }

  async connect(input: ConnectDesktopProviderInput): Promise<DesktopProviderSnapshot> {
    const provider = normalizeProviderName(input.provider)
    const apiKey = input.apiKey.trim()
    if (!provider) throw new Error("请选择要连接的供应商。")
    if (!apiKey) throw new Error("请输入 API 密钥。")

    const { client, options } = this
    const catalog = (await client.providers.listProviders(options)).some(
      (item) => item.name === provider && item.source === "catalog"
    )
    return writeProviderOnce(this, options.signal, () => catalog
      ? client.providers.connectCatalogProvider({
          provider, apiKey, headers: input.headers, secretHeaders: input.secretHeaders,
        }, options)
      : client.auth.login({ provider, apiKey }, options)
    )
  }

  async disconnect(input: DisconnectDesktopProviderInput): Promise<DesktopProviderSnapshot> {
    return await this.removeConnection(input, "disconnect")
  }

  async updateCatalogHeaders(
    input: UpdateDesktopCatalogProviderHeadersInput
  ): Promise<DesktopProviderSnapshot> {
    const provider = normalizeProviderName(input.provider)
    if (!provider) throw new Error("请选择要更新的目录供应商。")

    const { client, options } = this
    return writeProviderOnce(this, options.signal, () =>
      client.providers.updateCatalogProviderHeaders({ ...input, provider }, options)
    )
  }

  async createCustom(input: DesktopCustomProviderInput): Promise<DesktopProviderSnapshot> {
    const { client, options } = this
    return writeProviderOnce(this, options.signal, () => client.providers.createCustomProvider(input, options))
  }

  async updateCustom(input: UpdateDesktopCustomProviderInput): Promise<DesktopProviderSnapshot> {
    const { client, options } = this
    return writeProviderOnce(this, options.signal, () => client.providers.updateCustomProvider(input, options))
  }

  async removeCustom(input: RemoveDesktopCustomProviderInput): Promise<DesktopProviderSnapshot> {
    return await this.removeConnection(input, "remove")
  }

  private async removeConnection(
    input: DisconnectDesktopProviderInput,
    kind: RemoveProviderConnectionInput["kind"]
  ): Promise<DesktopProviderSnapshot> {
    const provider = normalizeProviderName(input.provider)
    if (!provider) throw new Error("请选择要移除连接的供应商。")
    const { expectedRevision, replacement, disableDefault } = input
    const { client, options } = this
    return writeProviderOnce(this, options.signal, () => client.providers.removeConnection({
      provider, kind, expectedRevision, replacement, disableDefault,
    }, options), "供应商连接已移除，但读取最新状态失败。")
  }
}

async function writeProviderOnce(
  service: DesktopProviderService,
  signal: AbortSignal,
  write: () => Promise<unknown>,
  readFailure = "供应商设置已保存，但读取最新状态失败。"
): Promise<DesktopProviderSnapshot> {
  let mutationNotice: string | undefined
  signal.throwIfAborted()
  try {
    await write()
  } catch (error) {
    if (error instanceof IncompatibleProtocolError ||
      error instanceof VykorApiError && (error.status < 500 || error.status === 501)) throw error
    mutationNotice = "供应商操作结果待核对。请查看最新状态后再操作。"
  }
  try {
    const snapshot = await service.snapshot()
    return mutationNotice ? { ...snapshot, mutationNotice } : snapshot
  } catch (error) {
    throw new Error(mutationNotice ?? readFailure, { cause: error })
  }
}

async function readProviderSnapshot(
  client: ProviderClient,
  options: RequestOptions,
  refresh: boolean
): Promise<DesktopProviderSnapshot> {
  options.signal.throwIfAborted()
  const [providers, auth, settings, models] = await Promise.all([
    client.providers.listProviders(options),
    client.auth.providerConnections(options),
    client.providers.configuration(options),
    refresh ? client.providers.refreshModels(options) : client.runtime.listModels(options),
  ])
  options.signal.throwIfAborted()
  return buildDesktopProviderSnapshot({ providers, auth, settings: { ...settings }, models })
}

export function buildDesktopProviderSnapshot(input: {
  providers: ProviderInfo[]
  auth: ProviderAuthConnectionStatus
  settings: Record<string, unknown>
  models: ModelProviderInfo[]
}): DesktopProviderSnapshot {
  const flattenedModels = input.models.flatMap((provider) => provider.models)
  const runtimeSnapshot = resolveDesktopRuntimeSnapshot(flattenedModels, {
    model: input.settings.model,
    provider: input.settings.provider,
  })
  const activeProvider =
    input.settings.modelDisabled === true ? undefined : runtimeSnapshot.defaultProvider
  const activeModel =
    input.settings.modelDisabled === true ? undefined : runtimeSnapshot.defaultModel
  const stored = new Set(input.auth.storedProviders)
  const envByProvider = new Map(input.auth.envProviders.map((item) => [item.name, item.envKey]))
  const modelsByProvider = new Map(input.models.map((item) => [item.name, item.models]))
  const customByProvider = customProviderSettings(input.settings)

  const providers = input.providers.map((provider): DesktopProviderInfo => {
    const source = resolveCredentialSource(
      provider,
      input.auth,
      stored,
      envByProvider,
      customByProvider
    )
    const custom = customByProvider.get(provider.name)
    const models = (modelsByProvider.get(provider.name) ?? []).map((model) => {
      const declaredLimits = customByProvider
        .get(provider.name)
        ?.declaredLimitsByModel?.get(model.id)
      return {
        id: model.id,
        label: model.label,
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.outputLimit ? { maxOutputTokens: model.outputLimit } : {}),
        ...(declaredLimits ? { declaredLimits } : {}),
        ...(model.reasoningEfforts ? { reasoningEfforts: model.reasoningEfforts } : {}),
        ...(model.inputCapabilities ? { imageInputSupport: model.inputCapabilities.image } : {}),
      }
    })
    return {
      name: provider.name,
      displayName: provider.displayName,
      connected: source !== "none",
      active: provider.name === activeProvider,
      local: provider.local === true,
      credentialSource: source,
      ...(credentialLabel(source, provider.name, input.auth, envByProvider)
        ? { credentialLabel: credentialLabel(source, provider.name, input.auth, envByProvider) }
        : {}),
      ...(provider.name === activeProvider && activeModel ? { currentModel: activeModel } : {}),
      models,
      ...(provider.custom ? { custom: true } : {}),
      ...(provider.source ? { source: provider.source } : {}),
      ...(custom?.baseUrl ? { baseUrl: custom.baseUrl } : {}),
      ...(custom?.apiFormat === "openai" ? { apiFormat: "openai" as const } : {}),
      ...(custom?.headers ? { headers: custom.headers } : {}),
      ...(custom?.secretHeaderNames ? { secretHeaderNames: custom.secretHeaderNames } : {}),
    }
  })

  return {
    providers,
    ...(activeProvider ? { activeProvider } : {}),
    ...(activeModel ? { activeModel } : {}),
  }
}

function resolveCredentialSource(
  provider: ProviderInfo,
  auth: ProviderAuthConnectionStatus,
  stored: Set<string>,
  envByProvider: Map<string, string>,
  customByProvider: Map<string, CustomProviderSettingView>
): DesktopProviderCredentialSource {
  if (provider.name === "codex") return auth.codex.configured ? "subscription" : "none"
  if (provider.source === "catalog") {
    return stored.has(provider.name) && customByProvider.get(provider.name)?.source === "models.dev"
      ? "credentials"
      : "none"
  }
  if (provider.custom) return stored.has(provider.name) ? "credentials" : "configured"
  if (provider.local) return "local"
  if (stored.has(provider.name)) return "credentials"
  if (envByProvider.has(provider.name)) return "environment"
  return "none"
}

interface CustomProviderSettingView {
  id: string
  baseUrl: string
  apiFormat: "openai"
  source?: string
  headers?: Record<string, string>
  secretHeaderNames?: string[]
  /** 用户在模型里自己填的上下文窗口/最大输出，按模型 id 索引。 */
  declaredLimitsByModel?: Map<string, { contextWindow?: number; maxOutputTokens?: number }>
}

function declaredLimitsByModel(
  value: unknown
): Map<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined {
  if (!Array.isArray(value)) return undefined
  const entries = value.flatMap(
    (item): Array<[string, { contextWindow?: number; maxOutputTokens?: number }]> => {
      if (!item || typeof item !== "object") return []
      const record = item as Record<string, unknown>
      if (typeof record.id !== "string" || !record.id) return []
      const contextWindow = positiveInteger(record.contextWindow)
      const maxOutputTokens = positiveInteger(record.maxOutputTokens)
      if (contextWindow === undefined && maxOutputTokens === undefined) return []
      return [
        [
          record.id,
          {
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          },
        ],
      ]
    }
  )
  return entries.length ? new Map(entries) : undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function customProviderSettings(
  settings: Record<string, unknown>
): Map<string, CustomProviderSettingView> {
  const value = settings.customProviders
  if (!Array.isArray(value)) return new Map()
  const entries = value.flatMap((item): Array<[string, CustomProviderSettingView]> => {
    if (!item || typeof item !== "object") return []
    const record = item as Record<string, unknown>
    if (typeof record.id !== "string" || typeof record.baseUrl !== "string") return []
    const headers =
      record.headers && typeof record.headers === "object"
        ? Object.fromEntries(
            Object.entries(record.headers).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string"
            )
          )
        : undefined
    return [
      [
        record.id,
        {
          id: record.id,
          baseUrl: record.baseUrl,
          apiFormat: "openai",
          ...(typeof record.source === "string" ? { source: record.source } : {}),
          ...(headers ? { headers } : {}),
          ...(Array.isArray(record.secretHeaderNames)
            ? {
                secretHeaderNames: record.secretHeaderNames.filter(
                  (value): value is string => typeof value === "string"
                ),
              }
            : {}),
          ...(declaredLimitsByModel(record.models)
            ? { declaredLimitsByModel: declaredLimitsByModel(record.models) }
            : {}),
        },
      ],
    ]
  })
  return new Map(entries)
}

function credentialLabel(
  source: DesktopProviderCredentialSource,
  providerName: string,
  auth: ProviderAuthConnectionStatus,
  envByProvider: Map<string, string>
): string | undefined {
  if (source === "credentials") return "Vykor 密钥"
  if (source === "environment") return envByProvider.get(providerName)
  if (source === "subscription") return auth.codex.profileLabel ?? "Codex CLI"
  if (source === "local") return "本地服务"
  if (source === "configured") return "已配置"
  return undefined
}

function normalizeProviderName(value: string): string {
  return value.trim().toLowerCase()
}
