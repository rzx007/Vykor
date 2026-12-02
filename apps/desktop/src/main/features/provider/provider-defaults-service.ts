import {
  IncompatibleProtocolError, VykorApiError,
  type ProviderDefaultModelSnapshot, type ProviderResource, type UpdateProviderDefaultModelInput,
} from "@rzx/client"
import type {
  ProviderDefaultsSnapshot,
  UpdateProviderDefaultEffortInput,
  ProviderConnectionTestResult,
} from "../../../shared/provider-defaults-types"
import { desktopSessionService } from "../session/session-service"

export class DesktopProviderDefaultsService {
  async snapshot(): Promise<ProviderDefaultsSnapshot> {
    const { providers } = await desktopSessionService.agentClient()
    const [defaults, verified] = await Promise.all([
      providers.getDefaultModel(), providers.listVerifiedConnections(),
    ])
    return desktopDefaultsSnapshot(defaults, verified)
  }

  async updateEffort(input: UpdateProviderDefaultEffortInput): Promise<ProviderDefaultsSnapshot> {
    if (!input) throw new Error("请选择要保存的推理强度。")
    const { providers } = await desktopSessionService.agentClient()
    const defaults = await saveDefaultModelOnce(providers, {
      effort: input.effort,
      expectedRevision: input.expectedRevision,
    })
    try {
      return desktopDefaultsSnapshot(defaults, await providers.listVerifiedConnections())
    } catch (error) {
      throw new Error("默认模型已保存，但读取验证状态失败。", { cause: error })
    }
  }

  async test(input: { provider: string; model: string }): Promise<ProviderConnectionTestResult> {
    if (!input) throw new Error("请先选择供应商实际列出的模型。")
    const { providers } = await desktopSessionService.agentClient()
    return providers.testConnection(input)
  }
}

export async function saveDefaultModelOnce(
  providers: ProviderResource,
  input: UpdateProviderDefaultModelInput
): Promise<ProviderDefaultModelSnapshot> {
  try {
    return await providers.updateDefaultModel(input)
  } catch (error) {
    if (error instanceof IncompatibleProtocolError ||
        error instanceof VykorApiError && (error.status < 500 || error.status === 501)) throw error
    const current = await providers.getDefaultModel().catch(() => undefined)
    if (current && current.revision !== input.expectedRevision && current.effort === (input.effort?.trim() || null) &&
        (input.provider === undefined || !current.disabled && current.provider === input.provider && current.model === input.model))
      return current
    throw new Error("默认模型变更结果待核对。请重新读取后再操作。", { cause: error })
  }
}

function desktopDefaultsSnapshot(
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

export const desktopProviderDefaultsService = new DesktopProviderDefaultsService()
