import type { DesktopContributionCatalog, DesktopContributionEntry } from "@vykor/protocol"

export interface DesktopExtensionKey { sourceKey: string; pluginId: string; id: string }
export type DesktopExtensionEntry = DesktopContributionEntry & { sourceKey: string }
export const desktopExtensionKey = (key: DesktopExtensionKey): string =>
  JSON.stringify([key.sourceKey, key.pluginId, key.id])

export function sameExtensionDocument(entry: DesktopExtensionEntry, current: DesktopExtensionEntry): boolean {
  return (
    current.packageDigest === entry.packageDigest &&
    JSON.stringify(current.pageAI) === JSON.stringify(entry.pageAI) &&
    current.installation?.installedAt === entry.installation?.installedAt &&
    current.version === entry.version &&
    current.scope === entry.scope &&
    current.placement === entry.placement &&
    current.mcpApp === entry.mcpApp &&
    current.component?.sha256 === entry.component?.sha256 &&
    current.html?.sha256 === entry.html?.sha256 &&
    current.image?.sha256 === entry.image?.sha256 &&
    current.cover?.sha256 === entry.cover?.sha256
  )
}

export interface DesktopExtensionRect { x: number; y: number; width: number; height: number }
export type DesktopStartVisual = "builtin" | "hidden" | { localId: string } | DesktopExtensionKey
export interface PersonalBrand { id: string; name: string; iconDigest?: string }
export type DesktopBrandChoice = DesktopExtensionKey | { localId: string } | null
export interface DesktopExtensionPreferences {
  personalBrands?: PersonalBrand[]
  pluginSettings?: Record<string, Record<string, string | number | boolean>>
  startVisual: DesktopStartVisual
  brand: DesktopBrandChoice
  floating: Record<string, { rect?: DesktopExtensionRect; restore?: boolean; open?: boolean }>
}
export interface DesktopExtensionSnapshot {
  readAccessId?: string
  reloadRequiredBindings: string[]
  sourceKey: string
  connectionGeneration: number
  revision: number
  catalogEpoch?: number
  refreshing?: boolean
  online: boolean
  entries: DesktopExtensionEntry[]
  settingsByPlugin: DesktopContributionCatalog["settingsByPlugin"]
  prefs: DesktopExtensionPreferences
  localAssets: { id: string; title: string }[]
}
export type DesktopExtensionHostSnapshot = Omit<DesktopExtensionSnapshot, "entries" | "settingsByPlugin">

export function desktopExtensionHostSnapshot(snapshot: DesktopExtensionSnapshot): DesktopExtensionHostSnapshot {
  const { entries: _entries, settingsByPlugin: _settingsByPlugin, ...host } = snapshot
  return host
}

export function desktopExtensionEntries(catalog: Pick<DesktopContributionCatalog, "contributions" | "settingsByPlugin">, sourceKey: string) {
  const entries = catalog.contributions
    .filter((entry) => {
      const capabilities = entry.mcpApp ? ["ui:render"] : entry.component ? ["desktop:render", "desktop:nativeComponent"] : ["desktop:render"]
      return capabilities.every(cap => entry.requiredCapabilities.includes(cap) && entry.approvedCapabilities.includes(cap))
    })
    .map((entry) => ({ ...entry, sourceKey }))
  const visiblePlugins = new Set(entries.map((entry) => entry.pluginId))
  return { entries, settingsByPlugin: Object.fromEntries(
    Object.entries(catalog.settingsByPlugin).filter(([id]) => visiblePlugins.has(id))
  ) }
}
export type DesktopExtensionPreferenceChange =
  | { kind: "setting"; pluginId: string; id: string; value: string | number | boolean }
  | { kind: "startVisual"; value: DesktopStartVisual }
  | { kind: "brand"; value: DesktopBrandChoice }
  | { kind: "saveBrand"; id?: string; name: string; icon: string | null }
  | { kind: "floating"; key: DesktopExtensionKey; rect?: DesktopExtensionRect; restore?: boolean; open?: boolean }
export interface DesktopExtensionContext { theme: "light" | "dark"; reducedMotion: boolean; page: string }
export interface DesktopExtensionSurface { width: number; height: number; pixelRatio: number; visible: boolean; seed?: string }
export interface DesktopExtensionRequest {
  bindingId: string
  request: { version: 1; id: string; method: string; params?: unknown }
  context: DesktopExtensionContext
  surface: DesktopExtensionSurface
}
export const STARTUP_APPEARANCE_SOURCE_ARGUMENT = "--vykor-appearance-source="

export interface PluginMessageAction {
  pluginId: string
  targetId: string
  packageDigest: string
  id: string
  title: string
}
export interface DesktopExtensionsAPI {
  selectMessage(input: PluginMessageAction & { sessionId: string; messageId: string; connectionGeneration: number }): Promise<void>
  pluginAI(input: import("@vykor/protocol").PluginAIRequest): Promise<import("@vykor/protocol").PluginAIEditor>
  onPageEvent(listener: (event: { bindingId: string; data: object }) => void): () => void
  snapshot(): Promise<DesktopExtensionHostSnapshot>
  savePreference(input: { sourceKey: string; change: DesktopExtensionPreferenceChange }): Promise<DesktopExtensionHostSnapshot>
  importStartVisual(input: { sourceKey: string }): Promise<DesktopExtensionHostSnapshot>
  image(input: { key: DesktopExtensionKey; kind: "image" | "cover" }): Promise<string | null>
  localImage(input: { sourceKey: string; id: string; kind: "image" | "cover" }): Promise<string | null>
  setSessionRoute(input: { sessionId: string | null }): Promise<void>
  setFrameVisible(input: { bindingId: string; visible: boolean }): Promise<void>
  actionTarget(input: { key: DesktopExtensionKey; sessionId: string }): Promise<DesktopExtensionKey>
  confirmSessionAction(input: { bindingId: string; actionId: string }): Promise<{ sessionId: string; messageId?: string; text?: string }>
  discardSessionAction(input: { bindingId: string; actionId: string }): Promise<void>
  onSessionChanged(listener: (input: { bindingId: string }) => void): () => void
  mount(input: { key: DesktopExtensionKey; expectedPackageDigest: string; sessionId?: string; expectedConnectionGeneration?: number }): Promise<{ bindingId: string; url: string }>
  handshake(input: { bindingId: string }): Promise<"ready" | "offline">
  request(input: DesktopExtensionRequest): Promise<unknown>
  release(input: { bindingId: string }): Promise<void>
  onChanged(listener: (snapshot: DesktopExtensionHostSnapshot) => void): () => void
  onRevoked(listener: (input: { bindingId: string }) => void): () => void
}
export const DesktopExtensionChannels = {
  pluginAI: "desktop-extensions:plugin-ai", selectMessage: "desktop-extensions:select-message",
  setSessionRoute: "desktop-extensions:session-route", setFrameVisible: "desktop-extensions:frame-visible",
  actionTarget: "desktop-extensions:action-target", confirmSessionAction: "desktop-extensions:confirm-session-action",
  discardSessionAction: "desktop-extensions:discard-session-action",
  snapshot: "desktop-extensions:snapshot", savePreference: "desktop-extensions:save-preference",
  importStartVisual: "desktop-extensions:import-start-visual", image: "desktop-extensions:image",
  localImage: "desktop-extensions:local-image", mount: "desktop-extensions:mount", handshake: "desktop-extensions:handshake",
  request: "desktop-extensions:request", release: "desktop-extensions:release",
} as const
export const DesktopExtensionEvents = { page: "desktop-extensions:page", sessionChanged: "desktop-extensions:session-changed", changed: "desktop-extensions:changed", revoked: "desktop-extensions:revoked" } as const
export type DesktopExtensionIpcMap = {
  [K in keyof typeof DesktopExtensionChannels as (typeof DesktopExtensionChannels)[K]]: {
    args: Parameters<DesktopExtensionsAPI[K]>; result: Awaited<ReturnType<DesktopExtensionsAPI[K]>>
  }
}
