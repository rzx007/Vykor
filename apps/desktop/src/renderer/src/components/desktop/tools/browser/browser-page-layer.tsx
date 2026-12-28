import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { useBrowserPageStore, type BrowserPage } from "@renderer/stores/browser-pages"
import { NEW_CONVERSATION_SCOPE } from "@renderer/stores/desktop-session/composer-draft-state"
import { BrowserTool, type BrowserToolTab } from "./browser-tool"

type BrowserPageSlotProps = {
  scopeId: string
  tab: BrowserToolTab
  active: boolean
  visible: boolean
  agentOperating: boolean
  onUpdate(patch: Partial<BrowserToolTab>): void
  /** 面板已经换到别的对话时，网页的标题和地址仍要记回原对话。 */
  onDetachedUpdate(patch: Partial<BrowserToolTab>): void
}

/** 右栏里的占位框；网页本身由常驻层持有。 */
export function BrowserPageSlot({ scopeId, tab, active, visible, agentOperating, onUpdate, onDetachedUpdate }: BrowserPageSlotProps) {
  const anchor = useRef<HTMLDivElement>(null)
  const handlers = useRef({ onUpdate, onDetachedUpdate })
  handlers.current = { onUpdate, onDetachedUpdate }
  useLayoutEffect(() => {
    useBrowserPageStore.getState().show({ scopeId, tab, active, visible, agentOperating, anchor: anchor.current, handlers })
  })
  useLayoutEffect(() => () => useBrowserPageStore.getState().detach(scopeId, tab.id), [scopeId, tab.id])
  return <div ref={anchor} aria-hidden className="pointer-events-none absolute inset-0" />
}

/** 面板按当前标签列表回收网页：关掉的立即移除，后台网页超过上限时回收最久没用的。 */
export function useRetainBrowserPages(
  scopeId: string,
  tabIds: readonly string[],
  busy: (scopeId: string) => boolean,
): void {
  useLayoutEffect(() => {
    useBrowserPageStore.getState().retain(scopeId, tabIds, busy)
  })
}

type Rect = { left: number; top: number; width: number; height: number }

function LayerPage({ page }: { page: BrowserPage }) {
  const [rect, setRect] = useState<Rect | null>(null)
  // 看不见的网页不能缩小，否则 Agent 点不到：保持最后一次的尺寸，留在窗口内并透明。
  const [size, setSize] = useState({ width: 800, height: 600 })
  useLayoutEffect(() => {
    const anchor = page.visible ? page.anchor : null
    let frame = 0
    let cancelled = false
    const measure = () => {
      if (cancelled) return
      const box = anchor?.isConnected ? anchor.getBoundingClientRect() : null
      if (box && box.width > 1 && box.height > 1) {
        const { left, top, width, height } = box
        setSize((old) => old.width === width && old.height === height ? old : { width, height })
        setRect((old) => old && old.left === left && old.top === top && old.width === width && old.height === height
          ? old : { left, top, width, height })
      } else {
        setRect(null)
      }
      if (anchor) frame = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [page.anchor, page.visible])

  const shown = page.visible && rect
  return (
    <div
      data-browser-page
      className="z-10"
      aria-hidden={!shown}
      inert={!shown}
      style={shown
        ? { position: "fixed", ...rect }
        : { position: "fixed", right: 0, bottom: 0, ...size, opacity: 0, pointerEvents: "none" }}
    >
      <BrowserTool
        tab={page.tab}
        composerScope={page.scopeId.startsWith("session:") ? page.scopeId : NEW_CONVERSATION_SCOPE}
        active={page.active}
        visible={page.visible}
        agentOperating={page.agentOperating}
        onUpdate={(patch) => {
          useBrowserPageStore.getState().update(page.key, patch)
          const current = useBrowserPageStore.getState().pages[page.key]
          if (!current) return
          if (current.anchor) current.handlers.current.onUpdate(patch)
          else current.handlers.current.onDetachedUpdate(patch)
        }}
      />
    </div>
  )
}

let layers = 0

/** 放在对话工作区外层：切换对话只移除占位框，网页节点保持不动。 */
export function BrowserPageLayer() {
  const pages = useBrowserPageStore((state) => state.pages)
  useEffect(() => {
    layers++
    return () => {
      layers--
      queueMicrotask(() => { if (!layers) useBrowserPageStore.getState().clear() })
    }
  }, [])
  return <>{Object.values(pages).map((page) => <LayerPage key={page.key} page={page} />)}</>
}
