import {
  IncompatibleProtocolError, VykorApiError,
  type ProviderDefaultModelSnapshot, type ProviderResource, type UpdateProviderDefaultModelInput,
} from "@rzx/client"
import type { ProviderDefaultsSnapshot } from "@shared/provider-defaults-types"

export async function readProviderDefaults(
  providers: ProviderResource,
  options: { signal: AbortSignal }
): Promise<ProviderDefaultsSnapshot> {
  options.signal.throwIfAborted()
  const [defaults, verified] = await Promise.all([
    providers.getDefaultModel(options),
    providers.listVerifiedConnections(options),
  ])
  options.signal.throwIfAborted()
  return desktopDefaultsSnapshot(defaults, verified)
}

export async function saveDefaultModelOnce(
  providers: ProviderResource,
  input: UpdateProviderDefaultModelInput,
  options: { signal: AbortSignal }
): Promise<ProviderDefaultModelSnapshot> {
  options.signal.throwIfAborted()
  try {
    return await providers.updateDefaultModel(input, options)
  } catch (error) {
    if (error instanceof IncompatibleProtocolError ||
        error instanceof VykorApiError && (error.status < 500 || error.status === 501)) throw error
    const current = await providers.getDefaultModel(options).catch(() => undefined)
    if (current && current.revision !== input.expectedRevision && current.effort === (input.effort?.trim() || null) &&
        (input.provider === undefined || !current.disabled && current.provider === input.provider && current.model === input.model))
      return current
    throw new Error("默认模型变更结果待核对。请重新读取后再操作。", { cause: error })
  }
}

export function desktopDefaultsSnapshot(
  defaults: ProviderDefaultModelSnapshot,
  verified: ProviderDefaultsSnapshot["verified"]
): ProviderDefaultsSnapshot {
  return {
    ...defaults,
    verified,
    fastModeAvailable: false,
    fastModeReason: "当前连接没有提供模型服务加速；快速回答偏好只调整回答方式，不代表请求加速。",
  }
}
