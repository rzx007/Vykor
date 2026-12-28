// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("../browser-tool", () => ({
  BrowserTool: (props: { tab: { id: string }; active: boolean; visible: boolean; onUpdate(patch: object): void }) => (
    <div data-page={props.tab.id} data-visible={String(props.visible)}>
      <button onClick={() => props.onUpdate({ title: "后台标题" })}>update</button>
    </div>
  ),
}))

import { useBrowserPageStore } from "@renderer/stores/browser-pages"
import { BrowserPageLayer, BrowserPageSlot, useRetainBrowserPages } from "../browser-page-layer"

const tab = (id: string) => ({ id, title: id, url: `https://${id}.test/`, input: "", loading: false, canGoBack: false, canGoForward: false })
const saved = vi.fn()
const idle = () => false

function Panel({ scope, ids, busy = idle }: { scope: string; ids: string[]; busy?: (scopeId: string) => boolean }) {
  useRetainBrowserPages(scope, ids, busy)
  return <>{ids.map(id => (
    <BrowserPageSlot key={id} scopeId={scope} tab={tab(id)} active visible agentOperating={false}
      onUpdate={() => {}} onDetachedUpdate={patch => saved(scope, id, patch)} />
  ))}</>
}

let element: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  element = document.createElement("div")
  document.body.append(element)
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => root.unmount())
  element.remove()
  useBrowserPageStore.getState().clear()
  saved.mockClear()
  vi.unstubAllGlobals()
})

const show = (scope: string, ids: string[], busy?: (scopeId: string) => boolean) => act(async () => root.render(
  <>
    <Panel key={scope} scope={scope} ids={ids} busy={busy} />
    <BrowserPageLayer />
  </>,
))
const page = (id: string) => element.querySelector<HTMLElement>(`[data-page="${id}"]`)

it("keeps the same page node, hidden, after switching to another conversation", async () => {
  await show("session:a", ["one"])
  const node = page("one")
  await show("session:b", ["two"])
  expect(page("one")).toBe(node)
  expect(node!.dataset.visible).toBe("false")
  expect(node!.parentElement!.style.opacity).toBe("0")
  expect(node!.parentElement!.style.pointerEvents).toBe("none")
  expect(node!.parentElement!.hasAttribute("inert")).toBe(true)
  await act(async () => node!.querySelector("button")!.click())
  expect(saved).toHaveBeenCalledWith("session:a", "one", { title: "后台标题" })
  await show("session:a", ["one"])
  expect(page("one")).toBe(node)
  expect(node!.dataset.visible).toBe("true")
})

it("removes a page only when its tab is closed or its conversation is deleted", async () => {
  await show("session:a", ["one", "two"])
  await show("session:a", ["two"])
  expect(page("one")).toBeNull()
  await show("session:b", [])
  expect(page("two")).not.toBeNull()
  await act(async () => useBrowserPageStore.getState().removeScope("session:a"))
  expect(page("two")).toBeNull()
})

it("keeps six background pages and never drops one whose conversation is working", async () => {
  const busy = (scopeId: string) => scopeId === "session:0"
  for (let index = 0; index < 9; index++) await show(`session:${index}`, [`page-${index}`], busy)
  // page-8 在前台；后台 0..7 共 8 个，保留正在工作的 0 和最近用过的 5 个。
  expect([...element.querySelectorAll<HTMLElement>("[data-page]")].map(node => node.dataset.page))
    .toEqual(["page-0", "page-3", "page-4", "page-5", "page-6", "page-7", "page-8"])
})

it("keeps the last size, invisible, while the panel is collapsed", async () => {
  let width = 500
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ left: 10, top: 20, width, height: 600 }) as DOMRect)
  let frame: FrameRequestCallback = () => {}
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1 })
  await show("session:a", ["one"])
  const holder = page("one")!.parentElement!
  expect(holder.style).toMatchObject({ left: "10px", top: "20px", width: "500px" })
  expect(holder.style.opacity).toBe("")
  width = 0
  await act(async () => frame(0))
  expect(holder.style).toMatchObject({ width: "500px", height: "600px", opacity: "0", pointerEvents: "none" })
  vi.restoreAllMocks()
})

it("does not take the size of a collapsed or hidden panel", async () => {
  let width = 500
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ left: 0, top: 0, width, height: 600 }) as DOMRect)
  let frame: FrameRequestCallback = () => {}
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1 })
  const render = (visible: boolean) => act(async () => root.render(
    <>
      <BrowserPageSlot scopeId="session:a" tab={tab("one")} active visible={visible} agentOperating={false}
        onUpdate={() => {}} onDetachedUpdate={() => {}} />
      <BrowserPageLayer />
    </>,
  ))
  await render(true)
  width = 320
  await render(false)
  await act(async () => frame(0))
  expect(page("one")!.parentElement!.style).toMatchObject({ width: "500px", opacity: "0" })
  vi.restoreAllMocks()
})

it("closes the page of an unsent draft when the user leaves it", async () => {
  await show("draft:p1", ["one"])
  await show("session:b", ["two"])
  expect(page("one")).toBeNull()
})
