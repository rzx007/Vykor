// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ProviderDefaultsSnapshot } from "@shared/provider-defaults-types"
import type { DesktopProviderInfo } from "@shared/provider-types"
import { ProviderSettings } from "../provider-settings"

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), refreshModelCatalog: vi.fn() }))
vi.mock("@renderer/lib/toast", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }))
vi.mock("@renderer/stores/desktop-session", () => ({
  useDesktopSessionStore: { getState: () => ({ refreshModelCatalog: mocks.refreshModelCatalog }) },
}))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({ useSidebarConnection: () => connection }))
vi.mock("../provider-settings-service", () => ({ DesktopProviderService: class { snapshot = readProviders; removeCustom = removeCustom } }))
vi.mock("../provider-defaults-service", () => ({ readProviderDefaults: (...args: unknown[]) => readDefaults(...args) }))
const connection = { signal: new AbortController().signal, platform: { providers: {} } }
vi.mock("../provider-defaults-control", () => ({ ProviderDefaultsControl: () => null }))
vi.mock("../provider-brand-icons", () => ({ resolveProviderBrandIcon: () => undefined }))

const provider: DesktopProviderInfo = {
  name: "gateway",
  displayName: "Office Gateway",
  connected: true,
  active: false,
  local: false,
  credentialSource: "configured",
  custom: true,
  models: [],
}
const defaults: ProviderDefaultsSnapshot = {
  models: [],
  provider: null,
  model: null,
  effort: null,
  disabled: true,
  revision: "shown-revision",
  verified: {},
  fastModeAvailable: false,
  fastModeReason: "",
}
const readProviders = vi.fn()
const readDefaults = vi.fn()
const removeCustom = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  readProviders.mockReset().mockResolvedValue({ providers: [provider] })
  readDefaults.mockReset().mockResolvedValue(defaults)
  removeCustom.mockReset()
  mocks.toastError.mockClear()
  mocks.refreshModelCatalog.mockReset().mockResolvedValue(undefined)
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function openRemovalDialog() {
  const click = (label: string) => act(async () => {
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click()
  })
  await click("更多 Office Gateway 操作")
  await click("删除 Office Gateway")
}

function confirmRemoval() {
  return [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === "删除供应商"
  )!
}

it("blocks an inactive provider removal when the shown defaults revision changes", async () => {
  const refreshed = Promise.withResolvers<ProviderDefaultsSnapshot>()
  readDefaults.mockResolvedValueOnce(defaults).mockReturnValueOnce(refreshed.promise)
  await act(async () => root.render(<ProviderSettings />))
  await act(async () => {
    container.querySelector<HTMLButtonElement>('button[aria-label="重新检测供应商"]')!.click()
  })
  await openRemovalDialog()
  expect(confirmRemoval().disabled).toBe(false)

  await act(async () => refreshed.resolve({ ...defaults, revision: "different-daemon" }))
  expect(confirmRemoval().disabled).toBe(true)
  expect(document.body.textContent).toContain("默认模型状态已变化")
  expect(removeCustom).not.toHaveBeenCalled()
})

it.each(["provider", "configuredProvider"] as const)(
  "requires a replacement for the daemon's %s even when the provider row is inactive",
  async (field) => {
    readDefaults.mockResolvedValue({ ...defaults, disabled: false, provider: "other", [field]: provider.name })
    await act(async () => root.render(<ProviderSettings />))
    await openRemovalDialog()

    expect(confirmRemoval().disabled).toBe(true)
    expect(document.querySelector('[aria-label="移除连接后的默认模型"]')).not.toBeNull()
    expect(removeCustom).not.toHaveBeenCalled()
  }
)

it("refreshes the shared model list after a confirmed provider change", async () => {
  removeCustom.mockResolvedValueOnce({ providers: [] })
  await act(async () => root.render(<ProviderSettings />))
  await openRemovalDialog()
  await act(async () => confirmRemoval().click())
  expect(mocks.refreshModelCatalog).toHaveBeenCalledOnce()
})

it("displays the original daemon's snapshot after an unknown removal result without replaying it", async () => {
  removeCustom.mockResolvedValueOnce({ providers: [], mutationNotice: "供应商操作结果待核对。" })
  vi.spyOn(console, "error").mockImplementation(() => {})
  await act(async () => root.render(<ProviderSettings />))
  await openRemovalDialog()
  await act(async () => confirmRemoval().click())

  expect(removeCustom).toHaveBeenCalledExactlyOnceWith({
    provider: provider.name,
    expectedRevision: defaults.revision,
  })
  expect(readProviders.mock.calls).toEqual([[]])
  expect(readDefaults).toHaveBeenCalledOnce()
  expect(mocks.refreshModelCatalog).not.toHaveBeenCalled()
  expect(mocks.toastError).toHaveBeenCalledWith("供应商操作结果待核对。")
  expect(container.querySelector('button[aria-label="更多 Office Gateway 操作"]')).toBeNull()
})
