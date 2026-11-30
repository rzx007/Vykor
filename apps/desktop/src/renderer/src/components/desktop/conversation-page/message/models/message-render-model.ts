import type { OrbState } from "thinking-orbs"
import { isSupersededModelPart } from "@rzx/client"

import type {
  DesktopAttachmentSessionPart,
  DesktopGeneratedImageSessionPart,
  DesktopSessionMessage,
  DesktopSessionPart,
  DesktopSessionRun,
} from "@shared/session-types"
import { readPluginUiInstance, type PluginUiInstanceRecord } from "@vykor/protocol"
import { isToolGenerationPresentation } from "../activity/tool-generation-presentation"
import { toolOutputText } from "./message-content"

export type AssistantContentUnit =
  | {
      id: string
      type: "markdown"
      text: string
      source: { messageId: string; partIds: string[] }
      phase?: "commentary" | "final_answer"
    }
  | { id: string; type: "reasoning"; text: string }
  | { id: string; type: "tool"; call: DesktopSessionPart; result?: DesktopSessionPart }
  | {
      id: string
      type: "plugin-ui"
      call: DesktopSessionPart
      result?: DesktopSessionPart
      instance: PluginUiInstanceRecord
    }
  | { id: string; type: "agent"; call: DesktopSessionPart; result?: DesktopSessionPart }
  | { id: string; type: "workflow"; call: DesktopSessionPart; result?: DesktopSessionPart }
  | { id: string; type: "image_generation"; source: "model"; part: DesktopGeneratedImageSessionPart }
  | ToolGeneratedImageUnit
  | { id: string; type: "attachments"; parts: DesktopAttachmentSessionPart[] }
  | { id: string; type: "error"; text: string }

type ToolGeneratedImageUnit = {
  id: string
  type: "image_generation"
  source: "tool"
  call?: DesktopSessionPart
  parts: DesktopAttachmentSessionPart[]
  ratio: ImageGenerationRatio
}

export type ImageGenerationRatio = "1:1" | "3:4" | "4:3" | "16:9" | "9:16" | "2:3" | "3:2" | "21:9"

export type FileReference = { path: string; line?: number }

export type ChangedFile = {
  path: string
  additions: number
  deletions: number
  hasStats: boolean
}

const pathKeys = new Set(["path", "file", "filePath", "file_path", "target", "destination"])

export function buildAssistantContent(parts: DesktopSessionPart[]): AssistantContentUnit[] {
  const units: AssistantContentUnit[] = []
  const results = toolResultsById(parts)
  const imageTools = new Map<string, ToolGeneratedImageUnit>()

  function imageToolUnit(part: DesktopSessionPart, toolUseId: string): ToolGeneratedImageUnit {
    const key = JSON.stringify([part.sessionId, part.messageId, toolUseId])
    const existing = imageTools.get(key)
    if (existing) return existing
    const unit: ToolGeneratedImageUnit = {
      id: part.id, type: "image_generation", source: "tool", parts: [], ratio: "1:1",
    }
    imageTools.set(key, unit)
    units.push(unit)
    return unit
  }

  for (const part of parts) {
    if (part.type === "tool_result") continue
    if (isGeneratedImagePart(part)) {
      units.push({ id: part.id, type: "image_generation", source: "model", part })
      continue
    }
    if (part.type === "text" && part.text) {
      const previous = units.at(-1)
      const phase = assistantPhase(part.metadata.phase)
      if (
        previous?.type === "markdown" &&
        previous.phase === phase &&
        previous.source.messageId === part.messageId
      ) {
        previous.text += part.text
        previous.source.partIds.push(part.id)
      } else if (part.text.trim()) {
        units.push({
          id: part.id,
          type: "markdown",
          text: part.text,
          source: { messageId: part.messageId, partIds: [part.id] },
          ...(phase ? { phase } : {}),
        })
      }
      continue
    }
    if (part.type === "reasoning" && part.text) {
      units.push({ id: part.id, type: "reasoning", text: part.text })
      continue
    }
    if (part.type === "attachment") {
      const previous = units.at(-1)
      const toolUseId = generatedAttachmentToolUseId(part)
      if (toolUseId) {
        imageToolUnit(part, toolUseId).parts.push(part)
      } else if (previous?.type === "attachments") previous.parts.push(part)
      else units.push({ id: part.id, type: "attachments", parts: [part] })
      continue
    }
    if (part.type === "tool") {
      if (isToolGenerationPresentation(part)) {
        units.push({ id: part.id, type: "tool", call: part })
        continue
      }
      const result = part.toolUseId ? results.get(part.toolUseId) : undefined
      const source = readPluginUiInstance(part.metadata) ?? readPluginUiInstance(result?.metadata)
      if (
        source &&
        source.sessionId === part.sessionId &&
        source.sourcePartId === part.id &&
        source.sourceToolUseId === part.toolUseId &&
        source.sourceToolName === part.toolName
      ) {
        units.push({ id: part.id, type: "plugin-ui", call: part, result, instance: source })
        continue
      }
      if (isHostImageGenerationTool(part)) {
        const unit = imageToolUnit(part, part.toolUseId ?? part.id)
        unit.id = part.id
        unit.call = part
        unit.ratio = normalizeImageGenerationRatio(part.input?.ratio)
        continue
      }
      units.push({
        id: part.id,
        type:
          part.toolName === "Agent"
            ? "agent"
            : part.toolName === "Workflow" &&
                ["run", "resume"].includes(
                  typeof part.input?.action === "string" ? part.input.action : "run"
                )
              ? "workflow"
              : "tool",
        call: part,
        result: part.toolUseId ? results.get(part.toolUseId) : undefined,
      })
      continue
    }
    if (part.type === "error" || part.isError) {
      units.push({ id: part.id, type: "error", text: part.text || formatValue(part.output) })
    }
  }
  return units
}

export function isGeneratedImagePart(part: DesktopSessionPart): part is DesktopGeneratedImageSessionPart {
  return part.type === "text" && part.metadata.generatedImage === true
}

function isHostImageGenerationTool(part: DesktopSessionPart): boolean {
  return part.type === "tool" && part.toolName === "ImageGeneration" &&
    part.metadata.hostImageGeneration === true
}

export function normalizeImageGenerationRatio(value: unknown): ImageGenerationRatio {
  switch (value) {
    case "3:4":
    case "4:3":
    case "16:9":
    case "9:16":
    case "2:3":
    case "3:2":
    case "21:9":
      return value
    default:
      return "1:1"
  }
}

function generatedAttachmentToolUseId(part: DesktopAttachmentSessionPart): string | undefined {
  if (part.metadata.source !== "image_generation" || part.metadata.hostImageGeneration !== true || part.status !== "completed" ||
    !part.mediaType.startsWith("image/")) return undefined
  const toolUseId = part.metadata.toolUseId
  return typeof toolUseId === "string" && toolUseId.trim() ? toolUseId : undefined
}

function assistantPhase(value: unknown): "commentary" | "final_answer" | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined
}

export function parseFileReference(value: string): FileReference | null {
  const text = value.trim().replace(/^file:\/\//i, "")
  if (!text || /^(?:https?:|mailto:|#)/i.test(text) || text.startsWith("-")) return null
  const match = text.match(/^(.*?)(?::(\d+)(?::\d+)?)?$/)
  const path = (match?.[1]?.replace(/^[`'"]|[`'"]$/g, "") ?? text).replace(
    /^\/(?=[a-z]:[\\/])/i,
    ""
  )
  const hasSeparator = /[\\/]/.test(path)
  const hasExtension = /(?:^|[\\/])[^\\/]+\.[a-z0-9]{1,12}$/i.test(path)
  if (!hasSeparator && !hasExtension) return null
  if (/\s/.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null
  return { path, line: match?.[2] ? Number(match[2]) : undefined }
}

export function collectChangedFiles(parts: DesktopSessionPart[]): ChangedFile[] {
  const changes = new Map<string, ChangedFile>()
  const results = toolResultsById(parts)
  for (const part of parts) {
    if (isToolGenerationPresentation(part)) continue
    if (part.type !== "tool" || toolPresentations.get(part.toolName ?? "")?.completed !== "edit")
      continue
    const result = part.toolUseId ? results.get(part.toolUseId) : undefined
    const executionState = toolExecutionState(part, result)
    if (executionState === "not_started" || executionState === "unknown") continue
    if (toolCallStatus(part, result) !== "completed") continue
    if (part.bodyView?.input === "preview" && collectPaths(part.input).length === 0) {
      const facts = recordValue(result?.metadata.changedFiles ?? part.metadata.changedFiles)
      if (Array.isArray(facts?.files))
        for (const file of facts.files) {
          const identity = recordValue(file)
          if (typeof identity?.path === "string") addChange(changes, identity.path, 0, 0, false)
        }
      continue
    }
    const patch = findPatch(part.input)
    if (patch) collectPatchChanges(patch, changes)
    for (const path of collectPaths(part.input)) addChange(changes, path, 0, 0, false)
  }
  return [...changes.values()]
}

export function toolCallStatus(
  call: DesktopSessionPart,
  result?: DesktopSessionPart
): DesktopSessionPart["status"] {
  if (
    call.isError ||
    result?.isError ||
    call.status === "failed" ||
    result?.status === "failed" ||
    recordValue(call.output)?.isError === true ||
    recordValue(result?.output)?.isError === true
  )
    return "failed"
  if (call.status === "interrupted" || result?.status === "interrupted") return "interrupted"
  return result?.status ?? call.status
}

function toolExecutionState(
  call: DesktopSessionPart,
  result?: DesktopSessionPart
): "not_started" | "completed" | "unknown" | undefined {
  for (const source of [result, call]) {
    const records = [source?.metadata, recordValue(source?.output)].filter(
      (facts): facts is Record<string, unknown> => facts !== undefined
    )
    for (const facts of records) {
      const state = facts.executionState
      if (state === "not_started" || state === "completed" || state === "unknown") return state
    }
    if (
      records.some(
        (facts) => facts.failureKind === "unknown_outcome" || facts.outcome === "unknown"
      )
    )
      return "unknown"
  }
  return undefined
}

export function computerActionOutcome(call: DesktopSessionPart, result?: DesktopSessionPart):
  "未执行" | "已确认" | "待核对" | undefined {
  if (call.toolName !== "Computer") return
  const state = toolExecutionState(call, result)
  if (state === "not_started") return "未执行"
  const status = toolCallStatus(call, result)
  if (state === "unknown" || status === "interrupted") return "待核对"
  if (status !== "completed") return
  const text = toolOutputText(result?.output ?? result?.text ?? call.output)
  // The host writes the status first, so it survives the bounded transcript preview.
  const outcome = text?.match(/^\{"status":"([a-z_]+)"[,}]/u)?.[1]
  if (outcome === "sent" || outcome === "observed_change") return "待核对"
  if (outcome && ["ready", "observed", "captured", "foreground", "resumed", "verified", "already_satisfied"].includes(outcome))
    return "已确认"
  return undefined
}

/** 一次活动的中文说明，加上与它对应的 orb 动画。 */
export interface ActivityStep {
  label: string
  orb: OrbState
  renderedInImageCard?: boolean
}

/**
 * 每个工具阶段的中文说明和 orb 动画放在同一张表里：改文案时不会漏掉动画，
 * 两者也不可能各说各话。等待类阶段用 breathing，真正在执行的用 solving。
 */
const toolPhases: Record<string, ActivityStep> = {
  preparing: { label: "正在准备工具", orb: "solving" },
  waiting_permission: { label: "等待你的确认", orb: "breathing" },
  queued: { label: "等待前一个工具", orb: "breathing" },
  running: { label: "", orb: "solving" },
  completed: { label: "工具已返回，等待本轮结果", orb: "working" },
  failed: { label: "工具失败，等待本轮结果", orb: "working" },
  unknown: { label: "结果不确定", orb: "working" },
}

export function toolActivity(
  call: DesktopSessionPart,
  result?: DesktopSessionPart
): ActivityStep | undefined {
  if (toolExecutionState(call, result) === "unknown")
    return import.meta.env.DEV ? { label: "结果不确定", orb: "working" } : undefined
  const status = toolCallStatus(call, result)
  if (status === "failed")
    return import.meta.env.DEV ? { label: "失败", orb: "working" } : undefined
  if (status === "interrupted")
    return import.meta.env.DEV ? { label: "已中断", orb: "working" } : undefined
  if (status === "completed") return undefined
  if (isToolGenerationPresentation(call)) return { label: "准备中", orb: "composing" }
  const phase = recordValue(call.metadata.toolProgress)?.phase
  if (!import.meta.env.DEV && (phase === "failed" || phase === "unknown")) return undefined
  // phase 是外部字符串，直接索引对象字面量会命中 Object.prototype（如 "constructor"）。
  const known =
    typeof phase === "string" && Object.hasOwn(toolPhases, phase) ? toolPhases[phase] : undefined
  return (
    known ??
    (status === "pending" ? { label: "等待执行", orb: "breathing" } : { label: "", orb: "solving" })
  )
}

export function toolActivityLabel(
  call: DesktopSessionPart,
  result?: DesktopSessionPart
): string | undefined {
  return toolActivity(call, result)?.label
}

export function isToolActivityActive(
  call: DesktopSessionPart,
  result?: DesktopSessionPart
): boolean {
  if (toolExecutionState(call, result) === "unknown") return false
  const status = toolCallStatus(call, result)
  if (status !== "running" && status !== "pending") return false
  return !["completed", "failed", "unknown"].includes(
    String(recordValue(call.metadata.toolProgress)?.phase)
  )
}

export function toolGroupActivity(
  tools: { call: DesktopSessionPart; result?: DesktopSessionPart }[]
): ActivityStep | undefined {
  const active = tools.filter((tool) =>
    ["running", "pending"].includes(toolCallStatus(tool.call, tool.result))
  )
  for (const phase of [
    "waiting_permission",
    "running",
    "preparing",
    "queued",
    "generating",
    "unknown",
    "failed",
    "completed",
  ]) {
    const tool = active.find(
      (tool) => recordValue(tool.call.metadata.toolProgress)?.phase === phase
    )
    if (tool) return toolActivity(tool.call, tool.result)
  }
  return active[0] ? toolActivity(active[0].call, active[0].result) : undefined
}

export function toolGroupActivityLabel(
  tools: { call: DesktopSessionPart; result?: DesktopSessionPart }[]
): string | undefined {
  return toolGroupActivity(tools)?.label
}

/** 未到汇总时机时，工具组标题只显示最后一条工具的名称和参数。 */
export function toolGroupLatestLabel(
  tools: { call: DesktopSessionPart; result?: DesktopSessionPart }[]
): string {
  const latest = tools.at(-1)
  if (!latest) return "操作已结束"
  const summary = summarizeToolCall(latest.call)
  return summary.detail ? `${summary.name} · ${summary.detail}` : summary.name
}

/** 到汇总时机后，工具组标题只表达已完成的操作类别，不统计调用次数。 */
export function toolGroupCompletedLabel(
  tools: { call: DesktopSessionPart; result?: DesktopSessionPart }[]
): string {
  if (tools.some(({ call, result }) => computerActionOutcome(call, result) === "待核对"))
    return "有电脑操作待核对"
  let edits = false,
    commands = false,
    reads = false
  for (const tool of tools) {
    const completed = toolPresentation(tool.call)?.completed
    if (!completed || isToolGenerationPresentation(tool.call)) continue
    const execution = toolExecutionState(tool.call, tool.result)
    if (execution === "not_started" || execution === "unknown") continue
    const status = toolCallStatus(tool.call, tool.result)
    const phase = recordValue(tool.call.metadata.toolProgress)?.phase
    if (
      status !== "completed" &&
      !(phase === "completed" && (status === "running" || status === "pending"))
    )
      continue
    if (completed === "command") commands = true
    else if (completed === "edit") edits = true
    else reads = true
  }
  const label = [edits ? "编辑了文件" : "", commands ? "运行了命令" : ""].filter(Boolean).join("，")
  return label || (reads ? "查看了内容" : "操作已结束")
}

export function toolGroupHeaderLabel(
  tools: { call: DesktopSessionPart; result?: DesktopSessionPart }[],
  showCompletedSummary: boolean
): string {
  return showCompletedSummary ? toolGroupCompletedLabel(tools) : toolGroupLatestLabel(tools)
}

export function conversationActivity(
  runs: DesktopSessionRun[],
  messages: DesktopSessionMessage[],
  parts: DesktopSessionPart[]
): ActivityStep | undefined {
  const activeRuns = runs.filter((run) => run.status === "pending" || run.status === "running")
  if (!activeRuns.length) return undefined
  const activeIds = new Set(activeRuns.map((run) => run.id))
  const messageIds = new Set(
    messages
      .filter((message) => message.runId && activeIds.has(message.runId))
      .map((message) => message.id)
  )
  const currentParts = parts.filter((part) => messageIds.has(part.messageId))
  const results = toolResultsById(currentParts)
  const tools = currentParts
    .filter((part) => part.type === "tool")
    .map((call) => ({ call, result: call.toolUseId ? results.get(call.toolUseId) : undefined }))
  const otherTools = tools.filter(({ call, result }) => !(
    isHostImageGenerationTool(call) && !isSupersededModelPart(call) &&
    !isToolGenerationPresentation(call) && isToolActivityActive(call, result) &&
    recordValue(call.metadata.toolProgress)?.phase !== "waiting_permission"
  ))
  const tool = toolGroupActivity(otherTools)
  const generatingNativeImage = currentParts.some((part) =>
    isGeneratedImagePart(part) && !isSupersededModelPart(part) &&
    (part.status === "running" || part.status === "pending")
  )
  if (!tool && (generatingNativeImage || otherTools.length < tools.length)) {
    return { label: "正在生成图片", orb: "working", renderedInImageCard: true }
  }
  const writing = currentParts
    .filter(
      (part) => (part.type === "text" || part.type === "reasoning") &&
        !isGeneratedImagePart(part) && part.status === "running"
    )
    .at(-1)
  if (writing && !tools.some(({ call, result }) => isToolActivityActive(call, result)))
    return writing.type === "text"
      ? { label: "正在生成回复", orb: "composing" }
      : { label: "正在思考", orb: "working" }
  // 工具行可省略执行文案，但会话底部始终保留状态说明。
  if (tool?.label === "准备中") return { label: "正在处理", orb: tool.orb }
  if (tool)
    return {
      label: tool.label === "运行中" ? "正在处理工具" : tool.label || "正在处理",
      orb: tool.orb,
    }
  const generating = activeRuns
    .flatMap((run) =>
      Array.isArray(run.metadata.toolGeneration) ? run.metadata.toolGeneration : []
    )
    .filter(
      (entry) =>
        recordValue(entry) && Number.isSafeInteger(entry.receivedChars) && entry.receivedChars >= 0
    )
  if (generating.length) return { label: "正在处理", orb: "composing" }
  // The server initializes toolGeneration when the first model generation begins.
  if (!activeRuns.some((run) => Array.isArray(run.metadata.toolGeneration)))
    return { label: "正在准备会话", orb: "working" }
  return { label: "等待模型响应", orb: "working" }
}

export function isTurnComplete(parts: DesktopSessionPart[]): boolean {
  const results = toolResultsById(parts)
  return parts.every((part) => {
    const status =
      part.type === "tool"
        ? toolCallStatus(part, part.toolUseId ? results.get(part.toolUseId) : undefined)
        : part.status
    return status !== "pending" && status !== "running"
  })
}

function toolResultsById(parts: DesktopSessionPart[]): Map<string, DesktopSessionPart> {
  return new Map(
    parts
      .filter((part) => part.type === "tool_result" && part.toolUseId)
      .map((part) => [part.toolUseId!, part])
  )
}

type BuiltinToolPresentation = {
  label: string
  completed?: "edit" | "command" | "read"
}

// 名称与完成类别共用一张精确表；不声明类别的操作保留中性摘要。
const toolPresentations: ReadonlyMap<string, BuiltinToolPresentation> = new Map([
  ["Agent", { label: "调用子智能体" }],
  ["ImageGeneration", { label: "生成图片" }],
  ["BackgroundShellCreate", { label: "创建后台终端", completed: "command" }],
  ["ImageToText", { label: "识别图片文字", completed: "read" }],
  ["Grep", { label: "搜索文件内容", completed: "read" }],
  ["JobList", { label: "查看任务列表", completed: "read" }],
  ["JobRead", { label: "读取任务输出", completed: "read" }],
  ["JobWait", { label: "等待任务", completed: "read" }],
  ["JobSend", { label: "发送任务输入" }],
  ["JobCancel", { label: "停止任务" }],
  ["Skill", { label: "读取技能", completed: "read" }],
  ["ListSkills", { label: "查看技能列表", completed: "read" }],
  ["ToolSearch", { label: "查找工具", completed: "read" }],
  ["ToolResult", { label: "查看工具结果", completed: "read" }],
  ["TodoWrite", { label: "更新待办清单", completed: "edit" }],
  ["AskUser", { label: "询问用户" }],
  ["Config", { label: "管理配置" }],
  ["Brief", { label: "精简文本" }],
  ["Sleep", { label: "等待" }],
  ["Lsp", { label: "查询代码信息", completed: "read" }],
  ["NotebookEdit", { label: "编辑笔记本", completed: "edit" }],
  ["Workflow", { label: "运行工作流" }],
  ["TeamCreate", { label: "创建协作团队" }],
  ["TeamDelete", { label: "删除协作团队" }],
  ["ScheduleCreate", { label: "创建定时任务" }],
  ["ScheduleList", { label: "查看定时任务", completed: "read" }],
  ["ScheduleUpdate", { label: "更新定时任务" }],
  ["ScheduleDelete", { label: "删除定时任务" }],
  ["ScheduleRunNow", { label: "立即运行定时任务" }],
  ["EnterPlanMode", { label: "进入规划模式" }],
  ["ExitPlanMode", { label: "退出规划模式" }],
  ["EnterWorktree", { label: "创建独立工作区" }],
  ["ExitWorktree", { label: "移除独立工作区" }],
  ["McpToolCall", { label: "调用外部工具" }],
  ["ListMcpResources", { label: "查看外部资源", completed: "read" }],
  ["ReadMcpResource", { label: "读取外部资源", completed: "read" }],
  ["McpAuth", { label: "配置外部工具认证" }],
  ["FeishuPush", { label: "发送飞书消息" }],
  ["SubmitResult", { label: "提交结果" }],
  ["Remember", { label: "保存记忆" }],
  ["GoalRead", { label: "查看目标", completed: "read" }],
  ["GoalUpdate", { label: "更新目标" }],
  ["McpConfigure", { label: "配置外部工具" }],
  ["PluginInstall", { label: "安装插件" }],
  ["Glob", { label: "查找文件", completed: "read" }],
  ["Read", { label: "读取文件", completed: "read" }],
  ["Write", { label: "写入文件", completed: "edit" }],
  ["Edit", { label: "编辑文件", completed: "edit" }],
  ["ApplyPatch", { label: "应用补丁", completed: "edit" }],
  ["Shell", { label: "运行命令", completed: "command" }],
  ["Bash", { label: "运行命令", completed: "command" }],
  ["TerminalOpen", { label: "打开终端" }],
  ["WebSearch", { label: "搜索内容", completed: "read" }],
  ["Browser", { label: "浏览网页" }],
  ["BrowserDeveloper", { label: "检查网页", completed: "read" }],
  ["WebFetch", { label: "请求网络", completed: "read" }],
])

function toolPresentation(part: DesktopSessionPart): BuiltinToolPresentation | undefined {
  if (part.toolName === "TerminalOpen") {
    const command = unwrapToolInput(part.input)?.command
    if (typeof command === "string" && command.trim()) return toolPresentations.get("Shell")
  }
  return toolPresentations.get(part.toolName ?? "")
}

export function summarizeToolCall(part: DesktopSessionPart): { name: string; detail?: string } {
  const rawName = part.toolName || "tool"
  const preparing = isToolGenerationPresentation(part)
  if (rawName === "ImageToText" && !preparing) return summarizeLocalOcr(part)
  const name = toolPresentation(part)?.label ?? humanizeToolName(rawName)
  if (preparing) return { name }
  return {
    name,
    detail: summarizeToolInput(part.input, rawName === "Edit"),
  }
}

export function toolDisplayName(call: DesktopSessionPart, result?: DesktopSessionPart): string {
  const rawName = call.toolName || "Tool"
  if (rawName !== "Shell" && rawName !== "Bash") return rawName

  for (const metadata of [result?.metadata, call.metadata]) {
    if (!metadata) continue
    if (typeof metadata.shellDisplayName === "string" && metadata.shellDisplayName.trim()) {
      return metadata.shellDisplayName
    }
    const dialect = metadata.shellDialect
    if (dialect === "powershell" || dialect === "windows-powershell") return "PowerShell"
    if (dialect === "pwsh") return "PowerShell 7"
    if (dialect === "cmd") return "Command Prompt"
    if (dialect === "bash") return "Bash"
    if (dialect === "posix" || dialect === "posix-sh" || dialect === "zsh") {
      const shell = metadata.shell
      return typeof shell === "string" && /bash/i.test(shell) ? "Bash" : "POSIX Shell"
    }
  }
  return "Shell"
}

function summarizeLocalOcr(part: DesktopSessionPart): { name: string; detail?: string } {
  const metadata = recordValue(part.metadata.attachmentOcr)
  if (part.status === "failed" || part.isError) {
    if (part.metadata.failureKind === "command") {
      const imagePath = typeof part.input?.image_path === "string" ? part.input.image_path : ""
      if (imagePath.startsWith("attachment://")) {
        return { name: "本地 OCR 未能启动", detail: "图片引用无效，请重新发送图片后重试" }
      }
      return { name: "本地 OCR 未能启动", detail: "请重新发送消息后重试" }
    }
    return { name: "本地 OCR 提取失败", detail: "可以重新发送消息重试" }
  }
  if (metadata?.status === "no_text_detected") {
    return { name: "本地 OCR 未检测到文字", detail: "不能描述图片" }
  }
  if (metadata?.status === "completed") {
    return {
      name: "已使用本地 OCR 提取文字",
      ...(metadata.cached === true ? { detail: "已复用识别结果" } : {}),
    }
  }
  return { name: "正在使用本地 OCR 识别文字" }
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function formatValue(value: unknown): string {
  if (typeof value === "string") return value
  if (value == null) return ""
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function collectPaths(value: unknown): string[] {
  if (!value || typeof value !== "object") return []
  const paths: string[] = []
  for (const [key, child] of Object.entries(value)) {
    if (pathKeys.has(key) && typeof child === "string" && parseFileReference(child))
      paths.push(child)
    else if (child && typeof child === "object") paths.push(...collectPaths(child))
  }
  return paths
}

function unwrapToolInput(
  input: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!input) return undefined
  // Only unwrap the provider envelope, keeping mixed/business fields intact.
  const seen = new Set<Record<string, unknown>>()
  while (Object.keys(input).length === 1 && !seen.has(input)) {
    seen.add(input)
    const nested = recordValue(input.arguments)
    if (!nested) break
    input = nested
  }
  return input
}

function summarizeToolInput(
  rawInput: Record<string, unknown> | undefined,
  includeEditCount = false
): string | undefined {
  const input = unwrapToolInput(rawInput)
  if (!input) return undefined
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "pattern",
    "query",
    "command",
    "cmd",
    "url",
    "cwd",
    "description",
  ]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) {
      const count = includeEditCount && Array.isArray(input.edits) ? input.edits.length : 0
      return `${truncateSummary(value.trim())}${count ? ` · ${count} 处修改` : ""}`
    }
  }
  const primitive = Object.values(input).find(
    (value): value is string | number | boolean =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  )
  return primitive === undefined ? undefined : truncateSummary(String(primitive))
}

function humanizeToolName(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .trim()
  return words ? words[0].toLocaleUpperCase() + words.slice(1) : "运行工具"
}

function truncateSummary(value: string): string {
  const oneLine = value.replace(/\s+/g, " ")
  return oneLine.length > 88 ? `${oneLine.slice(0, 85)}...` : oneLine
}

function findPatch(value: unknown): string | null {
  if (!value || typeof value !== "object") return null
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "string" && /patch|diff/i.test(key)) return child
    if (child && typeof child === "object") {
      const nested = findPatch(child)
      if (nested) return nested
    }
  }
  return null
}

function collectPatchChanges(patch: string, changes: Map<string, ChangedFile>): void {
  let currentPath: string | null = null
  let additions = 0
  let deletions = 0
  const flush = (): void => {
    if (currentPath) addChange(changes, currentPath, additions, deletions, true)
    additions = 0
    deletions = 0
  }
  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/)
    const gitHeader = line.match(/^\+\+\+ [ab]\/(.+)$/)
    if (header || gitHeader) {
      flush()
      currentPath = (header?.[1] ?? gitHeader?.[1] ?? "").trim()
    } else if (currentPath && line.startsWith("+") && !line.startsWith("+++")) additions += 1
    else if (currentPath && line.startsWith("-") && !line.startsWith("---")) deletions += 1
  }
  flush()
}

function addChange(
  changes: Map<string, ChangedFile>,
  rawPath: string,
  additions: number,
  deletions: number,
  hasStats: boolean
): void {
  const reference = parseFileReference(rawPath)
  if (!reference) return
  const existing = changes.get(reference.path)
  changes.set(reference.path, {
    path: reference.path,
    additions: (existing?.additions ?? 0) + additions,
    deletions: (existing?.deletions ?? 0) + deletions,
    hasStats: Boolean(existing?.hasStats || hasStats),
  })
}
