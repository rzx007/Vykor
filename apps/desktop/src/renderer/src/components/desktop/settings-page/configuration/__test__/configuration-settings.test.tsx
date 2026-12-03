// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { PortableSettings } from "@rzx/client"
import { ConfigurationSettings } from "../configuration-settings"

vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  useSidebarConnection: () => connection,
}))

const source: PortableSettings = { version: 1, groups: { general: { maxTurns: 75 } } }
const baseline: PortableSettings = { version: 1, groups: { general: { maxTurns: 50 }, model: { model: "old" } } }

function connected(libraryID: string, current: PortableSettings = baseline) {
  const controller = new AbortController()
  return {
    controller,
    signal: controller.signal,
    library: async () => libraryID,
    platform: {
      system: {
        exportPortable: vi.fn(async () => current),
        previewPortable: vi.fn(async (value: PortableSettings) => ({ libraryID, value, baseline: current })),
        applyPortable: vi.fn(async () => ({ maxTurns: 75 })),
      },
    },
  }
}

let connection: ReturnType<typeof connected>
let container: HTMLDivElement
let root: Root
const readFile = vi.fn(async () => ({ name: "defaults.json", value: source }))
const saveFile = vi.fn(async () => "defaults-export.json")

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  connection = connected("settings-library-original")
  readFile.mockClear()
  saveFile.mockClear()
  vi.stubGlobal("desktop", { configurationSettings: { readFile, saveFile } })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function button(label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((element) => element.textContent?.trim() === label)
}

async function click(label: string) {
  expect(button(label)?.disabled).toBe(false)
  await act(async () => button(label)!.click())
}

it("exports only the chosen daemon configuration and gives Main the selected data to save", async () => {
  await act(async () => root.render(<ConfigurationSettings />))
  await click("导出选定配置")
  expect(connection.platform.system.exportPortable).toHaveBeenCalledWith({ signal: connection.signal })
  expect(saveFile).toHaveBeenCalledOnce()
  expect(saveFile).toHaveBeenCalledWith({ version: 1, groups: { general: { maxTurns: 50 } } })
})

it("checks the original library after a lost response before offering a fresh preview", async () => {
  const original = connection
  original.platform.system.applyPortable.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  await act(async () => root.render(<ConfigurationSettings />))
  await click("选择导入文件")
  await click("应用所选配置")
  expect(original.platform.system.applyPortable).toHaveBeenCalledExactlyOnceWith({
    libraryID: "settings-library-original", value: source, categories: ["general"], expected: baseline,
  }, { signal: original.signal })
  expect(container.textContent).toContain("导入结果待核对")
  expect(button("应用所选配置")).toBeUndefined()

  original.controller.abort()
  connection = connected("settings-library-other")
  await act(async () => root.render(<ConfigurationSettings />))
  expect(button("核对导入结果")).toBeUndefined()
  expect(button("应用所选配置")).toBeUndefined()

  connection.controller.abort()
  connection = connected("settings-library-original", source)
  await act(async () => root.render(<ConfigurationSettings />))
  await click("核对导入结果")
  expect(container.textContent).toContain("75 → 75")
  expect(connection.platform.system.previewPortable).toHaveBeenCalledExactlyOnceWith(source, { signal: connection.signal })
  expect(connection.platform.system.applyPortable).not.toHaveBeenCalled()
  expect(readFile).toHaveBeenCalledOnce()
})
