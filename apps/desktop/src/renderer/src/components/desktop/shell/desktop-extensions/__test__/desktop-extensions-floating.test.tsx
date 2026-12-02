// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  desktopExtensionKey,
  desktopExtensionHostSnapshot,
  type DesktopExtensionEntry,
  type DesktopExtensionHostSnapshot,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { DesktopExtensionsProvider } from "../provider"
import { clampRect } from "../floating-layer"
import { PluginDisplayLocations } from "@renderer/components/desktop/plugin-page/plugins/plugin-display-locations"
import { catalogFixture } from "./catalog-fixture"

const setTheme = vi.hoisted(() => vi.fn())
const scopedConnection = vi.hoisted(() => vi.fn())
vi.mock("@renderer/stores/desktop-session/sidebar-query", async importOriginal => ({
  ...await importOriginal<typeof import("@renderer/stores/desktop-session/sidebar-query")>(),
  useSidebarConnection: scopedConnection,
}))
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
let changed: (snapshot: DesktopExtensionHostSnapshot) => void
let scopedCatalog: ReturnType<typeof catalogFixture>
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

async function chooseWindowAction(label: string) {
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="计时器操作"]')!.click()
  )
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (el) => el.textContent === label
  )
  expect(item).toBeDefined()
  await act(async () => item!.click())
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  document.body.append(container)
  root = createRoot(container)
  snapshot = {
    readAccessId: "scoped-fixture",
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
  scopedCatalog = catalogFixture(() => snapshot, "scoped-fixture")
  scopedConnection.mockReturnValue(scopedCatalog.connection)
  save = vi.fn().mockImplementation(async ({ change }) => {
    snapshot = {
      ...snapshot,
      prefs: {
        ...snapshot.prefs,
        floating: { [key]: { ...snapshot.prefs.floating[key], ...change } },
      },
    }
    return desktopExtensionHostSnapshot(snapshot)
  })
  vi.stubGlobal("desktop", {
    desktopExtensions: {
      snapshot: async () => desktopExtensionHostSnapshot(snapshot),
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
  scopedCatalog.close()
  container.remove()
  vi.unstubAllGlobals()
})

it("restores the opted-in window, retains its document across routes and collapse, then removes it on revocation", async () => {
  await render("/")
  const frame = container.querySelector("iframe")
  expect(frame).not.toBeNull()
  await render("/settings/appearance")
  await chooseWindowAction("收起")
  expect(container.querySelector("iframe")).toBe(frame)
  expect(frame?.closest("[hidden]")).not.toBeNull()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="打开浮窗 计时器"]')!.click()
  )
  expect(container.querySelector("iframe")).toBe(frame)
  expect(frame?.closest("[hidden]")).toBeNull()
  snapshot = { ...snapshot, revision: 2, entries: [] }
  await act(async () => {
    changed(desktopExtensionHostSnapshot(snapshot))
    scopedCatalog.publish()
  })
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
  await chooseWindowAction("关闭")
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

it("saves keyboard movement and resizing from the host handle without reloading the plugin", async () => {
  snapshot.prefs.floating[key].rect = { x: 10, y: 20, width: 300, height: 160 }
  await render("/")
  const frame = container.querySelector("iframe")
  const handle = container.querySelector<HTMLButtonElement>('[aria-label="移动 计时器"]')!
  for (const altKey of [false, true]) {
    await act(async () => {
      handle.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", altKey, bubbles: true })
      )
    })
    expect(save.mock.lastCall?.[0].change.rect).toEqual({
      x: 18,
      y: 20,
      width: altKey ? 308 : 300,
      height: 160,
    })
  }
  expect(container.querySelector("iframe")).toBe(frame)
})

it("resizes from the corner and saves the resulting size on release", async () => {
  snapshot.prefs.floating[key].rect = { x: 10, y: 20, width: 300, height: 160 }
  await render("/")
  const grip = container.querySelector<HTMLElement>('[title="拖动调整大小"]')!
  const box = container.querySelector("section[aria-label='计时器']")!.parentElement!
  // jsdom has no layout. Let the library measure its own rendered dimensions.
  Object.defineProperties(box, {
    offsetWidth: { get: () => parseFloat(box.style.width) },
    offsetHeight: { get: () => parseFloat(box.style.height) },
  })
  Object.defineProperties(box.parentElement!, {
    offsetWidth: { value: 1024 },
    offsetHeight: { value: 768 },
  })
  const mouse = (type: string, x: number, y: number) =>
    new MouseEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      buttons: type === "mouseup" ? 0 : 1,
    })
  await act(async () => {
    grip.dispatchEvent(mouse("mousedown", 300, 160))
  })
  await act(async () => {
    window.dispatchEvent(mouse("mousemove", 340, 190))
  })
  expect(box.style.width).toBe("340px")
  expect(box.style.height).toBe("190px")
  await act(async () => {
    window.dispatchEvent(mouse("mouseup", 340, 190))
  })
  expect(save.mock.lastCall?.[0].change.rect).toMatchObject({ width: 340, height: 190 })
})
