import { expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  fromPartition: vi.fn(),
  clearStorageData: vi.fn(async () => {}),
  clearCache: vi.fn(async () => {}),
  clearAuthCache: vi.fn(async () => {}),
}))
vi.mock("electron", () => ({ session: { fromPartition: state.fromPartition } }))

import { clearBrowserData } from "../browser-data"

it("clears only the in-app browser's partition", async () => {
  state.fromPartition.mockReturnValue(state)
  await clearBrowserData()
  expect(state.fromPartition).toHaveBeenCalledExactlyOnceWith("persist:vykor-browser")
  expect(state.clearStorageData).toHaveBeenCalledOnce()
  expect(state.clearCache).toHaveBeenCalledOnce()
  expect(state.clearAuthCache).toHaveBeenCalledOnce()
})
