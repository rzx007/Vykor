import { createContext, useContext } from "react"
import type { StartupAppearance } from "@renderer/components/appearance/startup-appearance"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionKey,
  type DesktopExtensionPreferenceChange,
  type DesktopExtensionSnapshot,
  type DesktopExtensionContext,
} from "@shared/desktop-extension-types"

export function entryKey({ sourceKey, pluginId, id }: DesktopExtensionKey): DesktopExtensionKey {
  return { sourceKey, pluginId, id }
}

export function findEntry(
  snapshot: DesktopExtensionSnapshot | null,
  key: DesktopExtensionKey | null,
  placement: DesktopExtensionEntry["placement"]
) {
  if (!key || !snapshot?.online || key.sourceKey !== snapshot.sourceKey) return undefined
  return snapshot.entries.find(
    (entry) =>
      entry.placement === placement && desktopExtensionKey(entry) === desktopExtensionKey(key)
  )
}

export function selectedStartVisual(snapshot: DesktopExtensionSnapshot | null) {
  if (!snapshot) return "builtin"
  const selection = snapshot.prefs.startVisual
  if (selection === "builtin" || selection === "hidden") return selection
  if (!("localId" in selection)) return findEntry(snapshot, selection, "start.visual") ?? "builtin"
  const asset = snapshot.localAssets.find((item) => item.id === selection.localId)
  return asset ? { ...asset, sourceKey: snapshot.sourceKey } : "builtin"
}

export function pageCategory(path: string): string {
  if (path === "/") return "start"
  const section = path.split("/")[1] ?? ""
  return ["settings", "plugins", "conversation", "notes", "scheduled", "workbench"].includes(
    section
  )
    ? section
    : "other"
}

export type ExtensionHost = {
  messageActions?: import("@shared/desktop-extension-types").PluginMessageAction[]
  snapshot: DesktopExtensionSnapshot | null
  appearanceSnapshot?: DesktopExtensionSnapshot | null
  startupAppearance?: StartupAppearance | null
  observeCatalog?: (listener: (snapshot: DesktopExtensionSnapshot) => void) => () => void
  catalogError: boolean
  refreshCatalog: () => void
  context: DesktopExtensionContext
  windowVisible: boolean
  save: (change: DesktopExtensionPreferenceChange) => Promise<void>
  importVisual: () => Promise<void>
  open: (key: DesktopExtensionKey, expectedConnectionGeneration?: number) => Promise<void>
  close: (key: DesktopExtensionKey) => Promise<void>
}

export const ExtensionContext = createContext<ExtensionHost | null>(null)
export const useDesktopExtensions = () => useContext(ExtensionContext)
