import { CirclePlus, Maximize2, MessageCircle, Minimize2, MousePointer2, PanelRightClose, X } from "lucide-react"
import { useLayoutEffect, useRef, useSyncExternalStore } from "react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@renderer/components/ui/dropdown-menu"

import {
  getShortcut,
  getShortcutRevision,
  shortcutLabel,
  subscribeShortcutChanges,
  type DesktopShortcutId,
} from "../../../shell/desktop-shortcuts"
import type { BrowserToolTab } from "@renderer/components/desktop/tools/browser/browser-tool"
import { Button } from "@renderer/components/ui/button"
import { ButtonGroup } from "@renderer/components/ui/button-group"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@renderer/components/ui/context-menu"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@renderer/components/ui/item"
import { Kbd } from "@renderer/components/ui/kbd"
import { cn } from "@renderer/lib/utils"
import { utilityToolMeta, type UtilityTab, type UtilityTool } from "./utility-panel-tabs"
import { useCodePreviewDrafts } from "@renderer/components/desktop/tools/editor/code-preview-drafts"
import { TreeFileIcon } from "@renderer/components/desktop/tools/files/tree-file-icon"

function ToolShortcut({ id }: { id: DesktopShortcutId }): React.JSX.Element | null {
  useSyncExternalStore(subscribeShortcutChanges, getShortcutRevision)
  if (!getShortcut(id).bindings.length) return null
  return (
    <Kbd className="text-ui-caption ml-auto bg-code text-muted-foreground">
      {shortcutLabel(id, navigator.platform.toLowerCase().includes("mac"))}
    </Kbd>
  )
}

type UtilityPanelTabStripProps = {
  extensions?: ExtensionToolOption[]
  scopeId: string
  tabs: UtilityTab[]
  browserTabs: BrowserToolTab[]
  agentTabId?: string
  activeTab?: UtilityTab
  availableTools: UtilityTool[]
  maximized: boolean
  conversationTitle?: string
  conversationSelected?: boolean
  onConversation?: () => void
  onAdd: (tool: UtilityTool) => void
  onSelect: (tab: UtilityTab) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (tab: UtilityTab) => void
  onCloseTabsToRight: (tab: UtilityTab) => void
  onToggleMaximized: () => void
  onClosePanel: () => void
}

export function UtilityPanelTabStrip({
  extensions = [],
  scopeId,
  tabs,
  browserTabs,
  agentTabId,
  activeTab,
  availableTools,
  maximized,
  conversationTitle,
  conversationSelected,
  onConversation,
  onAdd,
  onSelect,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onToggleMaximized,
  onClosePanel,
}: UtilityPanelTabStripProps): React.JSX.Element {
  const header = useRef<HTMLElement>(null)
  const selectedId = conversationSelected ? null : activeTab?.id
  useLayoutEffect(() => {
    const selected = header.current?.querySelector<HTMLElement>('[data-tab][aria-pressed="true"]')
    selected?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [selectedId, maximized])

  return (
    <header
      ref={header}
      className="flex h-14 shrink-0 items-center gap-1.5 bg-conversation px-3"
      onKeyDown={(event) => {
        if (!(event.target instanceof Element) || !event.target.matches("[data-tab]")) return
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-tab]")
        )
        const index = buttons.findIndex((button) => button === event.target)
        const next = {
          ArrowLeft: (index + buttons.length - 1) % buttons.length,
          ArrowRight: (index + 1) % buttons.length,
          Home: 0,
          End: buttons.length - 1,
        }[event.key]
        if (next === undefined) return
        event.preventDefault()
        buttons[next].focus()
        buttons[next].click()
      }}
    >
      {maximized && (
        <Button
          type="button"
          data-tab
          variant="ghost"
          aria-pressed={!!conversationSelected}
          title={conversationTitle || "当前对话"}
          aria-label={"当前对话 " + (conversationTitle || "新对话")}
          onClick={onConversation}
          className="h-8 max-w-[28%] min-w-0 shrink-0 gap-2 rounded-xl px-2.5 font-normal text-ui-muted aria-pressed:bg-muted aria-pressed:text-foreground"
        >
          <MessageCircle className="size-4 shrink-0" />
          <span className="truncate">当前对话</span>
        </Button>
      )}
      <div
        className="utility-tab-strip flex min-w-0 flex-1 items-center overflow-x-auto overscroll-x-contain p-0.5"
        onWheel={(event) => {
          const strip = event.currentTarget
          if (!event.deltaX && !event.ctrlKey && strip.scrollWidth > strip.clientWidth) {
            strip.scrollLeft += event.deltaY
          }
        }}
      >
        {tabs.map((tab, index) => (
          <UtilityTabButton
            key={tab.id}
            tab={tab}
            scopeId={scopeId}
            active={tab.id === selectedId}
            agentOperating={tab.id === agentTabId}
            loading={browserTabs.find((item) => item.id === tab.id)?.loading}
            showSeparator={index < tabs.length - 1}
            tabCount={tabs.length}
            rightCount={tabs.length - index - 1}
            onSelect={() => onSelect(tab)}
            onClose={() => onCloseTab(tab.id)}
            onCloseOthers={() => onCloseOtherTabs(tab)}
            onCloseRight={() => onCloseTabsToRight(tab)}
          />
        ))}
      </div>
      {(tabs.length > 0 || maximized) && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button type="button" variant="ghost" size="icon-sm" shape="circle" />}
            title="新建工具标签"
            aria-label="新建工具标签"
            className="text-muted-foreground"
          >
            <CirclePlus />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            {availableTools.map((tool) => {
              const { icon: Icon, label, shortcut } = utilityToolMeta[tool]
              return (
                <DropdownMenuItem
                  key={tool}
                  disabled={
                    !conversationSelected &&
                    tool !== "browser" &&
                    tool !== "terminal" &&
                    activeTab?.tool === tool
                  }
                  onClick={() => onAdd(tool)}
                >
                  <Icon />
                  <span>{label}</span>
                  {shortcut && <ToolShortcut id={shortcut} />}
                </DropdownMenuItem>
              )
            })}
            {extensions.map((option) => (
              <DropdownMenuItem key={option.id} onClick={option.open}>
                {option.title}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      <ButtonGroup variant="toolbar" aria-label="工具面板操作">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          shape="circle"
          title={maximized ? "恢复面板" : "最大化面板"}
          aria-label={maximized ? "恢复面板" : "最大化面板"}
          aria-pressed={maximized}
          onClick={onToggleMaximized}
          className="text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
        >
          {maximized ? <Minimize2 /> : <Maximize2 />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          shape="circle"
          title="关闭面板"
          aria-label="关闭面板"
          onClick={onClosePanel}
        >
          <PanelRightClose className="size-3.5" />
        </Button>
      </ButtonGroup>
    </header>
  )
}

export function EmptyUtilityPanelState({
  extensions = [],
  availableTools,
  onAdd,
}: {
  extensions?: ExtensionToolOption[]
  availableTools: UtilityTool[]
  onAdd: (tool: UtilityTool) => void
}): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 items-center justify-center px-8">
      <ItemGroup className="w-full max-w-130 gap-0!">
        <ExtensionOptions options={extensions} />
        {availableTools.map((tool) => {
          const { icon: Icon, shortcut } = utilityToolMeta[tool]
          return (
            <Item
              key={tool}
              size="sm"
              render={<button type="button" onClick={() => onAdd(tool)} />}
              className="h-10 cursor-pointer flex-nowrap bg-transparent text-left text-sidebar-foreground hover:bg-muted"
            >
              <ItemMedia variant="icon" className="size-4">
                <Icon strokeWidth={1.8} />
              </ItemMedia>
              <ItemContent>
                <ItemTitle className="text-ui-small font-normal">
                  {utilityToolMeta[tool].label}
                </ItemTitle>
              </ItemContent>
              <ItemActions className="min-w-28 justify-end">
                {shortcut && <ToolShortcut id={shortcut} />}
              </ItemActions>
            </Item>
          )
        })}
      </ItemGroup>
    </div>
  )
}

function UtilityTabButton({
  tab,
  scopeId,
  active,
  loading,
  agentOperating,
  showSeparator,
  tabCount,
  rightCount,
  onSelect,
  onClose,
  onCloseOthers,
  onCloseRight,
}: {
  tab: UtilityTab
  scopeId: string
  active: boolean
  loading?: boolean
  agentOperating: boolean
  showSeparator: boolean
  tabCount: number
  rightCount: number
  onSelect: () => void
  onClose: () => void
  onCloseOthers: () => void
  onCloseRight: () => void
}): React.JSX.Element {
  const Icon = utilityToolMeta[tab.tool].icon
  const TabIcon = tab.fileIcon ?? Icon
  const dirty = useCodePreviewDrafts((state) => {
    const draft = state.drafts[JSON.stringify([scopeId, tab.projectPath, tab.filePath])]
    return !!draft && draft.content !== draft.originalContent
  })

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault()
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return
          event.preventDefault()
          onClose()
        }}
        className={cn(
          "text-ui-small group relative flex h-8 max-w-42 min-w-28 flex-[1_1_10.5rem] items-center rounded-xl transition-colors",
          active
            ? "bg-muted text-ui-foreground"
            : "text-ui-muted hover:bg-muted/35 hover:text-ui-foreground",
          showSeparator &&
            "after:absolute after:top-2 after:-right-0.5 after:h-4 after:w-px after:bg-border/55"
        )}
      >
        <button
          type="button"
          data-tab
          aria-pressed={active}
          onClick={onSelect}
          className="flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-xl px-2.5 pr-1 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          title={tab.title}
        >
          {agentOperating ? (
            <MousePointer2 role="img" aria-label="Agent 正在操作" className="size-3.5 shrink-0 animate-pulse text-primary motion-reduce:animate-none" strokeWidth={1.75} />
          ) : tab.filePath ? (
            <TreeFileIcon path={tab.filePath} className="size-3.5 shrink-0" />
          ) : (
            <TabIcon
              className={cn("size-3.5 shrink-0", loading && "animate-pulse")}
              strokeWidth={1.75}
            />
          )}
          <span className="text-ui-small min-w-0 flex-1 truncate">{tab.title}</span>
        </button>
        <button
          type="button"
          aria-label="关闭标签"
          title="关闭标签"
          onClick={onClose}
          className={cn(
            "mr-1 grid size-6 shrink-0 place-items-center rounded-full text-ui-muted transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-background hover:text-ui-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(hover:none)]:opacity-100",
            active || dirty ? "opacity-75" : "opacity-0"
          )}
        >
          {dirty ? (
            <>
              <span
                className="size-1.5 rounded-full bg-current group-focus-within:hidden group-hover:hidden"
                aria-label="未保存"
              />
              <X className="hidden size-3.5 group-focus-within:block group-hover:block" />
            </>
          ) : (
            <X className="size-3.5" />
          )}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onClick={onClose}>关闭</ContextMenuItem>
        <ContextMenuItem disabled={tabCount <= 1} onClick={onCloseOthers}>
          关闭其他标签
        </ContextMenuItem>
        <ContextMenuItem disabled={rightCount === 0} onClick={onCloseRight}>
          关闭右侧标签
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

type ExtensionToolOption = { id: string; title: string; open: () => void }
function ExtensionOptions({ options }: { options: ExtensionToolOption[] }) {
  const Icon = utilityToolMeta["desktop-extension"].icon
  return options.map((option) => (
    <Button
      key={option.id}
      variant="ghost"
      className="h-10 w-full justify-start gap-2 px-2.5 font-normal"
      onClick={option.open}
    >
      <Icon />
      {option.title}
    </Button>
  ))
}
