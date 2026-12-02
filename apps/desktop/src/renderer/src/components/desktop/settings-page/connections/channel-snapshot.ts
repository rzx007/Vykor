import type { ChannelResource } from "@rzx/client"
import type { ChannelDenialNotice, ChannelRuntimeStatus } from "@vykor/protocol"
import type { DesktopConnectionsSnapshot } from "@shared/channel-types"

let bootId: string | undefined
let highWater = -1

function baseline(runtime: ChannelRuntimeStatus): void {
  if (runtime.bootId === bootId) return
  bootId = runtime.bootId
  highWater = runtime.recentDenials.reduce((max, denial) => Math.max(max, denial.seq), -1)
}

export async function readChannelSnapshot(channels: ChannelResource, signal: AbortSignal): Promise<DesktopConnectionsSnapshot> {
  const [feishu, runtime] = await Promise.all([channels.getFeishu({ signal }), channels.runtimeStatus({ signal })])
  signal.throwIfAborted()
  baseline(runtime)
  return { feishu, runtime }
}

export function readNewDenials(runtime: ChannelRuntimeStatus): ChannelDenialNotice[] {
  baseline(runtime)
  const fresh = runtime.recentDenials.filter((denial) => denial.seq > highWater)
  for (const { seq } of fresh) highWater = Math.max(highWater, seq)
  return fresh
}
