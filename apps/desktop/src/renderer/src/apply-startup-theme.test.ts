// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  applyStartupTheme,
  applyWindowMaterialToRoot,
  writeWindowMaterialAttributes,
} from "./apply-startup-theme"
import { APPEARANCE_STORAGE_KEY } from "./components/appearance/appearance-preferences"
import { saveStartupAppearance } from "./components/appearance/startup-appearance"

function stubMatchMedia(prefersDark: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: prefersDark && query.includes("prefers-color-scheme: dark"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
      onchange: null,
    }),
  })
}

describe("applyStartupTheme", () => {
  afterEach(() => {
    localStorage.clear()
    document.documentElement.classList.remove("light", "dark")
    vi.unstubAllGlobals()
  })

  it("applies a stored dark theme before React mounts", () => {
    stubMatchMedia(false)
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, theme: "dark" }))

    applyStartupTheme()

    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.classList.contains("light")).toBe(false)
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#1A202A")
  })

  it("restores saved colors before React mounts without overriding the glass shell", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        theme: "dark",
        colors: { dark: { background: "#282A36", foreground: "#F8F8F2" } },
      })
    )
    const root = document.createElement("html")
    applyStartupTheme(root)
    expect(root.style.getPropertyValue("--background")).toBe("#282A36")
    expect(root.style.getPropertyValue("--foreground")).toBe("#F8F8F2")
    expect(root.style.getPropertyValue("--shell-solid")).toMatch(/^#[0-9A-F]{6}$/)
    expect(root.style.getPropertyValue("--shell")).toBe("")
    expect(root.style.getPropertyValue("--sidebar")).toBe("")
  })

  it("restores the selected plugin palette before React only for the current data source", () => {
    const preset = { sourceKey: "home", pluginId: "studio", id: "theme" }
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, theme: "dark", palettePreset: preset }))
    saveStartupAppearance({
      sourceKey: "home",
      theme: { ...preset, placement: "appearance.theme", colors: { dark: { background: "#302622" } } },
    })
    const desktop = { startupAppearanceSourceKey: "home" }
    vi.stubGlobal("desktop", desktop)
    const root = document.createElement("html")
    applyStartupTheme(root)
    expect(root.style.getPropertyValue("--background")).toBe("#302622")

    desktop.startupAppearanceSourceKey = "other"
    applyStartupTheme(root)
    expect(root.style.getPropertyValue("--background")).toBe("#1A202A")
  })

  it("restores glass strength before React mounts", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, '{"version":1,"glassStrength":80}')
    applyStartupTheme()
    expect(document.documentElement.style.getPropertyValue("--window-glass-strength")).toBe("80%")
  })

  it("applies a stored light theme even when the OS is dark", () => {
    stubMatchMedia(true)
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, theme: "light" }))

    applyStartupTheme()

    expect(document.documentElement.classList.contains("light")).toBe(true)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
  })

  it("follows the OS preference when the stored theme is system", () => {
    stubMatchMedia(true)
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, theme: "system" }))

    applyStartupTheme()

    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })
})

function setSnapshot(snapshot: unknown): void {
  ;(window as unknown as { desktop?: unknown }).desktop = { window: { material: snapshot } }
}

describe("applyWindowMaterialToRoot", () => {
  afterEach(() => {
    delete (window as unknown as { desktop?: unknown }).desktop
  })

  it("macOS 玻璃写 glass/translucent", () => {
    setSnapshot({
      preference: "glass",
      active: "glass",
      unavailableReason: null,
      shell: "translucent",
    })
    const root = document.createElement("html")

    applyWindowMaterialToRoot(root)

    expect(root.dataset.windowMaterial).toBe("glass")
    expect(root.dataset.windowShell).toBe("translucent")
  })

  it("Windows 玻璃写 glass/transparent", () => {
    setSnapshot({
      preference: "glass",
      active: "glass",
      unavailableReason: null,
      shell: "transparent",
    })
    const root = document.createElement("html")

    applyWindowMaterialToRoot(root)

    expect(root.dataset.windowMaterial).toBe("glass")
    expect(root.dataset.windowShell).toBe("transparent")
  })

  it("tags Windows separately so its tint does not affect Linux or macOS", () => {
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: { process: { platform: "win32" } },
    })
    const root = document.createElement("html")
    writeWindowMaterialAttributes(root, {
      preference: "glass",
      active: "glass",
      unavailableReason: null,
      shell: "transparent",
    })
    expect(root.dataset.windowPlatform).toBe("win32")
    delete (window as unknown as { electron?: unknown }).electron
    writeWindowMaterialAttributes(root, {
      preference: "glass",
      active: "glass",
      unavailableReason: null,
      shell: "translucent",
    })
    expect(root.dataset.windowPlatform).toBeUndefined()
  })

  it("不透明档写 opaque/solid", () => {
    setSnapshot({
      preference: "opaque",
      active: "opaque",
      unavailableReason: null,
      shell: "solid",
    })
    const root = document.createElement("html")

    applyWindowMaterialToRoot(root)

    expect(root.dataset.windowMaterial).toBe("opaque")
    expect(root.dataset.windowShell).toBe("solid")
  })

  it("快照缺失（宠物窗口）时不写任何属性", () => {
    setSnapshot(null)
    const root = document.createElement("html")

    applyWindowMaterialToRoot(root)

    expect(root.dataset.windowMaterial).toBeUndefined()
    expect(root.dataset.windowShell).toBeUndefined()
  })
})

describe("writeWindowMaterialAttributes", () => {
  it("不读快照，直接写给定状态（Provider 运行期切换用）", () => {
    setSnapshot(null)
    const root = document.createElement("html")

    writeWindowMaterialAttributes(root, {
      preference: "opaque",
      active: "opaque",
      unavailableReason: null,
      shell: "solid",
    })

    expect(root.dataset.windowMaterial).toBe("opaque")
    expect(root.dataset.windowShell).toBe("solid")
  })
})
