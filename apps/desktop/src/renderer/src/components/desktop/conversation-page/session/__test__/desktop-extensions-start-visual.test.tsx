// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  ExtensionContext,
  type ExtensionHost,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import type {
  DesktopExtensionEntry,
  DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { StartVisual } from "../start-visual"

vi.mock("@renderer/components/desktop/shared/aora-bot/aora-avatar", () => ({
  AoraAvatar: () => <span data-builtin />,
}))
vi.mock("@renderer/components/desktop/shell/desktop-extensions/frame", () => ({
  ExtensionFrame: () => <iframe title="沙箱页面" />,
}))
const key = { sourceKey: "test", pluginId: "animals", id: "fox" }
let changeVisibility: (value: { isIntersecting: boolean }[]) => void
let entry: DesktopExtensionEntry
let host: ExtensionHost
let snapshot: DesktopExtensionSnapshot
const container = document.createElement("div")
let root: ReturnType<typeof createRoot>
let image: ReturnType<typeof vi.fn>
const render = async () => {
  await act(async () =>
    root.render(
      <ExtensionContext.Provider value={{ ...host }}>
        <StartVisual name="stable" />
      </ExtensionContext.Provider>
    )
  )
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: typeof changeVisibility) {
        changeVisibility = cb
      }
      observe() {}
      disconnect() {}
    }
  )
  image = vi.fn().mockResolvedValue("data:image/png;base64,AA==")
  vi.stubGlobal("desktop", { desktopExtensions: { image } })
  entry = {
    ...key,
    title: "狐狸",
    placement: "start.visual",
    scope: "user",
    version: "1",
    packageDigest: "xyz",
    approvedCapabilities: ["desktop:render"],
    requiredCapabilities: ["desktop:render"],
    html: { resourceId: "html", mimeType: "text/html", sha256: "abc" },
  }
  snapshot = {
    connectionGeneration: 1,
    sourceKey: "test",
    online: true,
    revision: 1,
    entries: [entry],
    settingsByPlugin: {},
    localAssets: [],
    reloadRequiredBindings: [],
    prefs: { startVisual: key, theme: null, brand: null, floating: {} },
  }
  host = {
    refreshCatalog: vi.fn(),
    catalogError: false,
    snapshot,
    windowVisible: true,
    context: { page: "start", theme: "light", reducedMotion: false },
    open: vi.fn(),
    close: vi.fn(),
    importVisual: vi.fn(),
    save: vi.fn(),
  }
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it("mounts HTML only when visible and releases for reduced motion, hidden window, selection and revoked installation", async () => {
  await render()
  expect(container.querySelector("iframe")).toBeNull()
  await act(async () => changeVisibility([{ isIntersecting: true }]))
  expect(container.querySelector("iframe")).not.toBeNull()
  host.windowVisible = false
  await render()
  expect(container.querySelector("iframe")).toBeNull()
  host.windowVisible = true
  host.context.reducedMotion = true
  await render()
  expect(container.querySelector("[data-builtin]")).not.toBeNull()
  snapshot.entries = []
  await render()
  expect(container.querySelector("[data-builtin]")).not.toBeNull()
  snapshot.prefs.startVisual = "hidden"
  await render()
  expect(container.childElementCount).toBe(0)
})

it("asks for the static first frame of a plugin image with no declared cover and falls back when it is lost", async () => {
  delete entry.html
  entry.image = { resourceId: "png", mimeType: "image/png", sha256: "123" }
  host.context.reducedMotion = true
  await render()
  await act(async () => changeVisibility([{ isIntersecting: true }]))
  expect(image).toHaveBeenCalledWith({ key, kind: "cover" })
  expect(container.querySelector("img")?.alt).toBe("狐狸")
  await act(async () => container.querySelector("img")?.dispatchEvent(new Event("error")))
  expect(container.querySelector("[data-builtin]")).not.toBeNull()
})
