import type { DesktopSessionRecord } from "@shared/session-types"
import type { TemporarySessionRequest } from "@renderer/stores/desktop-session/ordinary-temporary"

// 面板热更新时沿用同一个临时会话及创建凭据，防止重复创建或无法关闭。
function createSideChatState() {
  return {
    sideChatTargets: new Map<string, string>(),
    pendingForks: new Map<string, Promise<DesktopSessionRecord>>(),
    forkRequests: new Map<string, TemporarySessionRequest>(),
    closingSources: new Set<string>(),
    boundTargets: new Map<string, string | null>(),
  }
}

const state: ReturnType<typeof createSideChatState> = import.meta.hot?.data?.state ?? createSideChatState()
export const { sideChatTargets, pendingForks, forkRequests, closingSources, boundTargets } = state
import.meta.hot?.dispose((data) => {
  data.state = state
})
