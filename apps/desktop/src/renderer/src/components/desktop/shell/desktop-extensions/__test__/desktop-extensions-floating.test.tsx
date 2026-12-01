// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { DesktopExtensionsProvider } from "../provider"
import { clampRect } from "../floating-layer"
import { PluginDisplayLocations } from "@renderer/components/desktop/plugin-page/plugins/plugin-display-locations"

const setTheme = vi.hoisted(() => vi.fn())
vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({
    resolvedTheme: "light",
    resolvedReducedMotion: false,
    setExtensionTheme: setTheme,
  }),
}))
vi.mock("../frame", () => ({
  ExtensionFrame: ({ entry }: { entry: DesktopExtensionEntry }) => <iframe title={entry.title} />,
}))

const entry: DesktopExtensionEntry = {
  sourceKey: "source",
  pluginId: "clock",
  id: "timer",
  title: "计时器",
  placement: "shell.floating",
  scope: "user",
  version: "1",
  packageDigest: "digest",
  requiredCapabilities: ["desktop:render"],
  approvedCapabilities: ["desktop:render"],
}
const key = desktopExtensionKey(entry)
let snapshot: DesktopExtensionSnapshot
let changed: (snapshot: DesktopExtensionSnapshot) => void
let save: ReturnType<typeof vi.fn>
const container = document.createElement("div")
let root: ReturnType<typeof createRoot>
const render = async (path: string) => {
  await act(async () =>
    root.render(
      <DesktopExtensionsProvider pathname={path} onOpenWorkbench={vi.fn()}>
        <PluginDisplayLocations pluginId="clock" />
      </DesktopExtensionsProvider>
    )
  )
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  root = createRoot(container)
  snapshot = {
    connectionGeneration: 1,
    sourceKey: entry.sourceKey,
    revision: 1,
    online: true,
    entries: [entry],
    settingsByPlugin: {},
    localAssets: [],
    reloadRequiredBindings: [],
    prefs: {
      startVisual: "builtin",
      brand: null,
      floating: { [key]: { open: true, restore: true } },
    },
  }
  save = vi.fn().mockImplementation(async ({ change }) => {
    snapshot = {
      ...snapshot,
      prefs: {
        ...snapshot.prefs,
        floating: { [key]: { ...snapshot.prefs.floating[key], ...change } },
      },
    }
    return snapshot
  })
  vi.stubGlobal("desktop", {
    desktopExtensions: {
      snapshot: async () => snapshot,
      onChanged: (callback: typeof changed) => {
        changed = callback
        return () => {}
      },
      savePreference: save,
    },
  })
})
afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it("restores the opted-in window, retains its document across routes and collapse, then removes it on revocation", async () => {
  await render("/")
  const frame = container.querySelector("iframe")
  expect(frame).not.toBeNull()
  await render("/settings/appearance")
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="收起 计时器"]')!.click()
  )
  expect(container.querySelector("iframe")).toBe(frame)
  expect(frame?.closest("[hidden]")).not.toBeNull()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="打开浮窗 计时器"]')!.click()
  )
  expect(container.querySelector("iframe")).toBe(frame)
  expect(frame?.closest("[hidden]")).toBeNull()
  snapshot = { ...snapshot, entries: [] }
  await act(async () => changed(snapshot))
  expect(container.querySelector("iframe")).toBeNull()
  expect(container.querySelector('[aria-label="打开浮窗 计时器"]')).toBeNull()
})

it("restores only open and opted-in entries, keeping an explicitly closed window closed", async () => {
  snapshot.prefs.floating[key] = { open: false, restore: true }
  await render("/")
  expect(container.querySelector("iframe")).toBeNull()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="打开浮窗 计时器"]')!.click()
  )
  expect(container.querySelector("iframe")).not.toBeNull()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="关闭 计时器"]')!.click()
  )
  expect(container.querySelector("iframe")).toBeNull()
  expect(save.mock.lastCall?.[0].change).toMatchObject({ kind: "floating", open: false })
})

it("fits the preferred rectangle into a smaller viewport without overwriting it", () => {
  const original = { x: 800, y: 600, width: 320, height: 240 }
  expect(clampRect(original, { width: 200, height: 100 })).toEqual({
    x: 0,
    y: 0,
    width: 200,
    height: 100,
  })
  expect(clampRect(original, { width: 1024, height: 800 })).toEqual({
    x: 704,
    y: 560,
    width: 320,
    height: 240,
  })
  expect(original.x).toBe(800)
})
