import type { BrowserAnnotationRecord } from "./browser-annotation"

const contextStart = "\n\n<browser_annotations>\n"
const contextEnd = "\n</browser_annotations>"

export type BrowserAnnotationContextRecord = Pick<
  BrowserAnnotationRecord,
  "target" | "selector" | "comment"
> &
  Partial<Pick<BrowserAnnotationRecord, "id" | "pageUrl" | "tagName">>

export interface BrowserAnnotationContext {
  text: string
  url: string
  annotations: BrowserAnnotationContextRecord[]
}

function isAnnotationRecord(value: unknown): value is BrowserAnnotationContextRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    ["target", "selector", "comment"].every((key) => typeof record[key] === "string") &&
    ["id", "pageUrl", "tagName"].every(
      (key) => record[key] === undefined || typeof record[key] === "string"
    )
  )
}

export function readBrowserAnnotationContext(text: string): BrowserAnnotationContext | null {
  if (!text.endsWith(contextEnd)) return null
  const start = text.lastIndexOf(contextStart)
  if (start < 0) return null
  try {
    const data: unknown = JSON.parse(text.slice(start + contextStart.length, -contextEnd.length))
    if (
      !data ||
      typeof data !== "object" ||
      !("url" in data) ||
      typeof data.url !== "string" ||
      !("annotations" in data) ||
      !Array.isArray(data.annotations) ||
      !data.annotations.every(isAnnotationRecord)
    )
      return null
    return { text: text.slice(0, start), url: data.url, annotations: data.annotations }
  } catch {
    return null
  }
}
