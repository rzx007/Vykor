import type {
  DesktopBrandChoice,
  DesktopExtensionEntry,
  DesktopExtensionSnapshot,
  PersonalBrand,
} from "@shared/desktop-extension-types"
import { desktopExtensionKey } from "@shared/desktop-extension-types"
import { entryKey } from "../desktop/shell/desktop-extensions/context"
import { ExtensionImage } from "../desktop/shell/desktop-extensions/image"
import type { StartupAppearance } from "./startup-appearance"

export type BrandOption = {
  value: DesktopBrandChoice
  title: string
  source: string
  name: string
  entry?: DesktopExtensionEntry
  local?: { sourceKey: string; id: string }
}

export const builtinBrand: BrandOption = {
  value: null,
  title: "Vykor",
  name: "Vykor",
  source: "内置",
}

export function personalBrandOption(brand: PersonalBrand, sourceKey: string): BrandOption {
  return {
    value: { localId: brand.id },
    name: brand.name,
    title: brand.name,
    source: "我的品牌",
    ...(brand.iconDigest && { local: { sourceKey, id: brand.iconDigest } }),
  }
}

export function pluginBrandOption(entry: DesktopExtensionEntry): BrandOption {
  return {
    value: entryKey(entry),
    name: entry.name ?? "Vykor",
    title: entry.title,
    source: "插件 · " + (entry.pluginDisplayName ?? entry.pluginId),
    ...(entry.image && { entry }),
  }
}

export function selectedBrand(snapshot?: DesktopExtensionSnapshot | null): BrandOption {
  const value = snapshot?.prefs.brand
  if (!snapshot || !value) return builtinBrand
  if ("localId" in value) {
    const personal = snapshot.prefs.personalBrands?.find((brand) => brand.id === value.localId)
    return personal ? personalBrandOption(personal, snapshot.sourceKey) : builtinBrand
  }
  const plugin =
    snapshot.online &&
    snapshot.entries.find(
      (entry) =>
        entry.placement === "shell.brand" &&
        desktopExtensionKey(entry) === desktopExtensionKey(value)
    )
  return plugin ? pluginBrandOption(plugin) : builtinBrand
}

export function BrandLabel({
  brand,
  preview,
  useStartupImage,
}: {
  brand: BrandOption
  preview?: StartupAppearance["brand"]
  useStartupImage?: boolean
}) {
  const imageClass = "size-5 shrink-0 object-contain"
  return (
    <>
      {preview ? (
        preview.image?.url && <img src={preview.image.url} alt="" className={imageClass} draggable={false} />
      ) : (brand.local || brand.entry) && (
        <ExtensionImage
          local={brand.local}
          entry={brand.entry}
          alt=""
          className={imageClass}
          startupPreviewKind={useStartupImage ? "image" : undefined}
        />
      )}
      <span className="truncate">{preview?.name ?? brand.name}</span>
    </>
  )
}
