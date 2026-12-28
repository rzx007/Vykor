// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useAgentBrowserTab } from "../browser-agent-activity"

it("keeps marking the tab the operation started on", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  let marked: string | undefined
  function Probe({ busy, tab }: { busy: boolean; tab?: string }) {
    marked = useAgentBrowserTab(busy, tab)
    return null
  }
  const root = createRoot(document.createElement("div"))
  const render = (busy: boolean, tab?: string) => act(async () => root.render(<Probe busy={busy} tab={tab} />))
  await render(true, "one")
  await render(true, "two")
  expect(marked).toBe("one")
  await render(false, "two")
  expect(marked).toBeUndefined()
  await render(true, "two")
  expect(marked).toBe("two")
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
