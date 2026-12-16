import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type {
  DesktopExtensionEntry,
  DesktopExtensionPreferenceChange,
  DesktopExtensionPreferences,
  PersonalBrand,
} from "../../../shared/desktop-extension-types"
import { desktopExtensionKey } from "../../../shared/desktop-extension-types"

export interface LocalAsset {
  id: string
  title: string
  mime: "image/png" | "image/webp" | "image/gif"
  coverDigest: string
}
interface SourcePreferences {
  prefs: DesktopExtensionPreferences
  localAssets: LocalAsset[]
  state: Record<
    string,
    {
      version: string
      views: Record<string, { stateVersion: number; values: Record<string, unknown> }>
    }
  >
}

export function atomicSave(path: string, bytes: string | Buffer): void {
  const temporary = path + "." + randomUUID() + ".tmp"
  try {
    writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function defaults(): SourcePreferences {
  return {
    prefs: { startVisual: "builtin", brand: null, floating: {} },
    localAssets: [],
    state: {},
  }
}

export class ExtensionPreferences {
  constructor(
    readonly directory: string,
    private readonly commit = atomicSave
  ) {}
  sourceKey(storePath: string): string
  sourceKey(storePath: string, create: false): string | undefined
  sourceKey(storePath: string, create = true): string | undefined {
    const path = join(this.directory, "sources.json")
    const sources: Record<string, string> = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : {}
    const identity =
      process.platform === "win32" ? resolve(storePath).toLowerCase() : resolve(storePath)
    if (typeof sources[identity] === "string") return sources[identity]
    if (!create) return undefined
    mkdirSync(this.directory, { recursive: true })
    const key = randomUUID()
    this.commit(path, JSON.stringify({ ...sources, [identity]: key }))
    return key
  }
  private path(sourceKey: string): string {
    if (!/^[a-f0-9-]{36}$/.test(sourceKey)) throw new Error("desktop_extension_source_changed")
    return join(this.directory, sourceKey + ".json")
  }
  read(sourceKey: string): SourcePreferences {
    const path = this.path(sourceKey)
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : defaults()
  }
  save(
    sourceKey: string,
    change: Exclude<DesktopExtensionPreferenceChange, { kind: "saveBrand" }>
  ): void {
    const current = this.read(sourceKey)
    if (change.kind === "floating") {
      const key = desktopExtensionKey(change.key)
      current.prefs.floating[key] = {
        ...current.prefs.floating[key],
        ...(change.rect && { rect: change.rect }),
        ...(typeof change.restore === "boolean" && { restore: change.restore }),
        ...(typeof change.open === "boolean" && { open: change.open }),
      }
    } else if (change.kind === "setting") {
      const all = current.prefs.pluginSettings ?? {}
      current.prefs.pluginSettings = {
        ...all,
        [change.pluginId]: {
          ...(Object.hasOwn(all, change.pluginId) ? all[change.pluginId] : {}),
          [change.id]: change.value,
        },
      }
    } else if (change.kind === "startVisual") current.prefs.startVisual = change.value
    else if (change.kind === "brand") current.prefs.brand = change.value
    this.commit(this.path(sourceKey), JSON.stringify(current))
  }
  savePersonalBrand(
    sourceKey: string,
    id: string | undefined,
    name: string,
    iconDigest?: string
  ): void {
    const current = this.read(sourceKey)
    const brands = current.prefs.personalBrands ?? []
    if (id !== undefined && !brands.some((brand) => brand.id === id))
      throw new Error("品牌已移除。")
    const brand: PersonalBrand = { id: id ?? randomUUID(), name, ...(iconDigest && { iconDigest }) }
    current.prefs.personalBrands = id
      ? brands.map((item) => (item.id === id ? brand : item))
      : [...brands, brand]
    current.prefs.brand = { localId: brand.id }
    this.commit(this.path(sourceKey), JSON.stringify(current))
  }
  selectImported(sourceKey: string, asset: LocalAsset): void {
    const current = this.read(sourceKey)
    current.localAssets = [...current.localAssets.filter((item) => item.id !== asset.id), asset]
    current.prefs.startVisual = { localId: asset.id }
    this.commit(this.path(sourceKey), JSON.stringify(current))
  }

  readState(entry: DesktopExtensionEntry, sessionId?: string): unknown {
    const plugin = this.read(entry.sourceKey).state[JSON.stringify(entry.pluginId)]
    if (plugin?.version !== entry.version) return null
    const view = plugin.views[JSON.stringify(entry.id)]
    if (view?.stateVersion !== (entry.stateVersion ?? 1)) return null
    return view.values[JSON.stringify(sessionId ?? null)] ?? null
  }

  writeState(entry: DesktopExtensionEntry, value: unknown, sessionId?: string): void {
    const current = this.read(entry.sourceKey)
    const pluginKey = JSON.stringify(entry.pluginId)
    const viewKey = JSON.stringify(entry.id)
    const stored = current.state[pluginKey]
    const views = stored?.version === entry.version ? stored.views : {}
    const stateVersion = entry.stateVersion ?? 1
    const view = views[viewKey]
    const values = view?.stateVersion === stateVersion ? view.values : {}
    const next = {
      version: entry.version,
      views: {
        ...views,
        [viewKey]: {
          stateVersion,
          values: { ...values, [JSON.stringify(sessionId ?? null)]: value },
        },
      },
    }
    if (Buffer.byteLength(JSON.stringify(next)) > 256 * 1024)
      throw new Error("desktop_extension_state_quota")
    current.state[pluginKey] = next
    this.commit(this.path(entry.sourceKey), JSON.stringify(current))
  }
}
