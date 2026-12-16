import { useEffect, useRef, useState } from "react"
import { AoraAvatar } from "@renderer/components/desktop/shared/aora-bot/aora-avatar"
import {
  selectedStartVisual,
  useDesktopExtensions,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import { ExtensionFrame } from "@renderer/components/desktop/shell/desktop-extensions/frame"
import { ExtensionImage } from "@renderer/components/desktop/shell/desktop-extensions/image"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"

function PluginVisual({
  entry,
  name,
  active,
  reduce,
}: {
  entry: DesktopExtensionEntry
  name: string
  active: boolean
  reduce: boolean
}) {
  const [pinned] = useState(entry)
  const host = useDesktopExtensions()!
  const visible = active && host.windowVisible
  const builtin = <AoraAvatar name={name} size={64} staticOnly />
  const cover =
    entry.cover || entry.image ? (
      <ExtensionImage
        entry={entry}
        kind="cover"
        startupPreviewKind="cover"
        alt={entry.title}
        className="size-full object-contain"
        fallback={builtin}
      />
    ) : (
      builtin
    )
  if (!visible) return cover
  if (pinned.html) {
    if (reduce && !pinned.supportsReducedMotion) return cover
    return <ExtensionFrame entry={pinned} fallback={cover} />
  }
  if (reduce) return cover
  return (
    <ExtensionImage
      entry={entry}
      alt={entry.title}
      className="size-full object-contain"
      fallback={cover}
    />
  )
}

export function StartVisual({ name }: { name: string }) {
  const host = useDesktopExtensions()
  const region = useRef<HTMLDivElement>(null)
  const [intersects, setIntersects] = useState(false)
  const selection = selectedStartVisual(host?.appearanceSnapshot ?? host?.snapshot ?? null)
  const preview = host?.startupAppearance?.visual
  const hidden = (preview ?? selection) === "hidden"
  const reduced = !!host?.context.reducedMotion
  useEffect(() => {
    const element = region.current
    if (!element || hidden) return
    if (typeof IntersectionObserver === "undefined") {
      setIntersects(true)
      return
    }
    const observer = new IntersectionObserver(([record]) => setIntersects(!!record?.isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [hidden])

  if (hidden) return null
  const builtin = <AoraAvatar name={name} size={64} />
  let visual = builtin
  if (preview && preview !== "hidden") {
    if (preview.image.url) visual = (
      <img src={preview.image.url} alt={preview.alt} className="size-full object-contain" draggable={false} />
    )
  } else if (typeof selection === "object") {
    if ("pluginId" in selection) {
      visual = (
        <PluginVisual
          key={desktopExtensionKey(selection)}
          entry={selection}
          name={name}
          active={intersects}
          reduce={reduced}
        />
      )
    } else {
      visual = (
        <ExtensionImage
          local={selection}
          kind={reduced || !host?.windowVisible || !intersects ? "cover" : "image"}
          startupPreviewKind="cover"
          alt={selection.title}
          className="size-full object-contain"
          fallback={builtin}
        />
      )
    }
  }
  return (
    <div ref={region} data-desktop-start-visual className="mb-5 size-16 shrink-0 overflow-hidden">
      {visual}
    </div>
  )
}
