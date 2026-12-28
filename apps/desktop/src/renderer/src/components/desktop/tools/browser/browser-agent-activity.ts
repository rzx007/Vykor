import { useState } from "react"
import type { DesktopSessionView } from "@shared/session-types"

const BROWSER_TOOLS = new Set(["Browser", "BrowserDeveloper"])

/** 当前对话正在运行的轮次里，有浏览器工具调用还没有返回结果（包括等待确认）。 */
export function isAgentUsingBrowser(view: DesktopSessionView | null | undefined, sessionId: string | null | undefined): boolean {
  if (!view || view.session.id !== sessionId) return false
  const runs = new Set(view.runs.filter((run) => run.status === "running").map((run) => run.id))
  if (!runs.size) return false
  const messages = new Set(view.messages.filter((message) => message.runId && runs.has(message.runId)).map((message) => message.id))
  const finished = new Set(view.parts.filter((part) => part.type === "tool_result").map((part) => part.toolUseId))
  return view.parts.some((part) =>
    part.type === "tool" && BROWSER_TOOLS.has(part.toolName ?? "") && messages.has(part.messageId) &&
    (part.status === "pending" || part.status === "running") && !finished.has(part.toolUseId)
  )
}

/** Agent 在调用开始时的标签上做完；期间用户切走，标记仍留在原标签。 */
export function useAgentBrowserTab(busy: boolean, activeBrowserTabId: string | undefined): string | undefined {
  const [marked, setMarked] = useState<string>()
  const next = busy ? marked ?? activeBrowserTabId : undefined
  if (next !== marked) setMarked(next)
  return next
}
