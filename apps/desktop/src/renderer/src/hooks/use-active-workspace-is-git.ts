import { useEffect, useState } from "react"

import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { probeWorkspaceGit } from "@renderer/lib/workspace-git-probe"
import {
  selectActiveWorkspaceProject,
  selectActiveSessionRecord,
  useDesktopSessionStore,
} from "@renderer/stores/desktop-session"

/**
 * 当前右侧面板/对话使用的目录是不是 git 仓库。
 *
 * 会话用 daemon 记录的工作目录进行只读探测。选中的项目草稿使用分支选择器已有的判断。
 *
 * 返回 null 表示尚未判定，调用方应只在 === true 时启用审阅。
 *
 * 探测结果连同它对应的路径一起存储，返回时只有路径匹配才采用：切换工作区后
 * 立即回到 null，不会把上一个目录的判定结果泄漏给新目录；并发的旧探测即使较晚
 * resolve，也会因路径不匹配（以及 cleanup 的 cancelled 标志）被丢弃。
 */
export function useActiveWorkspaceIsGit(): boolean | null {
  const workspaceProject = useDesktopSessionStore(selectActiveWorkspaceProject)
  const selectedProjectGit = useDesktopSessionStore((state) => state.selectedProjectGit)
  const activeSession = useDesktopSessionStore(selectActiveSessionRecord)
  const selectedProject = useDesktopSessionStore((state) => state.selectedProject)
  const sessionId = activeSession?.id
  const connection = useSidebarConnection()
  const connectionVersion = useDesktopSessionStore((state) => sessionId ? state.daemonStatus.updatedAt : undefined)
  const selectedDraftProject = !activeSession && selectedProject !== null
  const workspacePath = activeSession?.cwd ?? workspaceProject?.path ?? null
  const targetKey = JSON.stringify([workspacePath, sessionId, connectionVersion, sessionId ? connection?.readAccessId : undefined])
  const [probed, setProbed] = useState<{ targetKey: string; value: boolean } | null>(null)

  useEffect(() => {
    if (selectedDraftProject || !workspacePath || (sessionId && !connection?.platform)) return
    let cancelled = false
    void probeWorkspaceGit(workspacePath, sessionId, connectionVersion).then((value) => {
      if (!cancelled) setProbed({ targetKey, value })
    })
    return () => {
      cancelled = true
    }
  }, [selectedDraftProject, workspacePath, sessionId, connectionVersion, targetKey, connection])

  if (selectedDraftProject) return selectedProjectGit
  if (!workspacePath) return false
  if (probed?.targetKey !== targetKey) return null
  return probed.value
}
