import { create } from "zustand"
import type { BrowserToolTab } from "@renderer/components/desktop/tools/browser/browser-tool"

/** 不在眼前的网页最多保留几个；每个网页是一个独立进程。 */
export const MAX_BACKGROUND_BROWSER_PAGES = 6

export type BrowserPageHandlers = {
  current: {
    onUpdate(patch: Partial<BrowserToolTab>): void
    onDetachedUpdate(patch: Partial<BrowserToolTab>): void
  }
}

export type BrowserPage = {
  key: string
  scopeId: string
  tab: BrowserToolTab
  active: boolean
  visible: boolean
  agentOperating: boolean
  /** 右栏里的占位框；面板不在时为 null，网页留在常驻层里。 */
  anchor: HTMLElement | null
  handlers: BrowserPageHandlers
  used: number
}

type BrowserPageProps = Omit<BrowserPage, "key" | "used">

type BrowserPagesState = {
  // 只按插入顺序追加和删除：网页节点一旦换位置就会重新加载。
  pages: Record<string, BrowserPage>
  show(props: BrowserPageProps): void
  detach(scopeId: string, tabId: string): void
  update(key: string, patch: Partial<BrowserToolTab>): void
  retain(scopeId: string, tabIds: readonly string[], busy: (scopeId: string) => boolean): void
  removeScope(scopeId: string): void
  clear(): void
}

let clock = 0
const pageKey = (scopeId: string, tabId: string) => `${scopeId}\n${tabId}`

export const useBrowserPageStore = create<BrowserPagesState>((set) => {
  const removeWhere = (match: (page: BrowserPage) => boolean) => set((state) => {
    const kept = Object.entries(state.pages).filter(([, page]) => !match(page))
    return kept.length === Object.keys(state.pages).length ? state : { pages: Object.fromEntries(kept) }
  })
  const patchPage = (key: string, patch: Partial<BrowserPage>) => set((state) => {
    const page = state.pages[key]
    return page ? { pages: { ...state.pages, [key]: { ...page, ...patch } } } : state
  })
  return {
    pages: {},
    show: (props) => set((state) => {
      const key = pageKey(props.scopeId, props.tab.id)
      const page = state.pages[key]
      if (page && (Object.keys(props) as Array<keyof BrowserPageProps>).every((name) => page[name] === props[name]))
        return state
      // 草稿变成正式对话时标签会换归属，旧网页按原做法丢弃后重建。
      const pages = Object.fromEntries(
        Object.entries(state.pages).filter(([other, item]) => other === key || item.tab.id !== props.tab.id)
      )
      pages[key] = { ...props, key, used: ++clock }
      return { pages }
    }),
    detach: (scopeId, tabId) =>
      patchPage(pageKey(scopeId, tabId), { anchor: null, visible: false, agentOperating: false, used: ++clock }),
    update: (key, patch) => set((state) => {
      const page = state.pages[key]
      return page ? { pages: { ...state.pages, [key]: { ...page, tab: { ...page.tab, ...patch } } } } : state
    }),
    retain: (scopeId, tabIds, busy) => {
      // 草稿页没有所属对话，切走后才加载完会被登记到别处，离开即关闭。
      removeWhere((page) => page.scopeId === scopeId
        ? !tabIds.includes(page.tab.id)
        : !page.anchor && !page.scopeId.startsWith("session:"))
      set((state) => {
        const background = Object.values(state.pages).filter((page) => !page.anchor)
        const excess = background.length - MAX_BACKGROUND_BROWSER_PAGES
        if (excess <= 0) return state
        const dropped = new Set(
          background.filter((page) => !busy(page.scopeId))
            .sort((a, b) => a.used - b.used)
            .slice(0, excess)
            .map((page) => page.key)
        )
        return { pages: Object.fromEntries(Object.entries(state.pages).filter(([key]) => !dropped.has(key))) }
      })
    },
    removeScope: (scopeId) => removeWhere((page) => page.scopeId === scopeId),
    clear: () => set({ pages: {} }),
  }
})
