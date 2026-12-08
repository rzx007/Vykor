import { useEffect, useState } from "react"
import { Textarea } from "@renderer/components/ui/textarea"

import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

import { PersonalTextEditor } from "./personal-text-editor"
import { PersonalizationMemoryManagement } from "./personalization-memory-management"

export function GlobalInstructionsSettings(): React.JSX.Element {
  return (
    <div className="settings-content-column">
      <header className="flex flex-col gap-2">
        <h1 className="font-heading text-xl font-semibold tracking-tight">全局指令</h1>
        <p className="text-sm text-muted-foreground">
          在用户配置目录的 AGENTS.md 中设置助手的默认身份、语气、回答详略和协作习惯。当前请求和适用的项目规则优先。
        </p>
      </header>
      <PersonalTextEditor kind="global" />
      <LegacyWorkbenchInstructions />
    </div>
  )
}

export function MemorySettings(): React.JSX.Element {
  return (
    <div className="settings-content-column">
      <h1 className="font-heading text-xl font-semibold tracking-tight">记忆</h1>
      <section className="flex flex-col gap-3" aria-labelledby="personal-memory-heading">
        <h2 id="personal-memory-heading" className="text-[15px] font-semibold">个人记忆</h2>
        <p className="text-sm text-muted-foreground">
          记录跨项目可参考的习惯，例如「我平时用 PowerShell」。可以在聊天中要求记住、更正或忘掉一条记忆。
        </p>
        <PersonalTextEditor kind="memory" />
      </section>
      <PersonalizationMemoryManagement />
    </div>
  )
}

function LegacyWorkbenchInstructions(): React.JSX.Element | null {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [legacy, setLegacy] = useState<{ signal: AbortSignal; content: string } | null>(null)

  useEffect(() => {
    if (!system || !signal || signal.aborted) return
    let active = true
    void system.preferences({ signal }).then(result => {
      if (active && !signal.aborted) setLegacy({ signal, content: result.systemPrompt })
    }).catch(() => undefined)
    return () => { active = false }
  }, [system, signal])

  if (!legacy?.content.trim() || legacy.signal !== signal || signal?.aborted) return null
  return (
    <details className="space-y-3 text-sm">
      <summary className="cursor-pointer font-medium">查看旧工作台自定义指令</summary>
      <p className="text-muted-foreground">可将仍要使用的内容复制到全局指令。</p>
      <Textarea aria-label="旧工作台自定义指令" value={legacy.content} readOnly />
    </details>
  )
}
