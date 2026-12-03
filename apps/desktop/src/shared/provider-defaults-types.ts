import type { ProviderDefaultModelSnapshot } from "@rzx/client"

export interface ProviderDefaultsSnapshot extends ProviderDefaultModelSnapshot {
  verified: Record<string, { model: string; checkedAt: number }>
  fastModeAvailable: false
  fastModeReason: string
}
