// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { ReasoningVisibilityControl } from "../../settings-content"

vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  useSidebarConnection: () => connection,
}))

let container: HTMLDivElement
let root: Root
const snapshot = vi.fn(async () => ({ showReasoning: true }))
const updateReasoningVisibility = vi.fn(async ({ showReasoning }: { showReasoning: boolean }) => ({ showReasoning }))
let controller: AbortController
let connection: { signal: AbortSignal; platform: { system: { preferences: typeof snapshot; updatePreferences: typeof updateReasoningVisibility } } }

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  controller = new AbortController()
  connection = { signal: controller.signal, platform: { system: { preferences: snapshot, updatePreferences: updateReasoningVisibility } } }
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

it("loads the reasoning setting and saves a switch change", async () => {
  act(() => root.render(<ReasoningVisibilityControl />))
  await act(async () => undefined)
  const control = container.querySelector('[role="switch"]') as HTMLButtonElement
  expect(control.getAttribute("aria-checked")).toBe("true")
  await act(async () => control.click())
  expect(updateReasoningVisibility).toHaveBeenCalledWith({ showReasoning: false }, { signal: controller.signal })
  expect(control.getAttribute("aria-checked")).toBe("false")
})

it("ignores a late preference from the revoked connection", async () => {
  const old = Promise.withResolvers<{ showReasoning: boolean }>()
  snapshot.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ showReasoning: false })
  await act(async () => root.render(<ReasoningVisibilityControl />))
  await act(async () => {
    controller.abort()
    connection = { ...connection, signal: new AbortController().signal }
    root.render(<ReasoningVisibilityControl />)
  })
  await act(async () => old.resolve({ showReasoning: true }))
  expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false")
})
