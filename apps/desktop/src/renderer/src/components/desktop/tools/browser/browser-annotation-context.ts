import type { BrowserAnnotationRecord } from "@shared/browser-annotation"
import type { SessionUserInputItem } from "@shared/session-types"

export { readBrowserAnnotationContext, type BrowserAnnotationContext, type BrowserAnnotationContextRecord } from "@shared/browser-annotation-context"
import { readBrowserAnnotationContext } from "@shared/browser-annotation-context"

const contextStart = "\n\n<browser_annotations>\n"
const contextEnd = "\n</browser_annotations>"

export function formatBrowserAnnotationContext(
  records: readonly BrowserAnnotationRecord[]
): string | null {
  if (!records.length) return null
  const annotations = records.map(({ id, pageUrl, tagName, target, selector, comment }) => ({
    id,
    pageUrl,
    tagName,
    target,
    selector,
    comment,
  }))
  return (
    contextStart +
    JSON.stringify({ url: records[0]!.pageUrl, annotations }, null, 2).replaceAll("<", "\\u003c") +
    contextEnd
  )
}

function trailingBrowserAnnotationContext(item: SessionUserInputItem | undefined): string | null {
  if (item?.type !== "text") return null
  const context = readBrowserAnnotationContext(item.text)
  return context ? item.text.slice(context.text.length) : null
}

export function stripBrowserAnnotationContext(
  items: readonly SessionUserInputItem[],
  sourceItems?: readonly SessionUserInputItem[]
): SessionUserInputItem[] {
  const result = [...items]
  const sourceContext = trailingBrowserAnnotationContext(sourceItems?.at(-1))
  if (sourceContext) {
    for (let index = result.length - 1; index >= 0; index--) {
      const item = result[index]!
      if (item.type !== "text") continue
      const start = item.text.lastIndexOf(sourceContext)
      if (start < 0) continue
      const text = item.text.slice(0, start) + item.text.slice(start + sourceContext.length)
      if (text) result[index] = { ...item, text }
      else result.splice(index, 1)
      return result
    }
    return result
  }
  const last = result.at(-1)
  const context = trailingBrowserAnnotationContext(last)
  if (last?.type !== "text" || !context) return result
  const text = last.text.slice(0, -context.length)
  if (text) result[result.length - 1] = { ...last, text }
  else result.pop()
  return result
}
