// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({ useSidebarConnection: () => connection }))
import { TaskLimitControl } from "../task-settings-controls"
let container: HTMLDivElement, root: Root
const limits = vi.fn(async () => ({ maxTurns: 50, maxTurnsEditable: true }))
const updateLimits = vi.fn(async (input: { maxTurns: number }) => ({
  maxTurns: input.maxTurns,
  maxTurnsEditable: true,
}))
const active = { signal: new AbortController().signal, platform: { system: { preferences: limits, updatePreferences: updateLimits } } }
let connection: typeof active | undefined
beforeEach(() => {
  connection = active
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  limits.mockReset().mockResolvedValue({ maxTurns: 50, maxTurnsEditable: true })
  updateLimits.mockClear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
it("disables editing until a Desktop daemon grant is available", async () => {
  connection = undefined
  await act(async () => root.render(<TaskLimitControl />))
  expect(container.querySelector<HTMLInputElement>("input")?.disabled).toBe(true)
})
it("saves the chosen limit with its original value", async () => {
  await act(async () => root.render(<TaskLimitControl />))
  const input = container.querySelector<HTMLInputElement>("input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "75")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "保存")!
      .click()
  )
  expect(updateLimits).toHaveBeenCalledWith({ maxTurns: 75, expectedMaxTurns: 50 }, { signal: active.signal })
})
it.each(["", "0"])("saves %j as unlimited", async (value) => {
  await act(async () => root.render(<TaskLimitControl />))
  const input = container.querySelector<HTMLInputElement>("input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => [...container.querySelectorAll("button")]
    .find((button) => button.textContent === "保存")!.click())
  expect(updateLimits).toHaveBeenCalledWith({ maxTurns: 0, expectedMaxTurns: 50 }, { signal: active.signal })
})
