// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest"

import { useBrowserPageStore } from "@renderer/stores/browser-pages"
import { openBackgroundBrowserTab } from "../background-browser-tab"
import {
  readUtilityPanelRuntimeState,
  resetUtilityPanelRuntimeStatesForTests,
} from "../utility-panel-repository"

afterEach(() => {
  useBrowserPageStore.getState().clear()
  resetUtilityPanelRuntimeStatesForTests()
})

const pages = () => Object.values(useBrowserPageStore.getState().pages)

it("creates a hidden, selectable page for a conversation that never opened one", () => {
  openBackgroundBrowserTab("other")
  const state = readUtilityPanelRuntimeState("session:other")!
  const [tab] = state.browserTabs
  expect(state.tabs).toEqual([{ id: tab!.id, tool: "browser", title: "新标签页" }])
  expect(state.activeTabId).toBe(tab!.id)
  expect(pages()).toMatchObject([{ scopeId: "session:other", tab: { id: tab!.id }, active: true, visible: false, anchor: null }])
})

it("reuses the conversation's tab, including one whose page was reclaimed", () => {
  openBackgroundBrowserTab("other")
  const id = readUtilityPanelRuntimeState("session:other")!.browserTabs[0]!.id
  openBackgroundBrowserTab("other")
  useBrowserPageStore.getState().clear()
  openBackgroundBrowserTab("other")
  expect(readUtilityPanelRuntimeState("session:other")!.browserTabs.map((tab) => tab.id)).toEqual([id])
  expect(pages().map((page) => page.tab.id)).toEqual([id])
})

it("records the page's title and address on its own conversation", () => {
  openBackgroundBrowserTab("other")
  const [page] = pages()
  page!.handlers.current.onDetachedUpdate({ title: "标题", url: "https://a.test/" })
  const state = readUtilityPanelRuntimeState("session:other")!
  expect(state.browserTabs[0]).toMatchObject({ title: "标题", url: "https://a.test/" })
  expect(state.tabs[0]).toMatchObject({ title: "标题" })
})
