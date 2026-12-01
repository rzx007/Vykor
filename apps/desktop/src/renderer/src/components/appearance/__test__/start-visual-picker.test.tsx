// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import {
  ExtensionContext,
  type ExtensionHost,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import { DesktopExtensionSettings } from "../desktop-extension-settings"

vi.mock("@renderer/components/desktop/shared/aora-bot/aora-avatar", () => ({
  AoraAvatar: () => null,
}))

it("offers all start visuals together, previews covers without mounting HTML, and saves the chosen asset", async () => {
  const save = vi.fn().mockResolvedValue(undefined)
  const image = vi.fn().mockResolvedValue("data:image/png;base64,AA==")
  const localImage = vi.fn().mockResolvedValue("data:image/png;base64,AA==")
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("desktop", { desktopExtensions: { image, localImage } })
  const key = { sourceKey: "server", pluginId: "gallery", id: "fox" }
  const host: ExtensionHost = {
    snapshot: {
      sourceKey: "server",
      online: true,
      revision: 1,
      connectionGeneration: 1,
      reloadRequiredBindings: [],
      settingsByPlugin: {},
      localAssets: [{ id: "lake", title: "湖面" }],
      entries: [
        {
          ...key,
          title: "狐狸",
          placement: "start.visual",
          version: "1",
          scope: "user",
          packageDigest: "digest",
          requiredCapabilities: ["desktop:render"],
          approvedCapabilities: ["desktop:render"],
          cover: { resourceId: "fox:cover", sha256: "cover", mimeType: "image/png" },
          html: { resourceId: "fox:html", sha256: "html", mimeType: "text/html" },
        },
      ],
      prefs: { startVisual: key, brand: null, floating: {} },
    },
    catalogError: false,
    refreshCatalog: vi.fn(),
    context: { page: "settings", theme: "light", reducedMotion: false },
    windowVisible: true,
    save,
    importVisual: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
  }
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <ExtensionContext.Provider value={host}>
          <DesktopExtensionSettings />
        </ExtensionContext.Provider>
      )
    )
    const options = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
    expect(options.map((option) => option.getAttribute("aria-label"))).toEqual([
      "默认造型",
      "湖面",
      "狐狸",
      "隐藏",
    ])
    expect(options.filter((option) => option.checked)).toEqual([options[2]])
    expect(container.querySelector("iframe")).toBeNull()
    expect(image).toHaveBeenCalledExactlyOnceWith({ key, kind: "cover" })
    expect(localImage).toHaveBeenCalledExactlyOnceWith({
      sourceKey: "server",
      id: "lake",
      kind: "cover",
    })
    await act(async () => options[1]!.click())
    expect(save).toHaveBeenCalledExactlyOnceWith({
      kind: "startVisual",
      value: { localId: "lake" },
    })
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
