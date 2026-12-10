import { useLayoutEffect, useEffect, useState } from "react"
import { selectedBrand } from "@renderer/components/appearance/appearance-brand"
import {
  readStartupAppearance,
  saveStartupAppearance,
  startupImageKey,
  startupImageUrl,
  staticStartupImage,
  type StartupAppearance,
} from "@renderer/components/appearance/startup-appearance"
import type {
  DesktopExtensionEntry,
  DesktopExtensionSnapshot,
  DesktopExtensionsAPI,
} from "@shared/desktop-extension-types"
import { entryKey, selectedStartVisual } from "./context"

export function useStartupPreview({
  api, snapshot, selectedTheme, failed, signal,
}: {
  api: DesktopExtensionsAPI | undefined
  snapshot: DesktopExtensionSnapshot | null
  selectedTheme: DesktopExtensionEntry | undefined
  failed: boolean
  signal?: AbortSignal
}): StartupAppearance | null {
  const [preview, setPreview] = useState(readStartupAppearance)
  const finished = !!preview && (snapshot?.online || failed || signal?.aborted ||
    (!!snapshot && snapshot.sourceKey !== preview.sourceKey))

  useLayoutEffect(() => {
    if (finished) setPreview(null)
  }, [finished])
  useEffect(() => {
    if (!preview || !signal) return
    const discard = () => setPreview(null)
    signal.addEventListener("abort", discard, { once: true })
    return () => signal.removeEventListener("abort", discard)
  }, [preview, signal])

  useEffect(() => {
    if (!api || !snapshot?.online || signal?.aborted) return
    const sourceKey = snapshot.sourceKey
    const previous = readStartupAppearance(sourceKey)
    const brand = selectedBrand(snapshot)
    const visual = selectedStartVisual(snapshot)
    const next: StartupAppearance = { sourceKey }
    const pending: Promise<void>[] = []

    const image = (
      kind: "image" | "cover",
      entry?: DesktopExtensionEntry,
      local?: { sourceKey: string; id: string }
    ) => {
      if (!entry && !local) return undefined
      const key = startupImageKey(entry, local, kind)
      const asset: { key: string; url?: string } = { key, url: startupImageUrl(previous, key) }
      if (asset.url) return asset
      const request = entry
        ? api.image({ key: entryKey(entry), kind })
        : local && api.localImage({ sourceKey, id: local.id, kind })
      if (request) pending.push(request.then(staticStartupImage).then((url) => { asset.url = url }).catch(() => {}))
      return asset
    }

    if (selectedTheme?.placement === "appearance.theme") {
      const { placement, pluginId, id, colors, uiFont, codeFont } = selectedTheme
      next.theme = { sourceKey, placement, pluginId, id, colors, uiFont, codeFont }
    }
    if (brand.value) next.brand = { name: brand.name, image: image("image", brand.entry, brand.local) }
    if (visual === "hidden") next.visual = visual
    else if (typeof visual === "object") {
      const asset = "pluginId" in visual
        ? (visual.cover || visual.image ? image("cover", visual) : undefined)
        : image("cover", undefined, visual)
      if (asset) next.visual = { alt: visual.title, image: asset }
    }
    saveStartupAppearance(next)
    if (!pending.length) return
    let active = true
    void Promise.all(pending).then(() => {
      if (active && !signal?.aborted) saveStartupAppearance(next)
    })
    return () => { active = false }
  }, [api, snapshot, selectedTheme, signal])

  return finished ? null : preview
}
