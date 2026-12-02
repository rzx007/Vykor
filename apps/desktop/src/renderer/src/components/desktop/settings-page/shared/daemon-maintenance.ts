import type { VykorClient } from "@rzx/client"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

export async function withDaemonMaintenance<T>(
  connection: SidebarConnection | undefined,
  operation: (maintenance: VykorClient["maintenance"], options: { signal: AbortSignal }) => Promise<T>
): Promise<T> {
  if (!connection?.platform) throw new Error("后台服务未连接。")
  const { signal, platform } = connection
  signal.throwIfAborted()
  const result = await operation(platform.maintenance, { signal })
  signal.throwIfAborted()
  return result
}
