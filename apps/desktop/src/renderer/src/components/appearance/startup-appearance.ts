import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import type { AppearanceThemeEntry } from "./extension-theme"

const storageKey = "vykor.startup-appearance"
const maxPreviewLength = 128 * 1024
type PreviewImage = { key: string; url?: string }
export type StartupAppearance = {
  sourceKey: string
  theme?: AppearanceThemeEntry
  brand?: { name: string; image?: PreviewImage }
  visual?: "hidden" | { alt: string; image: PreviewImage }
}

function safePreviewUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxPreviewLength &&
    /^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(value)
}

function readImage(image?: PreviewImage): PreviewImage | undefined {
  if (typeof image?.key !== "string") return undefined
  return { key: image.key, url: safePreviewUrl(image.url) ? image.url : undefined }
}

export function readStartupAppearance(
  sourceKey = typeof window === "undefined" ? undefined : window.desktop?.startupAppearanceSourceKey
): StartupAppearance | null {
  if (!sourceKey) return null
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return null
    const stored: StartupAppearance | null = JSON.parse(raw)
    if (stored?.sourceKey !== sourceKey) return null
    const { theme, brand, visual } = stored
    const image = visual && visual !== "hidden" ? readImage(visual.image) : undefined
    return {
      sourceKey,
      theme: theme?.sourceKey === sourceKey && theme.placement === "appearance.theme" &&
        [theme.colors?.light, theme.colors?.dark].every((palette) =>
          (!palette?.background || typeof palette.background === "string") &&
          (!palette?.foreground || typeof palette.foreground === "string")) ? theme : undefined,
      brand: typeof brand?.name === "string" ? { name: brand.name, image: readImage(brand.image) } : undefined,
      visual: visual === "hidden" ? visual :
        visual && typeof visual.alt === "string" && image ? { alt: visual.alt, image } : undefined,
    }
  } catch {
    return null
  }
}

export function saveStartupAppearance(snapshot: StartupAppearance): void {
  try {
    const next = JSON.stringify(snapshot)
    if (localStorage.getItem(storageKey) !== next) localStorage.setItem(storageKey, next)
  } catch {
    // The preview is optional when local storage is unavailable.
  }
}

export function startupImageKey(
  entry: DesktopExtensionEntry | undefined,
  local: { sourceKey: string; id: string } | undefined,
  kind: "cover" | "image"
): string {
  return entry
    ? JSON.stringify([entry.sourceKey, entry.pluginId, entry.id, entry.packageDigest, kind])
    : JSON.stringify([local?.sourceKey, local?.id, kind])
}

export function startupImageUrl(snapshot: StartupAppearance | null, key: string): string | undefined {
  const visual = snapshot?.visual
  const image = [snapshot?.brand?.image, visual && visual !== "hidden" ? visual.image : undefined]
    .find((item) => item?.key === key)
  return image?.url
}

export async function staticStartupImage(url: string | null): Promise<string | undefined> {
  if (!url) return undefined
  const match = /^data:image\/(?:png|webp|gif);base64,([a-zA-Z0-9+/=]+)$/.exec(url)
  if (!match) return undefined
  const bytes = Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0))
  const image = await createImageBitmap(new Blob([bytes]))
  try {
    const canvas = document.createElement("canvas")
    const scale = Math.min(1, 128 / Math.max(image.width, image.height))
    canvas.width = Math.max(1, Math.round(image.width * scale))
    canvas.height = Math.max(1, Math.round(image.height * scale))
    const context = canvas.getContext("2d")
    if (!context) return undefined
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const preview = canvas.toDataURL("image/png")
    return safePreviewUrl(preview) ? preview : undefined
  } finally {
    image.close()
  }
}
