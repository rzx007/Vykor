import { useEffect, useState } from "react"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

/** 读取桌面设置里的思考过程开关；页面挂载时取一次，取回前先按关闭渲染以避免闪烁。 */
export function useShowReasoning(): boolean {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [showReasoning, setShowReasoning] = useState(false)

  useEffect(() => {
    setShowReasoning(false)
    if (!system || !signal) return
    let cancelled = false
    void system
      .preferences({ signal })
      .then((snapshot) => {
        if (!cancelled && !signal.aborted) setShowReasoning(snapshot.showReasoning)
      })
      .catch(() => {
        if (!cancelled) setShowReasoning(false)
      })
    return () => {
      cancelled = true
    }
  }, [system, signal])

  return showReasoning
}
