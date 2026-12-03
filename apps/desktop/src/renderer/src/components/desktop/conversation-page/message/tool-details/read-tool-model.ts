import type { DesktopSessionPart } from "@shared/session-types"
import { safeImageMediaTypeFromName } from "@vykor/protocol"
import { storedReadImageDisplay } from "@renderer/components/desktop/image-viewer/image-source"
import { toolOutputText } from "../models/message-content"
import { toolCallStatus } from "../models/message-render-model"

function readInput(call: DesktopSessionPart) {
  let input = call.input
  for (let depth = 0; input && depth < 8; depth++) {
    const keys = Object.keys(input)
    const key = keys[0]
    if (keys.length !== 1 || !key || !["arguments", "args", "parameters"].includes(key)) break
    const nested = input[key]
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) break
    input = nested as Record<string, unknown>
  }
  return input
}

export function readImageDetails(call: DesktopSessionPart, result?: DesktopSessionPart) {
  if (call.toolName !== "Read" || call.bodyView?.input === "preview") return null
  const input = readInput(call)
  if (input?.info_only === true) return null
  const status = toolCallStatus(call, result)
  if (status === "pending" || status === "running") {
    const path = input?.file_path
    return typeof path === "string" && safeImageMediaTypeFromName(path)
      ? { name: path.split(/[\\/]/).pop() || path, calling: true, part: call } : null
  }
  if (status !== "completed") return null
  const part = result?.output != null ? result : call
  const display = storedReadImageDisplay(part, input?.file_path)
  return display ? { ...display, calling: false, part } : null
}

export function readFileReference(call: DesktopSessionPart, result?: DesktopSessionPart) {
  if (call.toolName !== "Read" || readImageDetails(call, result)) return null
  const input = readInput(call)
  const path = input?.file_path
  if (
    typeof path !== "string" ||
    !path.trim() ||
    input?.info_only === true ||
    /[\\/]$/.test(path) ||
    /^[a-z][a-z\d+.-]*:\/\//i.test(path)
  )
    return null
  const output = result?.output ?? call.output
  const summary =
    output && typeof output === "object" && "compactSummary" in output
      ? output.compactSummary
      : undefined
  const metadataSummary = result?.metadata.compactSummary ?? call.metadata.compactSummary
  if (
    [summary, metadataSummary].some(
      (value) => typeof value === "string" && /; (?:entries=|0 entries)/.test(value)
    )
  )
    return null
  const text = toolOutputText(output)
  if (text && /(?:^\(empty directory\)$|\(Showing entries \d+-\d+ of \d+\.)/m.test(text))
    return null
  const offset = input?.offset
  return {
    path,
    line:
      typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0 ? offset : undefined,
  }
}
