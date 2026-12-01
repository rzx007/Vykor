import {
  isSupersededModelPart,
  type SessionInputRecord,
  type SessionMessagePartRecord,
  type SessionMessageRecord,
  type VykorClientState,
} from "@rzx/client"
import { readBrowserAnnotationContext } from "../../../shared/browser-annotation-context"

/** Only the primary subscription may issue this reference. Its token changes on reconnect. */
export interface ExtensionSession {
  client: object
  sessionId: string
  token: object
  signal?: AbortSignal
  getMessagePart?(messageId: string, partId: string, signal: AbortSignal): Promise<SessionMessagePartRecord>
  state: VykorClientState
}

const unavailable = (): never => {
  throw new Error("当前会话记录不可用。")
}
const pageTextLimit = 64 * 1024
const messageTextLimit = 8192
const privateKeys = new Set([
  "_meta",
  "metadata",
  "mcpresult",
  "appdata",
  "authorization",
  "cookie",
  "set-cookie",
  "token",
  "password",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "credentials",
  "base64",
  "bytes",
  "__proto__",
  "constructor",
  "prototype",
])

function bucket(session: ExtensionSession) {
  const current = session.state.buckets[session.sessionId]
  if (current?.session?.id !== session.sessionId) return unavailable()
  return current
}

function hidden(metadata: Record<string, unknown>) {
  return (
    metadata.transcriptVisibility === "hidden" ||
    metadata.approvalInstructionSource === "external" ||
    metadata.internal === true ||
    metadata.hidden === true
  )
}

// Older transcripts can have visibility on the original input only. The reducer replaces
// the inputs array on change, so each snapshot group needs at most one pass over input IDs.
const hiddenInputs = new WeakMap<SessionInputRecord[], Set<string>>()
function hiddenInputIds(inputs: SessionInputRecord[]) {
  let ids = hiddenInputs.get(inputs)
  if (!ids) {
    ids = new Set(inputs.filter((input) => hidden(input.metadata)).map((input) => input.id))
    hiddenInputs.set(inputs, ids)
  }
  return ids
}
function publicPart(part: SessionMessagePartRecord, message: SessionMessageRecord) {
  return (
    part.sessionId === message.sessionId &&
    part.messageId === message.id &&
    part.id.length <= 256 &&
    !isSupersededModelPart(part) &&
    !part.metadata.generatedImage &&
    !hidden(part.metadata) &&
    (part.type === "text" || part.type === "tool" || part.type === "tool_result")
  )
}
function visible(session: ExtensionSession, message: SessionMessageRecord) {
  if (
    message.sessionId !== session.sessionId ||
    message.id.length > 256 ||
    (message.role !== "user" && message.role !== "assistant") ||
    hidden(message.metadata)
  )
    return false
  const current = bucket(session)
  if (
    message.role === "user" &&
    message.inputId &&
    hiddenInputIds(current.inputs).has(message.inputId)
  )
    return false
  return current.partsByMessageId[message.id]?.some((part) => publicPart(part, message)) ?? false
}
export function requireSessionMessage(session: ExtensionSession, id: unknown) {
  if (typeof id !== "string") return unavailable()
  return (
    bucket(session).messages.find((message) => message.id === id && visible(session, message)) ??
    unavailable()
  )
}
export function readExtensionSummary(session: ExtensionSession) {
  const current = bucket(session),
    record = current.session!
  return {
    title: record.title?.slice(0, 512) ?? "",
    status: record.status,
    messageCount: current.messages.reduce((sum, m) => sum + Number(visible(session, m)), 0),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    cursor: session.state.lastSeq,
  }
}

function messageProjection(session: ExtensionSession, message: SessionMessageRecord) {
  let text = "",
    truncated = false
  const tools: { partId: string; name: string; status: string }[] = []
  for (const part of bucket(session).partsByMessageId[message.id] ?? []) {
    if (!publicPart(part, message)) continue
    if (part.type === "text") {
      const body = part.text ?? ""
      const remaining = messageTextLimit - text.length
      text += body.slice(0, remaining)
      truncated ||= body.length > remaining
    } else if (tools.length < 24) {
      tools.push({
        partId: part.id,
        name: (part.toolName ?? "").slice(0, 160),
        status: part.status,
      })
    } else truncated = true
  }
  if (message.role === "user") {
    // On oversized messages the annotation suffix may itself have been truncated.
    const suffix = text.indexOf("\n\n<browser_annotations>\n")
    if (truncated && suffix !== -1) text = text.slice(0, suffix)
    else text = readBrowserAnnotationContext(text)?.text ?? text
  }
  return { id: message.id, seq: message.seq, role: message.role, text, tools, truncated }
}
export function readExtensionMessages(
  session: ExtensionSession,
  params: Record<string, unknown>,
  scope: string
) {
  const limit = params.limit ?? 50
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    return unavailable()
  let after = -1
  if (params.cursor !== undefined && params.cursor !== null) {
    if (typeof params.cursor !== "string" || !params.cursor.startsWith(scope + "."))
      return unavailable()
    const suffix = params.cursor.slice(scope.length + 1)
    if (!/^\d{1,16}$/.test(suffix) || !Number.isSafeInteger(Number(suffix))) return unavailable()
    after = Number(suffix)
  }
  // Snapshot and reducer both maintain sequence order. Read only the selected page's parts.
  const source = bucket(session).messages
  let low = 0,
    high = source.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (source[mid]!.seq <= after) low = mid + 1
    else high = mid
  }
  const messages: ReturnType<typeof messageProjection>[] = []
  let bytes = 0,
    nextCursor: string | null = null
  for (let index = low; index < source.length; index++) {
    const message = source[index]!
    if (!visible(session, message)) continue
    const item = messageProjection(session, message)
    const size = Buffer.byteLength(JSON.stringify(item))
    if (messages.length && (messages.length >= limit || bytes + size > pageTextLimit)) {
      nextCursor = scope + "." + messages[messages.length - 1]!.seq
      break
    }
    messages.push(item)
    bytes += size
  }
  return { messages, nextCursor }
}
export function sessionToolPart(session: ExtensionSession, messageId: unknown, partId: unknown) {
  const message = requireSessionMessage(session, messageId)
  if (typeof partId !== "string") return unavailable()
  return (
    bucket(session).partsByMessageId[message.id]?.find(
      (part) =>
        part.id === partId &&
        publicPart(part, message) &&
        (part.type === "tool" || part.type === "tool_result")
    ) ?? unavailable()
  )
}
export function readExtensionTool(
  summary: SessionMessagePartRecord,
  detail: SessionMessagePartRecord
) {
  if (
    detail.sessionId !== summary.sessionId ||
    detail.messageId !== summary.messageId ||
    detail.id !== summary.id ||
    detail.type !== summary.type ||
    detail.seq !== summary.seq ||
    detail.updatedAt !== summary.updatedAt ||
    detail.status !== summary.status ||
    detail.toolName !== summary.toolName ||
    detail.toolUseId !== summary.toolUseId ||
    hidden(detail.metadata) ||
    detail.metadata.generatedImage ||
    isSupersededModelPart(detail)
  )
    return unavailable()
  let remaining = 16 * 1024,
    nodes = 256,
    truncated = false
  // getMessagePart already uses the server's public result filter. Strip nested private fields
  // and binary blocks before projecting the bounded input/output for an offline extension.
  function project(value: unknown, depth: number): unknown {
    if (--nodes < 0 || depth > 8 || remaining <= 0) {
      truncated = true
      return null
    }
    if (typeof value === "string") {
      const text = value.slice(0, remaining)
      remaining -= text.length
      truncated ||= text.length < value.length
      return text
    }
    if (!value || typeof value !== "object") return value
    if (Array.isArray(value)) {
      const result: unknown[] = []
      for (const item of value) {
        if (nodes <= 0 || remaining <= 0) {
          truncated = true
          break
        }
        result.push(project(item, depth + 1))
      }
      return result
    }
    const obj = value as Record<string, unknown>
    if (["image", "audio", "resource", "file", "binary"].includes(String(obj.type))) return null
    const result: Record<string, unknown> = {}
    for (const key in obj) {
      if (
        !Object.hasOwn(obj, key) ||
        privateKeys.has(key.toLowerCase().replace(/[-_]/g, "")) ||
        privateKeys.has(key.toLowerCase())
      )
        continue
      if (key.length > 256 || nodes <= 0 || remaining < key.length) {
        truncated = true
        break
      }
      remaining -= key.length
      result[key] = project(obj[key], depth + 1)
    }
    return result
  }
  return {
    messageId: summary.messageId,
    partId: summary.id,
    name: (detail.toolName ?? "").slice(0, 160),
    status: detail.status,
    ...(detail.input !== undefined && { input: project(detail.input, 0) }),
    ...(detail.output !== undefined && { output: project(detail.output, 0) }),
    truncated,
  }
}
