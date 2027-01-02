import { createPageActivation, observeMessageActions, requestPluginAI, type InstanceHostTransport } from "./plugin-page-activation"
import { randomUUID } from "node:crypto"
import type { VykorClient } from "@rzx/client"
import type { ApprovedDesktopCatalog, DesktopContributionResource } from "@vykor/protocol"
import {
  copyPluginAppJson,
  DESKTOP_PLACEMENTS,
  isDesktopComposerPlacement,
  isDesktopSettingValue,
} from "@vykor/protocol"
import { join } from "node:path"
import {
  desktopExtensionMethodParameters,
  isDesktopExtensionMethod,
} from "../../../shared/desktop-extension-methods"
import {
  desktopExtensionKey,
  desktopExtensionEntries,
  sameExtensionDocument,
  type DesktopExtensionEntry,
  type DesktopExtensionKey,
  type DesktopExtensionPreferenceChange,
  type DesktopExtensionRequest,
  type DesktopExtensionsAPI,
  type DesktopExtensionSnapshot,
} from "../../../shared/desktop-extension-types"
import { type IsolatedDocumentStore } from "../plugin-apps/isolated-documents"
import { ExtensionPreferences } from "./preferences"
import {
  checkedImage,
  firstFrame,
  hashAsset,
  importVisualAsset,
  storeBrandIcon,
  localVisualImage,
  readLocalImage,
} from "./start-visual-assets"

import {
  WindowSessions,
  abortSessionReads,
  acceptsSession,
  sessionPlacement,
  sessionDenied,
  type SessionBinding,
  type SessionDependencies,
  type SessionScope,
} from "./window-sessions"
import {
  readExtensionMessages,
  readExtensionSummary,
  readExtensionTool,
  requireSessionMessage,
  sessionToolPart,
} from "./session-access"

export interface ExtensionConnection {
  // Main's connection identity, also used by the 4A window session bindings.
  client: object
  // The trusted top document's ordinary credential lifetime.
  signal: AbortSignal
  readAccessId?: string
  pluginHost?(): Promise<InstanceHostTransport>
  storePath: string
  resources: Pick<VykorClient["desktopExtensions"], "catalog" | "readResource" | "subscribe">
  checkDaemonReplacement?(): void
}
interface Dependencies extends SessionDependencies {
  download?(input: import("../downloads/plugin-downloads").PluginDownload): Promise<boolean>
  pageEvent?(bindingId: string, data: object): void
  getConnection(owner: number): Promise<ExtensionConnection>
  defaultStorePath: string
  preferences: ExtensionPreferences
  documents: IsolatedDocumentStore
  ownerEpoch(id: number): number | undefined
  liveFrames?(id: number): number[]
  chooseFile(owner: number): Promise<string | null>
  changed(snapshot: DesktopExtensionSnapshot): void
}
type Input<K extends keyof DesktopExtensionsAPI> = Parameters<DesktopExtensionsAPI[K]>[0]
interface Authority {
  generation: number
  revision: number
  signal: AbortSignal
  sourceKey: string
  connection: ExtensionConnection
  entries: DesktopExtensionEntry[]
}
interface Binding extends SessionBinding {
  epoch: number
  mountedCapabilities: string[]
  handshaken: boolean
  lifetime?: AbortController
  activation?: ReturnType<typeof createPageActivation>
  calls?: Map<string, AbortController>
}
class CatalogOfflineError extends Error {
  constructor(cause: unknown) {
    super("desktop_extension_catalog_offline", { cause })
  }
}
function canCloseView(placement: DesktopExtensionEntry["placement"]): boolean {
  return (
    sessionPlacement(placement) ||
    placement === "shell.floating" ||
    placement === "settings.extension" ||
    placement === "main.page"
  )
}
const denied = (): never => {
  throw new Error("desktop_extension_unavailable")
}
function keyOf(entry: DesktopExtensionKey): DesktopExtensionKey {
  return { sourceKey: entry.sourceKey, pluginId: entry.pluginId, id: entry.id }
}

export class DesktopExtensionService {
  private readonly windowId = randomUUID()
  private menu?: AbortController
  private selection?: Input<"selectMessage"> & { token: unknown; expires: number }
  private readonly bindings = new Map<string, Binding>()
  // Closing a page ends its chooser. Selected files stay bound to the installation until done.
  private readonly downloads = new Map<string, {
    entry: DesktopExtensionEntry; page: AbortController; grant: AbortController
  }>()
  private readonly sessions: WindowSessions
  private disposed = false
  private generation = 0
  private connection?: ExtensionConnection
  private revision = -1
  private minRevision = -1
  private catalogEpoch = 0
  private catalogScope = new AbortController()
  private stream?: { stop: AbortController; ready: Promise<void> }
  private entries: DesktopExtensionEntry[] = []
  private settingsByPlugin: ApprovedDesktopCatalog["settingsByPlugin"] = {}
  private online = false
  private refreshing = false
  private pendingRead?: {
    signal: AbortSignal
    result: Promise<ApprovedDesktopCatalog>
  }
  private retry?: ReturnType<typeof setTimeout>
  private lastOwner?: number
  private sourceKey: string
  constructor(private readonly deps: Dependencies) {
    this.sessions = new WindowSessions(
      {
        ...deps,
        sessionChanged: (owner, id) => {
          if (!this.online || this.minRevision > this.revision || this.connection?.signal.aborted)
            return false
          return deps.sessionChanged?.(owner, id)
        },
      },
      () => this.bindings.values()
    )
    this.sourceKey = deps.preferences.sourceKey(deps.defaultStorePath)
  }

  private ownerEpoch(owner: number): number {
    if (this.disposed) return denied()
    return this.deps.ownerEpoch(owner) ?? denied()
  }
  private assertOwner(owner: number, epoch: number): void {
    if (this.ownerEpoch(owner) !== epoch) denied()
  }
  private source(source: string): void {
    if (source !== this.sourceKey) denied()
  }
  private assertAuthority(owner: number, epoch: number, auth: Authority): void {
    this.assertOwner(owner, epoch)
    if (
      auth.generation !== this.generation ||
      auth.signal.aborted ||
      auth.connection.signal.aborted ||
      !this.online ||
      auth.revision !== this.revision ||
      auth.revision < this.minRevision ||
      auth.sourceKey !== this.sourceKey
    )
      denied()
  }
  private currentSnapshot(): DesktopExtensionSnapshot {
    const saved = this.deps.preferences.read(this.sourceKey)
    const pluginSettings = Object.fromEntries(
      Object.keys(this.settingsByPlugin).map((id) => [
        id,
        this.settings(id, saved.prefs.pluginSettings ?? {}),
      ])
    )
    return {
      sourceKey: this.sourceKey,
      readAccessId: this.connection?.readAccessId,
      connectionGeneration: this.generation,
      reloadRequiredBindings: [...this.bindings.values()]
        .filter((binding) => binding.replaced)
        .map((binding) => binding.id),
      online: this.online,
      revision: this.revision,
      catalogEpoch: this.catalogEpoch,
      refreshing: this.refreshing,
      entries: this.entries,
      settingsByPlugin: this.settingsByPlugin,
      prefs: { ...saved.prefs, pluginSettings },
      localAssets: saved.localAssets.map(({ id, title }) => ({ id, title })),
    }
  }
  private publishSnapshot(): DesktopExtensionSnapshot {
    const snapshot = this.currentSnapshot()
    this.deps.changed(snapshot)
    return snapshot
  }
  private offline(connectionChanged = false, refreshing = false): void {
    this.invalidateCatalog()
    if (!refreshing) this.cancelDownloads()
    if (this.online || connectionChanged || this.refreshing !== refreshing) {
      this.online = false
      this.refreshing = refreshing
      this.publishSnapshot()
    }
    if (this.retry || this.lastOwner === undefined) return
    const owner = this.lastOwner
    this.retry = setTimeout(() => {
      this.retry = undefined
      if (this.deps.ownerEpoch(owner) !== undefined) void this.snapshot(owner).catch(() => {})
    }, 2500)
    this.retry.unref()
  }
  private invalidateCatalog(): void {
    this.catalogScope.abort()
    this.catalogScope = new AbortController()
    this.clearPendingHostReads()
  }
  private clearPendingHostReads(): void {
    for (const binding of this.bindings.values()) {
      abortSessionReads(binding)
      binding.page = undefined
      binding.action = undefined
    }
  }
  private readCatalog(
    connection: ExtensionConnection,
    signal: AbortSignal
  ): Promise<ApprovedDesktopCatalog> {
    const current = this.pendingRead
    if (current?.signal === signal) return current.result
    const read = {
      signal,
      result: connection.resources.catalog({
        signal: AbortSignal.any([signal, connection.signal, AbortSignal.timeout(10_000)]),
      }),
    }
    this.pendingRead = read
    return read.result.finally(() => {
      if (this.pendingRead === read) this.pendingRead = undefined
    })
  }
  private stopStream(): void {
    const stream = this.stream
    this.stream = undefined
    stream?.stop.abort()
  }
  private ensureStream(owner: number, connection: ExtensionConnection): Promise<void> {
    if (this.stream) return this.stream.ready
    const stop = new AbortController()
    const baseline = Promise.withResolvers<void>()
    const stream = (this.stream = { stop, ready: baseline.promise })
    const signal = AbortSignal.any([stop.signal, connection.signal])
    const timeout = setTimeout(() => stop.abort(), 10_000)
    timeout.unref()
    const end = () => {
      clearTimeout(timeout)
      baseline.reject(new CatalogOfflineError(signal.reason))
      if (this.stream !== stream) return
      this.stream = undefined
      this.offline()
      if (!connection.signal.aborted) connection.checkDaemonReplacement?.()
    }
    signal.addEventListener("abort", end, { once: true })
    if (signal.aborted) end()
    void (async () => {
      let first = true
      try {
        for await (const { revision } of connection.resources.subscribe({ signal })) {
          if (this.stream !== stream || signal.aborted) return
          const advanced = revision > Math.max(this.revision, this.minRevision)
          if (advanced) {
            this.minRevision = revision
            this.offline(false, !first)
          }
          if (first) {
            first = false
            clearTimeout(timeout)
            baseline.resolve()
          } else if (advanced) {
            void this.snapshot(owner).catch(() => {})
          }
        }
      } catch {
        // A new stream must establish a baseline before host calls can resume.
      } finally {
        signal.removeEventListener("abort", end)
        end()
      }
    })()
    return baseline.promise
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelDownloads()
    this.menu?.abort()
    this.generation++
    if (this.retry) clearTimeout(this.retry)
    this.retry = undefined
    this.lastOwner = undefined
    this.stopStream()
    this.invalidateCatalog()
    this.connection = undefined
    this.pendingRead = undefined
    for (const binding of this.bindings.values()) {
      abortSessionReads(binding)
      binding.lifetime?.abort()
      this.deps.documents.revoke(binding.id, false)
    }
    this.bindings.clear()
    this.sessions.refresh()
  }
  invalidateConnection(): void {
    if (this.disposed) return
    this.stopStream()
    for (const binding of this.bindings.values()) this.retire(binding)
    this.generation++
    this.connection = undefined
    this.revision = this.minRevision = -1
    this.offline(true)
  }
  private adopt(connection: ExtensionConnection): void {
    if (this.isCurrentConnection(connection)) return
    this.stopStream()
    this.invalidateCatalog()
    this.cancelDownloads()
    const nextKey = this.deps.preferences.sourceKey(connection.storePath)
    for (const binding of this.bindings.values()) this.retire(binding)
    if (nextKey !== this.sourceKey) {
      this.entries = []
      this.settingsByPlugin = {}
    }
    this.sourceKey = nextKey
    this.generation++
    this.revision = this.minRevision = -1
    this.connection = connection
    this.startActions(connection)
  }
  private isCurrentConnection(connection: ExtensionConnection): boolean {
    return (
      this.connection?.client === connection.client && this.connection.signal === connection.signal
    )
  }
  private async fresh(owner: number, epoch: number): Promise<Authority> {
    this.lastOwner = owner
    const before = this.generation
    const connection = await this.deps.getConnection(owner).catch((error) => {
      if (this.generation === before) this.offline()
      throw new CatalogOfflineError(error)
    })
    this.assertOwner(owner, epoch)
    if (
      connection.signal.aborted ||
      (before !== this.generation && !this.isCurrentConnection(connection))
    )
      return denied()
    this.adopt(connection)
    const generation = this.generation
    const ready = this.ensureStream(owner, connection)
    const stream = this.stream
    await ready
    this.assertOwner(owner, epoch)
    if (
      !stream ||
      this.stream !== stream ||
      generation !== this.generation ||
      connection.signal.aborted
    )
      return denied()
    const signal = this.catalogScope.signal
    const catalog = await this.readCatalog(connection, signal).catch((error) => {
      if (!signal.aborted && this.deps.ownerEpoch(owner) === epoch)
        this.offline(generation !== before)
      throw new CatalogOfflineError(error)
    })
    this.assertOwner(owner, epoch)
    if (
      signal.aborted ||
      connection.signal.aborted ||
      !Number.isSafeInteger(catalog.revision) ||
      catalog.revision < Math.max(this.revision, this.minRevision)
    )
      denied()
    const { entries, settingsByPlugin } = desktopExtensionEntries(catalog, this.sourceKey)
    const recovered = !this.online || this.minRevision > this.revision
    const contentChanged = JSON.stringify(this.entries) !== JSON.stringify(entries) ||
      JSON.stringify(this.settingsByPlugin) !== JSON.stringify(settingsByPlugin)
    const changed = recovered || this.revision !== catalog.revision || contentChanged
    // Resource verification can remove an entry without updating the installation record.
    if (catalog.revision === this.revision && contentChanged) this.catalogEpoch++
    if (catalog.revision > this.revision || contentChanged) this.clearPendingHostReads()
    this.entries = entries
    this.settingsByPlugin = settingsByPlugin
    if (this.retry) clearTimeout(this.retry)
    this.retry = undefined
    this.online = true
    this.refreshing = false
    this.revision = catalog.revision
    this.reconcile(entries)
    if (recovered) this.sessions.catalogAvailable(owner)
    if (changed) this.publishSnapshot()
    return {
      generation,
      revision: catalog.revision,
      signal,
      sourceKey: this.sourceKey,
      connection,
      entries,
    }
  }
  private cancelDownloads() {
    for (const { grant } of this.downloads.values()) grant.abort()
    this.downloads.clear()
  }
  private reconcile(entries: DesktopExtensionEntry[]): void {
    for (const { entry, grant } of this.downloads.values()) {
      const current = entries.find(candidate => desktopExtensionKey(candidate) === desktopExtensionKey(entry))
      if (!current || !sameExtensionDocument(entry, current) ||
        entry.installation?.source !== current.installation?.source ||
        !current.requiredCapabilities.includes("desktop:files.download") ||
        !current.approvedCapabilities.includes("desktop:files.download")) grant.abort()
    }
    for (const binding of this.bindings.values()) {
      const current = entries.find(
        (entry) => desktopExtensionKey(entry) === desktopExtensionKey(binding.entry)
      )
      if (
        !this.deps.documents.owns(binding.id, binding.owner) ||
        !current ||
        current.placement !== binding.entry.placement
      ) {
        this.retire(binding)
      } else if (binding.replaced || !sameExtensionDocument(binding.entry, current)) {
        // A replaced frame cannot rebuild with fewer grants. Remove any private content it rendered.
        if (
          binding.mountedCapabilities.some((cap) => !current.approvedCapabilities.includes(cap)) ||
          Object.entries(binding.entry.pageAI ?? {}).some(([alias, methods]) =>
            methods.some(method => !current.pageAI?.[alias]?.includes(method)))
        ) {
          this.retire(binding)
        } else {
          binding.lifetime?.abort()
          binding.replaced = true
          abortSessionReads(binding)
        }
      } else {
        // A running frame can lose grants, but cannot acquire newly granted access until remounted.
        binding.entry = {
          ...binding.entry,
          approvedCapabilities: binding.entry.approvedCapabilities.filter((cap) =>
            current.approvedCapabilities.includes(cap)
          ),
        }
        if (!this.granted(binding, "session.readContent")) abortSessionReads(binding)
        if (!this.canReadSession(binding)) binding.subscribed = false
      }
    }
    this.sessions.refresh()
  }
  private retire(binding: Binding): void {
    abortSessionReads(binding)
    binding.lifetime?.abort()
    this.downloads.get(binding.id)?.page.abort()
    this.bindings.delete(binding.id)
    this.deps.documents.revoke(binding.id)
    this.sessions.refresh()
  }
  async snapshot(owner: number): Promise<DesktopExtensionSnapshot> {
    const epoch = this.ownerEpoch(owner)
    try {
      await this.fresh(owner, epoch)
    } catch {
      this.assertOwner(owner, epoch)
    }
    return this.currentSnapshot()
  }
  private entry(entries: DesktopExtensionEntry[], key: DesktopExtensionKey): DesktopExtensionEntry {
    this.source(key.sourceKey)
    return entries.find((item) => item.pluginId === key.pluginId && item.id === key.id) ?? denied()
  }
  private async resource(
    auth: Authority,
    entry: DesktopExtensionEntry,
    resource: DesktopContributionResource
  ) {
    const data = await auth.connection.resources.readResource(
      {
        pluginId: entry.pluginId,
        scope: entry.scope,
        expectedPackageDigest: entry.packageDigest,
        resourceId: resource.resourceId,
        revision: auth.revision,
      },
      {
        signal: AbortSignal.any([auth.signal, auth.connection.signal, AbortSignal.timeout(10_000)]),
      }
    )
    if (
      data.resourceId !== resource.resourceId ||
      data.mimeType !== resource.mimeType ||
      data.sha256 !== resource.sha256 ||
      data.bytes.byteLength > 16 * 1024 * 1024 ||
      hashAsset(data.bytes) !== resource.sha256
    )
      denied()
    return data.bytes
  }
  async mount(owner: number, input: Input<"mount">) {
    const route = this.sessions.routeIdentity(owner),
      initial = this.deps.primarySession?.(owner)
    const epoch = this.ownerEpoch(owner),
      auth = await this.fresh(owner, epoch)
    const entry = this.entry(auth.entries, input.key)
    if (entry.component)
      throw new Error(
        "desktop_extension_native_component_unsupported: 当前宿主不支持在主页面执行插件组件。"
      )
    const resource = entry.html
    if (
      entry.mcpApp ||
      entry.packageDigest !== input.expectedPackageDigest ||
      resource?.mimeType !== "text/html" ||
      ![
        "start.visual",
        "shell.floating",
        "conversation.view",
        "tools.panel",
        "settings.extension",
        "main.page",
      ].includes(entry.placement) ||
      (entry.placement === "main.page" &&
        (auth.generation !== input.expectedConnectionGeneration || input.sessionId !== undefined))
    )
      return denied()
    const needsSession = sessionPlacement(entry.placement)
    const session = needsSession ? this.sessions.primary(owner, auth.connection.client) : undefined
    if (
      needsSession &&
      (!session ||
        initial?.token !== session.token ||
        this.sessions.routeIdentity(owner) !== route ||
        input.sessionId !== session.sessionId)
    )
      return sessionDenied()
    const bytes = await this.resource(auth, entry, resource)
    const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    await this.fresh(owner, epoch)
    this.assertAuthority(owner, epoch, auth)
    if (
      session &&
      (session.token !== this.sessions.primary(owner, auth.connection.client)?.token ||
        this.sessions.routeIdentity(owner) !== route)
    )
      return sessionDenied()
    const mountedEntry = this.entry(this.entries, input.key)
    if (!sameExtensionDocument(entry, mountedEntry)) return denied()
    // Register and save the binding synchronously while this authority and route are current.
    const key = desktopExtensionKey(entry)
    for (const binding of this.bindings.values()) {
      if (binding.owner === owner && binding.sessionId === session?.sessionId &&
          desktopExtensionKey(binding.entry) === key)
        return denied()
    }
    const { mountId, url } = this.deps.documents.register({
      ownerId: owner,
      connection: auth.connection.client,
      html,
      allowLocalDownloads: mountedEntry.approvedCapabilities.includes("desktop:files.download") &&
        mountedEntry.requiredCapabilities.includes("desktop:files.download"),
      sha256: resource.sha256,
    })
    this.bindings.set(mountId, {
      id: mountId,
      owner,
      epoch,
      client: auth.connection.client,
      entry: mountedEntry,
      mountedCapabilities: mountedEntry.approvedCapabilities,
      visible: !acceptsSession(mountedEntry),
      viewEpoch: 0,
      sessionId: session?.sessionId,
      handshaken: false,
      replaced: false,
    })
    return { bindingId: mountId, url }
  }
  private binding(owner: number, id: string): Binding {
    const live = this.deps.liveFrames?.(owner)
    if (live) this.deps.documents.pruneFrames(owner, live)
    const binding = this.bindings.get(id)
    if (
      !binding ||
      binding.owner !== owner ||
      binding.replaced ||
      binding.epoch !== this.ownerEpoch(owner) ||
      !this.deps.documents.owns(id, owner, binding.client, true)
    )
      return denied()
    return binding
  }
  async pluginAI(owner: number, input: Input<"pluginAI">) {
    const epoch = this.ownerEpoch(owner)
    const connection = await this.deps.getConnection(owner)
    const host = await connection.pluginHost?.()
    if (!host) return denied()
    this.assertOwner(owner, epoch)
    const result = await requestPluginAI(host, input, connection.signal)
    this.assertOwner(owner, epoch)
    return result
  }

  private startActions(connection: ExtensionConnection) {
    this.menu?.abort()
    this.selection = undefined
    if (!connection.pluginHost) return
    const controller = new AbortController()
    this.menu = controller
    const signal = AbortSignal.any([controller.signal, connection.signal])
    const send = (data: object) => {
      if (!signal.aborted) this.deps.pageEvent?.("", data)
    }
    void connection.pluginHost().then(host =>
      observeMessageActions(host, signal, send, this.windowId)
    ).catch(() => send({ event: "actions", actions: [] }))
  }

  async selectMessage(owner: number, input: Input<"selectMessage">) {
    const auth = await this.fresh(owner, this.ownerEpoch(owner))
    const session = this.sessions.primary(owner, auth.connection.client)
    if (!session || session.sessionId !== input.sessionId || input.connectionGeneration !== auth.generation) return denied()
    requireSessionMessage(session, input.messageId)
    const target = auth.entries.find(e => e.pluginId === input.pluginId && e.id === input.targetId &&
      e.packageDigest === input.packageDigest && e.pageServices && sessionPlacement(e.placement))
    if (!target) return denied()
    this.selection = { ...input, token: session.token, expires: Date.now() + 15000 }
    for (const binding of this.bindings.values()) {
      binding.activation?.clear()
      this.activateSelection(binding)
    }
  }

  private activateSelection(binding: Binding) {
    const next = this.selection
    if (!next || !binding.activation || !binding.visible || binding.replaced ||
        next.sessionId !== binding.sessionId || next.pluginId !== binding.entry.pluginId ||
        next.targetId !== binding.entry.id || next.packageDigest !== binding.entry.packageDigest) return
    this.selection = undefined
    const session = this.sessions.primary(binding.owner, binding.client)
    if (next.expires < Date.now() || !session || session.token !== next.token ||
        next.connectionGeneration !== this.generation || !this.connection?.readAccessId) return
    void binding.activation.select({ ...next, dataScopeId: this.connection.readAccessId }).catch(() => {})
  }

  private async attachPage(binding: Binding, connection: ExtensionConnection) {
    if (!binding.entry.pageServices || !connection.pluginHost) return
    const host = await connection.pluginHost()
    if (this.binding(binding.owner, binding.id) !== binding || !this.isCurrentConnection(connection)) return denied()
    const controller = new AbortController()
    const lifetime = AbortSignal.any([controller.signal, connection.signal])
    binding.lifetime = controller
    binding.activation = createPageActivation(host, binding.entry, lifetime, {
      ready: Promise.resolve(),
      isVisible: () => binding.visible && !binding.replaced && this.online && !lifetime.aborted,
      send: data => {
        if (!lifetime.aborted) this.deps.pageEvent?.(binding.id, data)
      },
    }, async (id, signal) => {
      signal.throwIfAborted()
      const session = this.sessions.capture(binding).session
      return !!session && !!requireSessionMessage(session, id)
    }, this.windowId)
  }

  async handshake(owner: number, { bindingId }: Input<"handshake">): Promise<"ready" | "offline"> {
    const binding = this.binding(owner, bindingId)
    if (binding.handshaken) return denied()
    try {
      const auth = await this.fresh(owner, binding.epoch)
      this.assertAuthority(owner, binding.epoch, auth)
      await this.attachPage(binding, auth.connection)
    } catch (error) {
      if (error instanceof CatalogOfflineError && this.binding(owner, bindingId) === binding)
        return "offline"
      throw error
    }
    if (binding !== this.binding(owner, bindingId) || binding.handshaken) denied()
    binding.handshaken = true
    return "ready"
  }
  release(owner: number, { bindingId }: Input<"release">): void {
    const binding = this.bindings.get(bindingId)
    if (!binding) return
    if (binding.owner !== owner) denied()
    this.retire(binding)
  }

  setSessionRoute(owner: number, input: Input<"setSessionRoute">) {
    this.ownerEpoch(owner)
    if (this.selection?.sessionId !== input.sessionId) this.selection = undefined
    for (const binding of this.bindings.values()) if (binding.sessionId !== input.sessionId) binding.activation?.clear()
    this.sessions.route(owner, input.sessionId)
  }
  setFrameVisible(owner: number, input: Input<"setFrameVisible">) {
    const binding = this.bindings.get(input.bindingId)
    if (!binding) return
    if (binding.owner !== owner || binding.epoch !== this.ownerEpoch(owner)) return denied()
    this.sessions.visible(binding, input.visible)
    if (input.visible) this.activateSelection(binding)
    else binding.activation?.clear()
  }
  private granted(binding: Binding, capability: string) {
    const cap = "desktop:" + capability
    return (
      binding.entry.requiredCapabilities.includes(cap) &&
      binding.entry.approvedCapabilities.includes(cap)
    )
  }
  private canReadSession(binding: Binding) {
    return (
      acceptsSession(binding.entry) &&
      (this.granted(binding, "session.readSummary") || this.granted(binding, "session.readContent"))
    )
  }
  async actionTarget(owner: number, input: Input<"actionTarget">) {
    const route = this.sessions.routeIdentity(owner),
      initial = this.deps.primarySession?.(owner)
    const epoch = this.ownerEpoch(owner),
      auth = await this.fresh(owner, epoch)
    this.assertAuthority(owner, epoch, auth)
    const action = this.entry(auth.entries, input.key)
    const primary = this.sessions.primary(owner, auth.connection.client)
    if (
      !primary ||
      primary.token !== initial?.token ||
      this.sessions.routeIdentity(owner) !== route ||
      primary.sessionId !== input.sessionId ||
      !action.targetId ||
      (action.placement !== "conversation.header.actions" &&
        !isDesktopComposerPlacement(action.placement))
    )
      return sessionDenied()
    const target = this.entry(auth.entries, { ...input.key, id: action.targetId })
    if (!sessionPlacement(target.placement)) return denied()
    return keyOf(target)
  }
  discardSessionAction(owner: number, input: Input<"discardSessionAction">) {
    const binding = this.bindings.get(input.bindingId)
    if (binding?.owner === owner && binding.action?.id === input.actionId)
      binding.action = undefined
  }
  private prepareInsert(binding: Binding, scope: SessionScope, text: unknown) {
    if (
      !this.granted(binding, "composer.insert") ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 32768
    )
      return sessionDenied()
    return this.reserveAction(binding, scope, { text })
  }
  private reserveAction(
    binding: Binding,
    scope: SessionScope,
    payload: { text: string } | { messageId: string }
  ) {
    if (!scope.session || binding.action) return sessionDenied()
    const actionId = randomUUID()
    binding.action = { id: actionId, scope, revision: this.revision, ...payload }
    return { actionId, sessionId: scope.session.sessionId }
  }
  async confirmSessionAction(owner: number, input: Input<"confirmSessionAction">) {
    const binding = this.binding(owner, input.bindingId)
    const pending = binding.action
    if (!pending || pending.id !== input.actionId) return sessionDenied()
    binding.action = undefined
    const signal = this.catalogScope.signal
    const auth = await this.fresh(owner, binding.epoch)
    this.assertAuthority(owner, binding.epoch, auth)
    const session = this.sessions.check(binding, pending.scope)
    if (
      !session ||
      signal.aborted ||
      pending.revision !== this.revision ||
      this.minRevision > pending.revision ||
      binding !== this.binding(owner, input.bindingId)
    )
      return sessionDenied()
    if (pending.messageId !== undefined) {
      if (
        !this.granted(binding, "session.readContent") ||
        !this.granted(binding, "navigation.revealMessage")
      )
        return sessionDenied()
      requireSessionMessage(session, pending.messageId)
      return { sessionId: session.sessionId, messageId: pending.messageId }
    }
    if (!this.granted(binding, "composer.insert") || pending.text === undefined)
      return sessionDenied()
    return { sessionId: session.sessionId, text: pending.text }
  }
  private fieldsFor(pluginId: string) {
    return Object.hasOwn(this.settingsByPlugin, pluginId) ? this.settingsByPlugin[pluginId] : []
  }
  private settings(
    pluginId: string,
    all = this.deps.preferences.read(this.sourceKey).prefs.pluginSettings ?? {}
  ) {
    const saved = Object.hasOwn(all, pluginId) ? all[pluginId] : undefined
    return Object.fromEntries(
      this.fieldsFor(pluginId).map((field) => [
        field.id,
        saved && Object.hasOwn(saved, field.id) && isDesktopSettingValue(field, saved[field.id])
          ? saved[field.id]
          : field.default,
      ])
    )
  }
  private saveSetting(pluginId: string, id: unknown, value: unknown) {
    if (typeof pluginId !== "string") return denied()
    const field = this.fieldsFor(pluginId).find((item) => item.id === id)
    if (!field || !isDesktopSettingValue(field, value)) throw new Error("设置字段或值无效。")
    this.deps.preferences.save(this.sourceKey, {
      kind: "setting",
      pluginId,
      id: field.id,
      value,
    })
    return this.publishSnapshot()
  }

  async request(owner: number, input: DesktopExtensionRequest): Promise<unknown> {
    const binding = this.binding(owner, input.bindingId)
    const { request } = input
    const method = request.method
    if (
      !binding.handshaken ||
      request.version !== 1 ||
      typeof request.id !== "string" ||
      request.id.length > 128 ||
      !request.id.length ||
      !isDesktopExtensionMethod(method)
    )
      return denied()
    const params =
      request.params === undefined ? {} : copyPluginAppJson(request.params, 256 * 1024 + 128)
    if (!params || typeof params !== "object" || Array.isArray(params)) return denied()
    // The renderer replaces the public Blob with a short-lived object URL before IPC.
    const allowed = method === "files.download" ? ["filename", "url"] : Object.keys(desktopExtensionMethodParameters[method])
    if (Object.keys(params).some((key) => !allowed.includes(key))) return denied()
    if (method === "cancel") {
      binding.calls?.get(request.id)?.abort()
      return
    }
    const scope = this.sessions.capture(binding)
    const generation = this.generation,
      revision = this.revision,
      authority = this.catalogScope.signal
    const auth = await this.fresh(owner, binding.epoch)
    const checkRequest = () => {
      this.assertAuthority(owner, binding.epoch, auth)
      if (
        generation !== auth.generation ||
        authority.aborted ||
        this.binding(owner, binding.id) !== binding ||
        this.revision !== revision ||
        this.minRevision > revision
      )
        return denied()
      const session = this.sessions.check(binding, scope)
      if (binding.sessionId && !session) return sessionDenied()
      return session
    }
    const session = checkRequest()
    switch (method) {
      case "files.download": {
        const { filename, url } = params
        if (!this.deps.download || !binding.visible || !input.surface.visible || !this.granted(binding, method) ||
          this.downloads.has(binding.id) || typeof url !== "string" ||
          typeof filename !== "string" || !filename.trim() || filename.length > 255) return denied()
        const page = new AbortController()
        const grant = new AbortController()
        this.downloads.set(binding.id, { entry: binding.entry, page, grant })
        const finished = () => { this.downloads.delete(binding.id) }
        let accepted = false
        try {
          accepted = await this.deps.download({
            url, filename, name: binding.entry.pluginDisplayName ?? binding.entry.title ?? binding.entry.pluginId,
            page: page.signal, signal: AbortSignal.any([grant.signal, auth.connection.signal]), finished,
          })
          return accepted
        } finally {
          if (!accepted) finished()
        }
      }
      case "ai.call":
      case "provide":
      case "reply":
      case "call": {
        const page = binding.activation
        if (!page || binding.lifetime?.signal.aborted || !binding.visible) return denied()
        const pending = binding.calls ??= new Map()
        if (pending.has(request.id) || pending.size >= 16) return denied()
        const controller = new AbortController()
        pending.set(request.id, controller)
        try {
          const signal = AbortSignal.any([controller.signal, authority, binding.lifetime!.signal])
          const result = method === "ai.call" ? await page.callAI(params, signal)
            : method === "call" ? await page.call(params, signal)
            : method === "provide" ? await page.provide(params) : await page.reply(params)
          signal.throwIfAborted()
          checkRequest()
          return result
        } finally { pending.delete(request.id) }
      }
      case "session.readSummary":
        if (!acceptsSession(binding.entry) || !this.granted(binding, "session.readSummary"))
          return sessionDenied()
        return session ? readExtensionSummary(session) : null
      case "session.readMessages":
        if (!session || !this.granted(binding, "session.readContent")) return sessionDenied()
        return readExtensionMessages(session, params, this.sessions.pageScope(binding, scope))
      case "session.readTool": {
        if (!session || !this.granted(binding, "session.readContent") || !session.getMessagePart)
          return sessionDenied()
        const part = sessionToolPart(session, params.messageId, params.partId)
        binding.reads ??= new AbortController()
        const signal = session.signal
          ? AbortSignal.any([binding.reads.signal, session.signal])
          : binding.reads.signal
        const detail = await session
          .getMessagePart(part.messageId, part.id, signal)
          .catch(sessionDenied)
        await this.fresh(owner, binding.epoch)
        const current = checkRequest()
        if (signal.aborted || !current || !this.granted(binding, "session.readContent"))
          return sessionDenied()
        return readExtensionTool(sessionToolPart(current, params.messageId, params.partId), detail)
      }
      case "session.subscribe":
        if (
          !this.canReadSession(binding) ||
          (params.active !== undefined && typeof params.active !== "boolean")
        )
          return sessionDenied()
        return this.sessions.subscribe(binding, params.active !== false)
      case "composer.insert":
        return this.prepareInsert(binding, scope, params.text)
      case "navigation.revealMessage": {
        if (
          !session ||
          !this.granted(binding, request.method) ||
          !this.granted(binding, "session.readContent")
        )
          return sessionDenied()
        const message = requireSessionMessage(session, params.messageId)
        return this.reserveAction(binding, scope, { messageId: message.id })
      }
      case "settings.read":
        return this.settings(binding.entry.pluginId)
      case "settings.write":
        if (binding.entry.placement !== "settings.extension") return denied()
        this.saveSetting(binding.entry.pluginId, params.id, params.value)
        return null
      case "host.describe": {
        const available = Object.entries(desktopExtensionMethodParameters).filter(([method]) => {
          if (["ai.call", "call", "provide", "reply", "cancel"].includes(method)) return false
          if (method === "files.download") return this.granted(binding, method)
          if (method === "session.readSummary" || method === "composer.insert")
            return acceptsSession(binding.entry) && this.granted(binding, method)
          if (method === "session.readMessages" || method === "session.readTool")
            return acceptsSession(binding.entry) && this.granted(binding, "session.readContent")
          if (method === "navigation.revealMessage")
            return (
              acceptsSession(binding.entry) &&
              this.granted(binding, method) &&
              this.granted(binding, "session.readContent")
            )
          if (method === "session.subscribe") return this.canReadSession(binding)
          if (method === "settings.write") return binding.entry.placement === "settings.extension"
          if (method === "view.close") return canCloseView(binding.entry.placement)
          return true
        })
        return {
          version: 1,
          placements: DESKTOP_PLACEMENTS,
          methods: available.map(([name]) => name),
          parameters: Object.fromEntries(available),
          placement: binding.entry.placement,
          capabilities: binding.entry.approvedCapabilities,
        }
      }
      case "context.read":
      case "context.subscribe": {
        const { theme, reducedMotion, page } = input.context
        if (
          !["light", "dark"].includes(theme) ||
          typeof reducedMotion !== "boolean" ||
          typeof page !== "string" ||
          !/^[a-z][a-z0-9-]{0,40}$/.test(page)
        )
          return denied()
        return {
          theme,
          reducedMotion,
          page,
          ...(acceptsSession(binding.entry) && {
            session: session && this.canReadSession(binding) ? { active: true } : null,
          }),
        }
      }
      case "surface.read":
      case "surface.subscribe": {
        const { width, height, pixelRatio, visible } = input.surface
        if (
          ![width, height, pixelRatio].every((n) => Number.isFinite(n) && n >= 0 && n <= 65536) ||
          typeof visible !== "boolean"
        )
          return denied()
        return {
          width,
          height,
          pixelRatio,
          visible,
          seed: hashAsset(Buffer.from(desktopExtensionKey(binding.entry))).slice(0, 16),
        }
      }
      case "state.read":
        return this.deps.preferences.readState(binding.entry, binding.sessionId)
      case "state.write":
        if (!Object.hasOwn(params, "value")) return denied()
        this.deps.preferences.writeState(binding.entry, params.value, binding.sessionId)
        return null
      case "view.close":
        if (!canCloseView(binding.entry.placement)) return denied()
        return { key: keyOf(binding.entry) }
      case "view.open": {
        if (typeof params.id !== "string") return denied()
        const target = this.entry(auth.entries, { ...keyOf(binding.entry), id: params.id })
        if (target.placement === "main.page")
          return { key: keyOf(target), expectedConnectionGeneration: auth.generation }
        if (
          target.placement !== "shell.floating" &&
          !(session && sessionPlacement(target.placement))
        )
          return denied()
        return { key: keyOf(target) }
      }
      default:
        return denied()
    }
  }

  async image(owner: number, input: Input<"image">): Promise<string | null> {
    if (input.kind !== "cover" && input.kind !== "image") return denied()
    const epoch = this.ownerEpoch(owner),
      auth = await this.fresh(owner, epoch)
    const entry = this.entry(auth.entries, input.key)
    const useFirstFrame =
      input.kind === "cover" && !entry.cover && entry.placement === "start.visual"
    const resource = useFirstFrame ? entry.image : entry[input.kind]
    if (!resource) return null
    const bytes = await this.resource(auth, entry, resource)
    let url = await checkedImage(bytes, resource.mimeType)
    if (useFirstFrame) url = "data:image/png;base64," + (await firstFrame(bytes)).toString("base64")
    const current = await this.fresh(owner, epoch)
    this.assertAuthority(owner, epoch, auth)
    if (!sameExtensionDocument(entry, this.entry(current.entries, input.key))) return denied()
    return url
  }
  async localImage(owner: number, input: Input<"localImage">): Promise<string | null> {
    const epoch = this.ownerEpoch(owner)
    this.source(input.sourceKey)
    if (input.kind !== "image" && input.kind !== "cover") return denied()
    const saved = this.deps.preferences.read(this.sourceKey)
    const asset = saved.localAssets.find((item) => item.id === input.id)
    const directory = join(this.deps.preferences.directory, "images")
    let result: string | null = null
    if (asset) result = await localVisualImage(directory, asset, input.kind)
    else if (saved.prefs.personalBrands?.some((item) => item.iconDigest === input.id)) {
      result = await readLocalImage(directory, input.id, "image/png")
    }
    this.assertOwner(owner, epoch)
    this.source(input.sourceKey)
    return result
  }
  async importStartVisual(owner: number, { sourceKey }: Input<"importStartVisual">) {
    const epoch = this.ownerEpoch(owner)
    this.source(sourceKey)
    const path = await this.deps.chooseFile(owner)
    this.assertOwner(owner, epoch)
    this.source(sourceKey)
    if (path) {
      const asset = await importVisualAsset(join(this.deps.preferences.directory, "images"), path)
      this.assertOwner(owner, epoch)
      this.source(sourceKey)
      this.deps.preferences.selectImported(sourceKey, asset)
      return this.publishSnapshot()
    }
    return this.currentSnapshot()
  }
  async savePreference(owner: number, input: Input<"savePreference">) {
    const epoch = this.ownerEpoch(owner),
      { change } = input
    this.source(input.sourceKey)
    if (change.kind === "setting") {
      const auth = await this.fresh(owner, epoch)
      this.assertAuthority(owner, epoch, auth)
      this.source(input.sourceKey)
      return this.saveSetting(change.pluginId, change.id, change.value)
    }
    if (change.kind === "saveBrand") {
      const name = typeof change.name === "string" && change.name.trim()
      if (!name || name.length > 80 || (change.id !== undefined && typeof change.id !== "string"))
        return denied()
      const digest =
        change.icon === null
          ? undefined
          : await storeBrandIcon(join(this.deps.preferences.directory, "images"), change.icon)
      this.assertOwner(owner, epoch)
      this.source(input.sourceKey)
      this.deps.preferences.savePersonalBrand(this.sourceKey, change.id, name, digest)
      return this.publishSnapshot()
    }
    let validated: Exclude<DesktopExtensionPreferenceChange, { kind: "saveBrand" }>
    if (change.kind === "startVisual" && (change.value === "builtin" || change.value === "hidden"))
      validated = change
    else if (
      change.kind === "startVisual" &&
      typeof change.value === "object" &&
      "localId" in change.value
    ) {
      if (
        !this.deps.preferences
          .read(this.sourceKey)
          .localAssets.some((item) => item.id === (change.value as { localId: string }).localId)
      )
        return denied()
      validated = { kind: change.kind, value: { localId: change.value.localId } }
    } else if (
      change.kind === "brand" &&
      change.value &&
      typeof change.value === "object" &&
      "localId" in change.value
    ) {
      const localId = change.value.localId
      if (
        !this.deps.preferences
          .read(this.sourceKey)
          .prefs.personalBrands?.some((brand) => brand.id === localId)
      )
        return denied()
      validated = { kind: "brand", value: { localId } }
    } else if (change.kind === "brand" && change.value === null) validated = change
    else {
      const key = change.kind === "floating" ? change.key : change.value
      if (!key || typeof key !== "object" || !("sourceKey" in key)) return denied()
      const layoutOnly =
        change.kind === "floating" &&
        change.open !== true &&
        this.deps.preferences.read(this.sourceKey).prefs.floating[desktopExtensionKey(key)]?.open
      const entries = layoutOnly ? this.entries : (await this.fresh(owner, epoch)).entries
      const entry = this.entry(entries, key)
      const placement = {
        startVisual: "start.visual",
        floating: "shell.floating",
        brand: "shell.brand",
      }[change.kind]
      if (entry.placement !== placement) return denied()
      if (change.kind === "floating") {
        const { rect, restore, open } = change
        if (
          rect &&
          (![rect.x, rect.y, rect.width, rect.height].every(
            (n) => Number.isFinite(n) && Math.abs(n) <= 65536
          ) ||
            rect.width <= 0 ||
            rect.height <= 0)
        )
          return denied()
        validated = {
          kind: "floating",
          key: keyOf(entry),
          rect: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          restore,
          open,
        }
      } else validated = { kind: change.kind, value: keyOf(entry) }
    }
    this.assertOwner(owner, epoch)
    this.source(input.sourceKey)
    this.deps.preferences.save(input.sourceKey, validated)
    return this.publishSnapshot()
  }
}
