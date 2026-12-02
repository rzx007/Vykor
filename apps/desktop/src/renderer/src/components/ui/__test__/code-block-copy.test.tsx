// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CodeBlock } from "../code-block"

// Highlighting owns independent workers; these tests exercise the real block and copy button.
vi.mock("../code-highlighting-provider", () => ({
  CodeHighlightingProvider: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("../background-code", () => ({ BackgroundCode: () => null }))
let root: Root | undefined
let container: HTMLDivElement
let writeText: ReturnType<typeof vi.fn<(value: string) => Promise<void>>>
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers()
  writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(() => root?.unmount())
  container.remove()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
async function mountAndCopy() {
  await act(() => root!.render(<CodeBlock variant="conversation" code="const answer = 1" />))
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click()
  )
}
async function unmount() {
  await act(() => root!.unmount())
  root = undefined
}

it("clears the copied indicator timer when its block unmounts", async () => {
  await mountAndCopy()
  expect(writeText).toHaveBeenCalledExactlyOnceWith("const answer = 1")
  expect(container.textContent).toContain("Copied")
  expect(vi.getTimerCount()).toBe(1)
  await unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it("does not start a reset timer when the clipboard completes after unmount", async () => {
  const clipboard = Promise.withResolvers<void>()
  writeText.mockReturnValue(clipboard.promise)
  await mountAndCopy()
  expect(vi.getTimerCount()).toBe(0)
  await unmount()
  await act(async () => clipboard.resolve())
  expect(vi.getTimerCount()).toBe(0)
})
