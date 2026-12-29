import { LexicalComposer } from "@lexical/react/LexicalComposer"
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext"
import { ContentEditable } from "@lexical/react/LexicalContentEditable"
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary"
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin"
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin"
import { $getRoot, $getSelection, $isRangeSelection, $setSelection, type RangeSelection } from "lexical"
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react"

import { cn } from "@renderer/lib/utils"
import type { ComposerDocument } from "@renderer/stores/desktop-session/composer-document"
import type { ComposerPickerCommand, ComposerPickerItem } from "./composer-picker"
import type { ContextPickerItem } from "./context-picker"
import { ComposerClipboardPlugin } from "./composer-clipboard-plugin"
import { SyncDraftPlugin } from "./composer-lexical-document"
import { ComposerPickerPlugin } from "./composer-picker-plugin"
import { ComposerSubmitPlugin } from "./composer-submit-plugin"
import type { ComposerSkill } from "./composer-types"
import { ResourceMentionNode } from "./resource-mention-node"
import { SkillMentionNode } from "./skill-mention-node"
import { PluginMentionIcons, PluginMentionNode } from "./plugin-mention-node"
import { openComposerTextMenu } from "../shared/conversation-text-actions"

export type { ComposerSkill } from "./composer-types"
export { composerDocumentFromLexical, restoreComposerDocument } from "./composer-lexical-document"
export {
  executeComposerCommand,
  insertSkillMention,
  triggerFromEditorState,
} from "./composer-picker-plugin"

export function RichPromptInput({
  id,
  autoFocusEnd = false,
  restoreFocusRef,
  onRecall,
  value,
  rows,
  placeholder,
  disabled,
  skills = [],
  commands = [],
  className,
  onChange,
  onSubmit,
  onCommand = async () => undefined,
  onPasteFiles,
  onPasteTextAttachment,
  contextItems = [],
  contextPickerRequest = 0,
  contextPickerOpen = false,
  onContextAction,
  onContextPickerOpenChange,
}: {
  id: string
  autoFocusEnd?: boolean
  restoreFocusRef?: Ref<() => void>
  onRecall?: () => boolean
  value: ComposerDocument
  rows: number
  placeholder: string
  disabled: boolean
  skills?: readonly ComposerSkill[]
  commands?: readonly ComposerPickerItem[]
  className?: string
  onChange: (value: ComposerDocument) => void
  onSubmit: () => void
  onCommand?: (command: ComposerPickerCommand) => Promise<void>
  onPasteFiles?: (files: readonly File[]) => void
  onPasteTextAttachment?: (text: string) => void
  contextItems?: readonly ContextPickerItem[]
  contextPickerRequest?: number
  contextPickerOpen?: boolean
  onContextAction?: (item: ContextPickerItem) => void
  onContextPickerOpenChange?: (open: boolean) => void
}): React.JSX.Element {
  const [isComposing, setIsComposing] = useState(false)
  const [commandError, setCommandError] = useState<string | null>(null)
  const minHeight = "min(11rem, calc(" + Math.max(rows, 1) + "lh + 1.5rem))"
  const initialConfig = useMemo(
    () => ({
      namespace: `DesktopComposer:${id}`,
      theme: {
        paragraph: "m-0",
        text: {
          bold: "font-semibold",
          italic: "italic",
          underline: "underline",
          strikethrough: "line-through",
        },
      },
      onError(error: Error) {
        console.error(error)
      },
      nodes: [SkillMentionNode, ResourceMentionNode, PluginMentionNode],
    }),
    [id]
  )

  const pluginIcons = useMemo(() => new Map(contextItems.flatMap((item) =>
    item.action.kind === "plugin" && item.icon ? [[item.action.pluginId, item.icon] as const] : []
  )), [contextItems])

  return (
    <PluginMentionIcons.Provider value={pluginIcons}>
      <LexicalComposer key={id} initialConfig={initialConfig}>
        <ComposerEditablePlugin disabled={disabled} />
        <div
          className={cn("relative", disabled && "pointer-events-none opacity-60")}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
        >
          <RichTextPlugin
            contentEditable={
              <ContentEditable
                id={id}
                aria-label={autoFocusEnd ? placeholder : "输入对话内容"}
                onKeyDownCapture={(event) => {
                  if (event.key !== "ArrowUp" || event.defaultPrevented || !onRecall ||
                    event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.repeat ||
                    event.nativeEvent.isComposing || isComposing || event.keyCode === 229 ||
                    disabled || contextPickerOpen || value.items.length || event.currentTarget.textContent) return
                  if (onRecall()) {
                    event.preventDefault()
                    event.stopPropagation()
                  }
                }}
                data-prompt-input=""
                aria-multiline="true"
                onContextMenu={(event) => void openComposerTextMenu(event, disabled)}
                onCompositionStart={() => setIsComposing(true)}
                onCompositionEnd={() => setIsComposing(false)}
                className={cn(
                  "text-chat block max-h-44 min-h-18 w-full overflow-y-auto bg-transparent px-4 pt-3 break-words whitespace-pre-wrap text-foreground outline-none",
                  "**:text-inherit empty:before:content-none focus-visible:outline-none",
                  className
                )}
                style={{ minHeight }}
              />
            }
            placeholder={
              <RichPromptPlaceholder
                placeholder={placeholder}
                className={cn(className?.includes("pt-4") && "top-4")}
              />
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
          <HistoryPlugin />
          <ComposerClipboardPlugin
            onPasteFiles={onPasteFiles}
            onPasteTextAttachment={onPasteTextAttachment}
            skills={skills}
          />
          <SyncDraftPlugin value={value} onChange={onChange} />
          <ComposerFocus autoFocusEnd={autoFocusEnd} restoreFocusRef={restoreFocusRef} />
          <ComposerPickerPlugin
            disabled={disabled}
            skills={skills}
            commands={commands}
            contextItems={contextItems}
            contextPickerRequest={contextPickerRequest}
            contextPickerOpen={contextPickerOpen}
            onContextAction={onContextAction}
            onContextPickerOpenChange={onContextPickerOpenChange}
            onCommand={onCommand}
            onCommandError={setCommandError}
          />
          {!isComposing && !disabled ? <ComposerSubmitPlugin onSubmit={onSubmit} /> : null}
          {commandError ? (
            <p role="alert" className="px-4 text-sm text-destructive">
              {commandError}
            </p>
          ) : null}
        </div>
      </LexicalComposer>
    </PluginMentionIcons.Provider>
  )
}

function ComposerFocus({ autoFocusEnd, restoreFocusRef }: {
  autoFocusEnd: boolean
  restoreFocusRef?: Ref<() => void>
}): null {
  const [editor] = useLexicalComposerContext()
  const saved = useRef<RangeSelection | null>(null)
  useEffect(() => editor.registerUpdateListener(({ editorState }) => {
    editorState.read(() => {
      const selection = $getSelection()
      if ($isRangeSelection(selection)) saved.current = selection.clone()
    })
  }), [editor])

  useImperativeHandle(restoreFocusRef, () => () => {
    const element = editor.getRootElement()
    if (!element?.isConnected || !editor.isEditable() || element.closest("[inert], [hidden]")) return
    const selection = saved.current
    editor.focus(() => {
      if (selection) editor.update(() => $setSelection(selection.clone()))
    }, { defaultSelection: "rootEnd" })
  }, [editor])

  useEffect(() => {
    if (!autoFocusEnd) return
    const frame = requestAnimationFrame(() => {
      editor.focus(() => {
        editor.update(() => $getRoot().selectEnd())
        editor.getRootElement()?.scrollIntoView?.({ block: "nearest" })
      }, { defaultSelection: "rootEnd" })
    })
    return () => cancelAnimationFrame(frame)
  }, [editor, autoFocusEnd])
  return null
}

function ComposerEditablePlugin({ disabled }: { disabled: boolean }): null {
  const [editor] = useLexicalComposerContext()
  useEffect(() => editor.setEditable(!disabled), [disabled, editor])
  return null
}

function RichPromptPlaceholder({
  placeholder,
  className,
}: {
  placeholder: string
  className?: string
}): React.JSX.Element {
  return (
    <div
      className={cn(
        "text-chat pointer-events-none absolute top-3 left-4 text-placeholder/65",
        className
      )}
    >
      {placeholder}
    </div>
  )
}
