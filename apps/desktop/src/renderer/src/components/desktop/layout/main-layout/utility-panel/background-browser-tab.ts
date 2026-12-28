import { useBrowserPageStore } from "@renderer/stores/browser-pages"
import { defaultUtilityPanelRuntimeState } from "./use-utility-panel-runtime"
import {
  patchUtilityPanelBrowserTab,
  readUtilityPanelRuntimeState,
  writeUtilityPanelRuntimeState,
} from "./utility-panel-repository"
import { createBrowserTab, utilityPanelScopeId } from "./utility-panel-state"

/**
 * Agent 在不是眼前的对话里开网页：面板没有挂载，直接记下标签并在常驻层建好隐藏网页。
 * 网页就绪后按所属对话向主进程登记和选定。
 */
export function openBackgroundBrowserTab(sessionId: string): void {
  const scopeId = utilityPanelScopeId(sessionId, null)
  const state = readUtilityPanelRuntimeState(scopeId) ?? defaultUtilityPanelRuntimeState()
  const existing = state.browserTabs.find((tab) => tab.id === state.activeTabId) ?? state.browserTabs.at(-1)
  const tab = existing ?? createBrowserTab(`browser-tab-${crypto.randomUUID()}`)
  writeUtilityPanelRuntimeState(scopeId, {
    ...state,
    activeTabId: tab.id,
    ...(existing ? {} : {
      tabs: [...state.tabs, { id: tab.id, tool: "browser" as const, title: tab.title }],
      browserTabs: [...state.browserTabs, tab],
    }),
  })
  const patch = (next: Partial<typeof tab>) => patchUtilityPanelBrowserTab(scopeId, tab.id, next)
  useBrowserPageStore.getState().show({
    scopeId, tab, active: true, visible: false, agentOperating: false, anchor: null,
    handlers: { current: { onUpdate: patch, onDetachedUpdate: patch } },
  })
}
