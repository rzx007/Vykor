// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { TooltipProvider } from "@renderer/components/ui/tooltip"
import type { DesktopWindowMaterialState } from "@shared/window-material-types"
import { APPEARANCE_STORAGE_KEY } from "../appearance-preferences"
import { AppearanceProvider } from "../appearance-provider"
import { AppearanceSettings } from "../appearance-settings"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  localStorage.clear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function renderSettings() {
  await act(async () =>
    root.render(
      <AppearanceProvider>
        <TooltipProvider>
          <AppearanceSettings />
        </TooltipProvider>
      </AppearanceProvider>
    )
  )
}

function labeledButton(label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
}

function textButton(text: string, scope: ParentNode = container) {
  return Array.from(scope.querySelectorAll("button")).find((button) => button.textContent === text)
}

function enterColor(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

async function editPalette() {
  await act(async () => textButton("调整配色")!.click())
}

async function draftColor(label: "背景色" | "前景色", value: string) {
  await act(async () =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click()
  )
  enterColor("自定义" + label, value)
}

it("hides every reset entry when the appearance uses defaults", async () => {
  await renderSettings()
  expect(textButton("恢复默认")).toBeUndefined()
  expect(container.querySelector('button[aria-label^="恢复默认"]')).toBeNull()
})

it("treats explicitly saved default colors as defaults", async () => {
  localStorage.setItem(
    APPEARANCE_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      accent: { kind: "custom", value: "#525252" },
      colors: { light: { background: "#FFFFFF" }, dark: { foreground: "#F2F2F2" } },
    })
  )
  await renderSettings()
  expect(textButton("恢复默认")).toBeUndefined()
  expect(container.querySelector('button[aria-label^="恢复默认"]')).toBeNull()
})

it("shows the reset tooltip on hover beside the setting title", async () => {
  await renderSettings()
  act(() => labeledButton("蓝色强调色")!.click())
  const reset = labeledButton("恢复默认强调色")!
  expect(reset.previousElementSibling?.textContent).toBe("强调色")
  expect(document.querySelector('[role="tooltip"]')).toBeNull()
  await act(async () => {
    reset.dispatchEvent(new MouseEvent("mouseenter", { clientX: 5, clientY: 5 }))
  })
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("恢复默认强调色")
})

it("puts the theme reset beside its title and shows its tooltip on keyboard focus", async () => {
  await renderSettings()
  act(() => labeledButton("深色主题")!.click())
  const reset = labeledButton("恢复默认主题")!
  expect(reset.closest("section")?.querySelector("h2")?.nextElementSibling).toBe(reset)
  expect(reset.textContent).toBe("")
  expect(textButton("恢复默认")).toBeDefined()

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
    reset.focus()
  })
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("恢复默认主题")
  act(() => reset.click())
  expect(labeledButton("跟随系统主题")?.getAttribute("aria-pressed")).toBe("true")
  expect(labeledButton("恢复默认主题")).toBeNull()
  expect(textButton("恢复默认")).toBeUndefined()
})

it("hides reset entries after typing the original colors back", async () => {
  await renderSettings()
  await editPalette()
  await draftColor("背景色", "ddeeff")
  enterColor("自定义背景色", "ffffff")
  await act(async () => textButton("应用", document)!.click())
  expect(textButton("恢复默认")).toBeUndefined()

  const custom = labeledButton("自定义强调色选色板")!
  await act(async () => custom.click())
  expect(labeledButton("中性强调色")!.getAttribute("aria-pressed")).toBe("true")
  enterColor("自定义强调色色值", "123456")
  expect(custom.getAttribute("aria-pressed")).toBe("true")
  expect(labeledButton("中性强调色")!.getAttribute("aria-pressed")).toBe("false")
  expect(labeledButton("恢复默认强调色")).not.toBeNull()
  enterColor("自定义强调色色值", "525252")
  expect(labeledButton("中性强调色")!.getAttribute("aria-pressed")).toBe("true")
  expect(custom.getAttribute("aria-pressed")).toBe("false")
  expect(labeledButton("恢复默认强调色")).toBeNull()
  expect(textButton("恢复默认")).toBeUndefined()
})

it("finds saved changes in the inactive palette and preserves them when cancelling", async () => {
  localStorage.setItem(
    APPEARANCE_STORAGE_KEY,
    JSON.stringify({ version: 1, colors: { dark: { foreground: "#DDDDEE" } } })
  )
  await renderSettings()
  expect(labeledButton("恢复默认前景色")).toBeNull()

  await act(async () => textButton("恢复默认")!.click())
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("恢复默认外观？")
  await act(async () => textButton("取消", document)!.click())
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!).colors.dark.foreground).toBe(
    "#DDDDEE"
  )
  expect(textButton("恢复默认")).toBeDefined()

  await act(async () => textButton("恢复默认")!.click())
  await act(async () => textButton("确认恢复", document)!.click())
  expect(
    JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!).colors.dark.foreground
  ).toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  expect(textButton("恢复默认")).toBeUndefined()
})

it.each(["Agent 逐字输出动画", "半透明侧边栏"])(
  "resets a switch changed on its own through the page action (%s)",
  async (label) => {
    vi.stubGlobal("electron", { process: { platform: "win32" } })
    const material: DesktopWindowMaterialState = {
      preference: "glass",
      active: "glass",
      unavailableReason: null,
      shell: "transparent",
    }
    vi.stubGlobal("desktop", {
      window: {
        material,
        getMaterial: async () => material,
        setMaterial: async (preference: DesktopWindowMaterialState["preference"]) =>
          preference === "glass"
            ? material
            : { preference, active: "opaque", unavailableReason: null, shell: "solid" },
      },
    })

    await renderSettings()
    const toggle = container.querySelector<HTMLElement>(`[role="switch"][aria-label="${label}"]`)!
    await act(async () => toggle.click())
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(container.querySelector('button[aria-label^="恢复默认"]')).toBeNull()
    await act(async () => textButton("恢复默认")!.click())
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    await act(async () => textButton("确认恢复", document)!.click())
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(textButton("恢复默认")).toBeUndefined()
  }
)

it("undoes a preset switch for both palettes while preserving subsequent accent changes", async () => {
  await renderSettings()
  const choose = (title: string) =>
    act(() => {
      container
        .querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${title}"]`)!
        .click()
    })
  choose("雾青")
  await editPalette()
  await draftColor("背景色", "FDF6E3")
  act(() => textButton("深色配色", document)!.click())
  await draftColor("前景色", "DDEEFF")
  await act(async () => textButton("应用", document)!.click())
  choose("默认")
  expect(document.documentElement.style.getPropertyValue("--background")).toBe("#FFFFFF")
  act(() => labeledButton("蓝色强调色")!.click())
  act(() => labeledButton("撤销主题切换")!.click())

  expect(document.documentElement.style.getPropertyValue("--background")).toBe("#FDF6E3")
  expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toMatchObject({
    palettePreset: "mist",
    colors: { light: { background: "#FDF6E3" }, dark: { foreground: "#DDEEFF" } },
    accent: { kind: "preset", id: "blue" },
  })
  expect(labeledButton("撤销主题切换")).toBeNull()
})

it.each([true, false])(
  "deletes and restores a personal theme from its card (selected: %s)",
  async (active) => {
    const palettePreset = active ? { personalId: "sea" } : "mist"
    const colors = {
      light: { background: "#FFF1CF", foreground: null },
      dark: { background: null, foreground: "#DBEDF0" },
    }
    const theme = {
      id: "sea",
      name: "海盐",
      colors: {
        light: { background: "#E8F2F2", foreground: "#20343B" },
        dark: { background: "#20343B", foreground: "#E8F2F2" },
      },
    }
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ version: 1, palettePreset, colors, personalThemes: [theme] })
    )
    await renderSettings()
    const read = () => JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)
    const selected = () =>
      container
        .querySelector<HTMLInputElement>('[aria-label="主题预设"] input:checked')
        ?.getAttribute("aria-label")
    await act(async () => labeledButton("管理主题 海盐")!.click())
    expect(selected()).toBe(active ? "海盐" : "雾青")
    const remove = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === "删除"
    )
    await act(async () => remove!.click())
    expect(container.querySelector('input[aria-label="海盐"]')).toBeNull()
    expect(selected()).toBe(active ? "默认" : "雾青")
    expect(document.documentElement.style.getPropertyValue("--background")).toBe(
      active ? "#FFFFFF" : "#FFF1CF"
    )
    await act(async () => textButton("撤销删除")!.click())
    expect(read()).toMatchObject({ personalThemes: [theme], palettePreset, colors })
    expect(selected()).toBe(active ? "海盐" : "雾青")
  }
)
