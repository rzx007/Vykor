import { createContext } from "react"
import type { DesktopSessionPart, SessionUserInputItem } from "@shared/session-types"
import {
  composerDocument,
  type ComposerDocument,
} from "@renderer/stores/desktop-session/composer-document"
import { stripBrowserAnnotationContext } from "../../tools/browser/browser-annotation-context"
import { messageTextContent } from "../message/models/message-content"

// 由所属聊天提供，避免从归档、预览或另一个会话写入主输入框。
export const AppendPromptContext = createContext<((prompt: ComposerDocument) => void) | null>(null)

export function historicalPrompt(
  parts: DesktopSessionPart[],
  inputItems?: SessionUserInputItem[]
): ComposerDocument {
  const items = inputItems?.length
    ? inputItems
    : parts.flatMap((part) =>
        part.type === "text" && Array.isArray(part.metadata.items)
          ? (part.metadata.items as SessionUserInputItem[])
          : []
      )
  return composerDocument(
    stripBrowserAnnotationContext(
      items.length ? items : [{ type: "text", text: messageTextContent(parts) }]
    )
  )
}

export function appendPrompt(draft: ComposerDocument, prompt: ComposerDocument): ComposerDocument {
  const last = draft.items.at(-1)
  if (!prompt.items.length) return draft
  const separate = last && !(last.type === "text" && last.text.endsWith("\n"))
  return composerDocument([
    ...draft.items,
    ...(separate ? [{ type: "text" as const, text: "\n" }] : []),
    ...prompt.items,
  ])
}
