import { useEffect, useState, type ReactNode } from "react"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"

export function ExtensionImage({
  entry,
  local,
  kind = "image",
  alt,
  fallback = null,
  className,
}: {
  entry?: DesktopExtensionEntry
  local?: { sourceKey: string; id: string }
  kind?: "image" | "cover"
  alt: string
  fallback?: ReactNode
  className?: string
}) {
  const api = window.desktop?.desktopExtensions
  const sourceKey = entry?.sourceKey ?? local?.sourceKey
  const pluginId = entry?.pluginId
  const id = entry?.id ?? local?.id
  const identity = JSON.stringify([
    entry && desktopExtensionKey(entry),
    sourceKey,
    id,
    kind,
    entry?.packageDigest,
  ])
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
  return loaded?.identity === identity && loaded.url ? (
    <img
      className={className}
      src={loaded.url}
      alt={alt}
      draggable={false}
      onError={() => setLoaded({ identity, url: null })}
    />
  ) : (
    <>{fallback}</>
  )
}
