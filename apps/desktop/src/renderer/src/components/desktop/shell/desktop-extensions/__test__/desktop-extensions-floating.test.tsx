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
import { StartVisual } from "@renderer/components/desktop/conversation-page/session/start-visual"
import { BrandLabel, selectedBrand } from "@renderer/components/appearance/appearance-brand"
import { readStartupAppearance, saveStartupAppearance } from "@renderer/components/appearance/startup-appearance"
import { useDesktopExtensions } from "../context"
import { catalogFixture } from "./catalog-fixture"

const setTheme = vi.hoisted(() => vi.fn())
const getAppearance = vi.hoisted(() => vi.fn())
const scopedConnection = vi.hoisted(() => vi.fn())
vi.mock("@renderer/stores/desktop-session/sidebar-query", async importOriginal => ({
  ...await importOriginal<typeof import("@renderer/stores/desktop-session/sidebar-query")>(),
  useSidebarConnection: scopedConnection,
}))
vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({
    preferences: getAppearance(),
    resolvedTheme: "light",
    resolvedReducedMotion: false,
    setExtensionTheme: setTheme,
  }),
}))
vi.mock("../frame", () => ({
  ExtensionFrame: ({ entry }: { entry: DesktopExtensionEntry }) => <iframe title={entry.title} />,
}))
vi.mock("@renderer/components/desktop/shared/aora-bot/aora-avatar", () => ({
  AoraAvatar: () => <span>默认形象</span>,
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
function SidebarBrand() {
  const host = useDesktopExtensions()
  return <BrandLabel brand={selectedBrand(host?.appearanceSnapshot)} preview={host?.startupAppearance?.brand} />
}

const container = document.createElement("div")
let root: ReturnType<typeof createRoot>
const render = async (path: string) => {
  await act(async () =>
    root.render(
      <DesktopExtensionsProvider pathname={path} onOpenWorkbench={vi.fn()}>
        <PluginDisplayLocations pluginId="clock" />
        <SidebarBrand />
        <StartVisual name="桌面" />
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
  localStorage.clear()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  getAppearance.mockReset()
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

it("shows only the saved artwork while the scoped catalog is pending and clears it when the plugin is missing", async () => {
  const theme = { sourceKey: "source", pluginId: "studio", id: "theme", placement: "appearance.theme" } as const
  const visualKey = { sourceKey: "source", pluginId: "studio", id: "visual" }
  const brandKey = { sourceKey: "source", pluginId: "studio", id: "brand" }
  const url = "data:image/png;base64,AA=="
  const image = vi.fn()
  getAppearance.mockReturnValue({ palettePreset: theme })
  scopedConnection.mockReturnValue(undefined)
  snapshot = {
    ...snapshot,
    entries: [],
    prefs: { ...snapshot.prefs, brand: brandKey, startVisual: visualKey },
  }
  saveStartupAppearance({
    sourceKey: "source",
    theme,
    brand: { name: "狐狸工作室", image: { key: "brand", url } },
    visual: { alt: "狐狸", image: { key: "visual", url } },
  })
  Object.assign(window.desktop, { startupAppearanceSourceKey: "source" })
  Object.assign(window.desktop.desktopExtensions, { image })
  await render("/")
  expect(container.textContent).toContain("狐狸工作室")
  expect(container.querySelector('img[alt="狐狸"]')?.getAttribute("src")).toBe(url)
  expect(container.querySelector("iframe")).toBeNull()
  expect(image).not.toHaveBeenCalled()
  expect(setTheme).toHaveBeenLastCalledWith(theme)

  scopedConnection.mockReturnValue(scopedCatalog.connection)
  await render("/")
  expect(container.textContent).toContain("Vykor")
  expect(container.textContent).toContain("默认形象")
  expect(container.querySelector('img[alt="狐狸"]')).toBeNull()
  expect(setTheme).toHaveBeenLastCalledWith(null)
  expect(readStartupAppearance()).toEqual({ sourceKey: "source" })
})

it("records a static preview of an approved brand once and keeps it across a catalog refresh", async () => {
  const brand = {
    ...entry,
    pluginId: "studio",
    placement: "shell.brand",
    name: "狐狸工作室",
    image: { resourceId: "icon", mimeType: "image/png", sha256: "icon-digest" },
  } as const
  const thumbnail = "data:image/png;base64,AA=="
  const image = vi.fn().mockResolvedValue(thumbnail)
  const draw = vi.fn()
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 256, height: 256, close: vi.fn() }))
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
  const png = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(thumbnail)
  Object.assign(window.desktop, { startupAppearanceSourceKey: "source" })
  Object.assign(window.desktop.desktopExtensions, { image })
  snapshot = { ...snapshot, entries: [brand], prefs: { ...snapshot.prefs, brand } }
  try {
    await render("/")
    expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 128, 128)
    expect(readStartupAppearance()?.brand).toMatchObject({ name: "狐狸工作室", image: { url: thumbnail } })
    const calls = image.mock.calls.length
    await act(async () => {
      snapshot = { ...snapshot, revision: snapshot.revision + 1 }
      changed(desktopExtensionHostSnapshot(snapshot))
      scopedCatalog.publish()
    })
    expect(image).toHaveBeenCalledTimes(calls)
  } finally {
    canvas.mockRestore()
    png.mockRestore()
  }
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

it("removes unavailable contributions after Main rechecks a catalog with the same revision", async () => {
  await render("/")
  expect(container.querySelector('[aria-label="打开浮窗 计时器"]')).not.toBeNull()

  const unavailable = { ...snapshot, entries: [], catalogEpoch: 1 }
  await act(async () => {
    snapshot = unavailable
    changed(desktopExtensionHostSnapshot(unavailable))
  })

  expect(container.querySelector('[aria-label="打开浮窗 计时器"]')).toBeNull()
  expect(container.querySelector('iframe[title="计时器"]')).toBeNull()
})

it("keeps the current theme and start page mounted while actions wait for a new catalog", async () => {
  const theme = { ...entry, pluginId: "style", id: "theme", placement: "appearance.theme", uiFont: "inter" } as const
  const visual = {
    ...entry,
    pluginId: "style",
    id: "visual",
    title: "起始图",
    placement: "start.visual",
    html: { mimeType: "text/html", resourceId: "visual:html", sha256: "visual-digest" },
  } as const
  getAppearance.mockReturnValue({ palettePreset: theme })
  snapshot = { ...snapshot, entries: [entry, theme, visual], prefs: { ...snapshot.prefs, startVisual: visual } }
  await render("/")
  const frame = container.querySelector('iframe[title="起始图"]')
  expect(frame).not.toBeNull()
  expect(setTheme).toHaveBeenLastCalledWith(expect.objectContaining({ id: "theme" }))

  const previous = snapshot
  await act(async () => {
    const refreshing = { ...snapshot, online: false, refreshing: true }
    changed(desktopExtensionHostSnapshot(refreshing))
  })
  expect(container.querySelector('iframe[title="起始图"]')).toBe(frame)
  expect(setTheme).toHaveBeenLastCalledWith(expect.objectContaining({ id: "theme" }))
  expect(container.querySelector('[aria-label="打开浮窗 计时器"]')).toBeNull()

  await act(async () => {
    snapshot = { ...previous, revision: previous.revision + 1, entries: [theme, visual] }
    changed(desktopExtensionHostSnapshot(snapshot))
    scopedCatalog.publish()
  })
  expect(container.querySelector('iframe[title="起始图"]')).toBe(frame)

  await act(async () => {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, entries: [] }
    changed(desktopExtensionHostSnapshot(snapshot))
    scopedCatalog.publish()
  })
  expect(container.querySelector('iframe[title="起始图"]')).toBeNull()
  expect(setTheme).toHaveBeenLastCalledWith(null)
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
