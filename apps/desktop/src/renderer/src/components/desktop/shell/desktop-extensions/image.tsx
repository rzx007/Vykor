import { useEffect, useState, type ReactNode } from "react"
import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { readStartupAppearance, startupImageKey, startupImageUrl } from "@renderer/components/appearance/startup-appearance"

export function ExtensionImage({
  entry,
  local,
  kind = "image",
  alt,
  fallback = null,
  className,
  startupPreviewKind,
}: {
  entry?: DesktopExtensionEntry
  local?: { sourceKey: string; id: string }
  kind?: "image" | "cover"
  alt: string
  fallback?: ReactNode
  className?: string
  startupPreviewKind?: "image" | "cover"
}) {
  const api = window.desktop?.desktopExtensions
  const sourceKey = entry?.sourceKey ?? local?.sourceKey
  const pluginId = entry?.pluginId
  const id = entry?.id ?? local?.id
  const identity = startupImageKey(entry, local, kind)
  const [loaded, setLoaded] = useState<{ identity: string; url: string | null } | null>(null)
  useEffect(() => {
    let live = true
    if (!api || !sourceKey || !id) return
    const result = pluginId
      ? api.image({ key: { sourceKey, id, pluginId }, kind })
      : api.localImage({ sourceKey, id, kind })
    void result
      .then((url) => {
        if (live) setLoaded({ identity, url })
      })
      .catch(() => {
        if (live) setLoaded({ identity, url: null })
      })
    return () => {
      live = false
    }
  }, [api, id, identity, kind, pluginId, sourceKey])
  const url = loaded?.identity === identity
    ? loaded.url
    : startupPreviewKind && sourceKey
      ? startupImageUrl(readStartupAppearance(sourceKey), startupImageKey(entry, local, startupPreviewKind))
      : undefined
  return url ? (
    <img
      className={className}
      src={url}
      alt={alt}
      draggable={false}
      onError={() => setLoaded({ identity, url: null })}
    />
  ) : (
    <>{fallback}</>
  )
}
