import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { EventEmitter, on } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import sharp from "sharp"
import type { DesktopContributionCatalog, DesktopContributionEntry } from "@vykor/protocol"
import { DesktopExtensionChannels } from "@shared/desktop-extension-types"

import { DesktopExtensionService } from "../service"
import { ExtensionPreferences } from "../preferences"
import { hashAsset } from "../start-visual-assets"
import { DesktopExtensionDocumentStore } from "../documents"
import { WindowDocumentBudget } from "../../plugin-apps/isolated-documents"
import { PluginAppDocumentStore } from "../../plugin-apps/document-store"
import { desktopExtensionsIpc } from "../ipc"

const temporary: string[] = []
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const html = "<!DOCTYPE html><script>document.title='ready'</script>"
const resource = { resourceId: "timer:html", mimeType: "text/html" as const, sha256: hashAsset(Buffer.from(html)) }
const timer: DesktopContributionEntry = { id: "timer", pluginId: "clock", title: "Timer", version: "1", scope: "user", packageDigest: "1".repeat(64),
  placement: "shell.floating", html: resource, approvedCapabilities: ["desktop:render"], requiredCapabilities: ["desktop:render"] }
const context = { theme: "dark" as const, reducedMotion: true, page: "start" }
const surface = { visible: true, width: 100, height: 70, pixelRatio: 1, seed: "ignored" }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-ext-")); temporary.push(dir)
  const prefs = new ExtensionPreferences(join(dir, "prefs")), path = join(dir, "source.db")
  const revoked = vi.fn()
  const docs = new DesktopExtensionDocumentStore(new WindowDocumentBudget(), revoked)
  const state = { revision: 1, entries: [timer], storePath: path, client: {}, file: null as string | null, epoch: 0 }
  const read = vi.fn(async (): Promise<DesktopContributionCatalog> => ({ revision: state.revision, contributions: state.entries, settingsByPlugin: {}, diagnostics: [] }))
  const events = new EventEmitter()
  const grant = new AbortController()
  const subscribe = vi.fn(async function* ({ signal }: { signal?: AbortSignal } = {}) {
    const changes = on(events, "revision", { signal })
    try {
      yield { revision: state.revision }
      for await (const [revision] of changes) {
        if (revision === undefined) return
        yield { revision }
      }
    } finally { await changes.return?.() }
  })
  const getResource = vi.fn(async () => ({ ...resource, bytes: Buffer.from(html) }))
  const changed = vi.fn()
  const download = vi.fn<(input: import("../../downloads/plugin-downloads").PluginDownload) => Promise<boolean>>()
    .mockResolvedValue(true)
  const service = new DesktopExtensionService({
    download,
    defaultStorePath: path, documents: docs, preferences: prefs, changed, chooseFile: async () => state.file,
    getConnection: async () => ({
      client: state.client, signal: grant.signal, storePath: state.storePath,
      resources: { catalog: read, readResource: getResource, subscribe },
    }),
    ownerEpoch: (owner) => owner === 42 ? state.epoch : undefined,
  })
  const key = { sourceKey: prefs.sourceKey(path), pluginId: "clock", id: "timer" }
  const mount = () => service.mount(42, { key, expectedPackageDigest: state.entries[0]!.packageDigest })
  let nextFrameTreeNodeId = 7
  const serve = async (open = mount) => {
    const frame = await open()
    expect(docs.authorizeRequest({ url: frame.url, method: "GET", resourceType: "subFrame", ownerId: 42, frameTreeNodeId: nextFrameTreeNodeId++,
      parentFrameTreeNodeId: 1, mainFrameTreeNodeId: 1 })).toBe(true)
    expect(await docs.respond(new Request(frame.url)).text()).toContain(html.slice(15))
    return frame
  }
  const activate = async (open = mount) => {
    const frame = await serve(open)
    await expect(service.handshake(42, frame)).resolves.toBe("ready")
    return frame
  }
  const request = (bindingId: string, method: string, params?: unknown) =>
    service.request(42, { bindingId, request: { version: 1, id: "one", method, params }, context, surface })
  const notify = (revision?: number) => { events.emit("revision", revision) }
  return { dir, key, docs, prefs, service, download, state, mount, serve, activate, request, read, getResource, changed, revoked, notify, subscribe, grant }
}

it("reads the cached appearance source without registering a different data location", () => {
  const f = fixture()
  const sourcesFile = join(f.prefs.directory, "sources.json")
  const savedSources = readFileSync(sourcesFile, "utf8")
  expect(f.prefs.sourceKey(f.state.storePath, false)).toBe(f.key.sourceKey)
  const anotherStore = join(f.dir, "other.db")
  expect(f.prefs.sourceKey(anotherStore, false)).toBeUndefined()
  expect(readFileSync(sourcesFile, "utf8")).toBe(savedSources)
  f.service.dispose()
})

it("publishes a settings-only change to the catalog even when the installation revision is unchanged", async () => {
  const f = fixture()
  const previous = await f.service.snapshot(42)
  const fields = [{ id: "compact", title: "Compact", type: "boolean" as const, default: false }]
  f.read.mockResolvedValue({ revision: 1, contributions: [timer], settingsByPlugin: { clock: fields }, diagnostics: [] })
  f.changed.mockClear()
  const next = await f.service.snapshot(42)
  expect(f.changed).toHaveBeenCalledOnce()
  expect(f.changed).toHaveBeenCalledWith(next)
  expect(next.revision).toBe(previous.revision)
  expect(next.catalogEpoch).not.toBe(previous.catalogEpoch)
  expect(next.prefs.pluginSettings).toEqual({ clock: { compact: false } })
  f.service.dispose()
})

it("retires the original document after an AI grant is removed, even with identical HTML", async () => {
  const f = fixture()
  f.state.entries = [{ ...timer, pageAI: { model: ["generate"] } }]
  const frame = await f.activate()
  f.state.revision++
  f.state.entries = [timer]
  await f.service.snapshot(42)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
  expect(f.revoked).toHaveBeenCalledExactlyOnceWith(frame.bindingId, 42)
  f.service.dispose()
})

it("revokes an unavailable document and announces a new catalog epoch at the same revision", async () => {
  const f = fixture()
  const frame = await f.activate()
  const previous = await f.service.snapshot(42)
  f.state.entries = []

  const next = await f.service.snapshot(42)

  expect(next.revision).toBe(previous.revision)
  expect(next.catalogEpoch).not.toBe(previous.catalogEpoch)
  expect(next.entries).toEqual([])
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
  expect(f.revoked).toHaveBeenCalledExactlyOnceWith(frame.bindingId, 42)
  f.service.dispose()
})

it("clears plugin setting definitions and values when switching to another source while offline", async () => {
  const f = fixture()
  const fields = [{ id: "compact", title: "Compact", type: "boolean" as const, default: false }]
  f.read.mockImplementation(async () => ({
    revision: f.state.revision, contributions: f.state.entries, settingsByPlugin: { clock: fields }, diagnostics: [],
  }))
  const frame = await f.activate()
  const change = { kind: "setting" as const, pluginId: f.key.pluginId, id: "compact", value: true }
  const first = await f.service.savePreference(42, { sourceKey: f.key.sourceKey, change })
  expect(first.settingsByPlugin).toEqual({ clock: fields })
  expect(first.prefs.pluginSettings).toEqual({ clock: { compact: true } })
  f.service.invalidateConnection()
  f.state.client = {}
  f.state.storePath = join(f.dir, "other.db")
  f.read.mockRejectedValueOnce(new Error("offline"))
  f.changed.mockClear()
  const offline = await f.service.snapshot(42)
  expect(f.changed).toHaveBeenCalledExactlyOnceWith(offline)
  expect(offline.online).toBe(false)
  expect(offline.settingsByPlugin).toEqual({})
  expect(offline.prefs.pluginSettings).toEqual({})
  const second = await f.service.snapshot(42)
  expect(second.settingsByPlugin).toEqual({ clock: fields })
  expect(second.prefs.pluginSettings).toEqual({ clock: { compact: false } })
  await expect(f.request(frame.bindingId, "settings.read")).rejects.toThrow()
  await expect(f.service.savePreference(42, { sourceKey: f.key.sourceKey, change })).rejects.toThrow()
  f.service.dispose()
})

const workbench: DesktopContributionEntry = {
  ...timer, placement: "main.page", navigation: { position: "sidebar", icon: "layout-dashboard" },
}
it("checks the page grant and keeps watching a chosen download after unmount", async () => {
  const f = fixture()
  const caps = ["desktop:render", "desktop:files.download"]
  const entry = { ...workbench, requiredCapabilities: caps }
  const open = async () => {
    const snapshot = await f.service.snapshot(42)
    return f.activate(() => f.service.mount(42, {
      key: f.key, expectedPackageDigest: entry.packageDigest, expectedConnectionGeneration: snapshot.connectionGeneration,
    }))
  }
  const save = (bindingId: string) => f.request(bindingId, "files.download", {
    filename: "report.csv", url: "blob:https://app.example/6dad45df-81e4-4420-b2af-b6fd93c4e950",
  })
  f.state.entries = [entry]
  const denied = await open()
  await expect(save(denied.bindingId)).rejects.toThrow()
  f.service.release(42, denied)
  f.state.entries = [{ ...entry, approvedCapabilities: caps }]
  const frame = await open()
  f.service.setFrameVisible(42, { ...frame, visible: false })
  await expect(save(frame.bindingId)).rejects.toThrow()
  f.service.setFrameVisible(42, { ...frame, visible: true })
  await expect(save(frame.bindingId)).resolves.toBe(true)
  await expect(save(frame.bindingId)).rejects.toThrow()
  expect(f.download).toHaveBeenCalledOnce()
  const [{ page, signal }] = f.download.mock.calls[0]!
  f.service.release(42, frame)
  expect(page.aborted).toBe(true)
  expect(signal.aborted).toBe(false)
  f.state.entries = [entry]
  f.notify(++f.state.revision)
  await vi.waitFor(() => expect(signal.aborted).toBe(true))
  f.service.dispose()
})

it("opens the declared workbench in window scope and revokes it on a same-source reconnection", async () => {
  const f = fixture()
  f.state.entries = [workbench, { ...workbench, id: "foreign", pluginId: "other" }]
  f.service.setSessionRoute(42, { sessionId: "conversation" })
  const snapshot = await f.service.snapshot(42)
  const input = { key: f.key, expectedPackageDigest: workbench.packageDigest, expectedConnectionGeneration: snapshot.connectionGeneration }
  await expect(f.mount()).rejects.toThrow()
  await expect(f.service.mount(42, { ...input, sessionId: "conversation" })).rejects.toThrow()
  const frame = await f.activate(() => f.service.mount(42, input))
  const description = await f.request(frame.bindingId, "host.describe") as { methods: string[]; placements: string[] }
  expect(description.placements).toContain("main.page")
  expect(description.methods).toContain("view.close")
  expect(description.methods).not.toContain("session.readSummary")
  await expect(f.request(frame.bindingId, "context.read")).resolves.toEqual(context)
  await expect(f.request(frame.bindingId, "session.readMessages")).rejects.toThrow()
  await expect(f.request(frame.bindingId, "view.open", { id: "foreign" })).rejects.toThrow()
  await expect(f.request(frame.bindingId, "view.open", { id: workbench.id })).resolves.toEqual({
    key: f.key, expectedConnectionGeneration: snapshot.connectionGeneration,
  })
  await expect(f.request(frame.bindingId, "view.close")).resolves.toEqual({ key: f.key })
  await f.request(frame.bindingId, "state.write", { value: { compact: true } })

  f.state.client = {}
  const next = await f.service.snapshot(42)
  expect(next.sourceKey).toBe(snapshot.sourceKey)
  expect(next.connectionGeneration).toBeGreaterThan(snapshot.connectionGeneration)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
  await expect(f.request(frame.bindingId, "view.close")).rejects.toThrow()
  await expect(f.service.mount(42, input)).rejects.toThrow()
  const reopened = await f.activate(() => f.service.mount(42, { ...input, expectedConnectionGeneration: next.connectionGeneration }))
  await expect(f.request(reopened.bindingId, "state.read")).resolves.toEqual({ compact: true })
})

it("drops delayed workbench bytes when another data source has an identical workbench", async () => {
  const f = fixture()
  f.state.entries = [workbench]
  const snapshot = await f.service.snapshot(42)
  const entered = deferred<void>(), ready = deferred<void>()
  f.getResource.mockImplementationOnce(async () => {
    entered.resolve()
    await ready.promise
    return { ...resource, bytes: Buffer.from(html) }
  })
  const input = { key: f.key, expectedPackageDigest: workbench.packageDigest, expectedConnectionGeneration: snapshot.connectionGeneration }
  const first = f.service.mount(42, input)
  await entered.promise
  f.service.invalidateConnection()
  f.state.client = {}
  f.state.storePath = join(f.dir, "other-source.db")
  const next = await f.service.snapshot(42)
  ready.resolve()
  await expect(first).rejects.toThrow()
  expect(next.sourceKey).not.toBe(snapshot.sourceKey)
  const nextKey = { ...f.key, sourceKey: next.sourceKey }
  const second = await f.activate(() => f.service.mount(42, { ...input, key: nextKey, expectedConnectionGeneration: next.connectionGeneration }))
  await expect(f.request(second.bindingId, "view.close")).resolves.toEqual({ key: nextKey })
})

it("revokes a floating page when the main connection is replaced in the same library", async () => {
  const f = fixture()
  const frame = await f.activate()
  f.state.client = {}
  await f.service.snapshot(42)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
  await expect(f.request(frame.bindingId, "state.read")).rejects.toThrow()
})

it("registers a document only once when the same window opens it concurrently", async () => {
  const f = fixture()
  const results = await Promise.allSettled([f.mount(), f.mount()])
  expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"])
  f.service.dispose()
})

it("returns only host metadata through the trusted snapshot IPC", async () => {
  const f = fixture()
  const owner = { id: 42, mainFrame: { url: "vykor-desktop://app/index.html" }, isDestroyed: () => false }
  const snapshot = desktopExtensionsIpc(() => f.service)
    .register({ paths: {}, windowManager: { getMain: () => ({ webContents: owner }) } } as never)
    .find((item) => item.channel === DesktopExtensionChannels.snapshot)!
  try {
    const result = await snapshot.handler({ sender: owner, senderFrame: owner.mainFrame } as never)
    expect(result).toMatchObject({ online: true, sourceKey: f.key.sourceKey, prefs: expect.any(Object) })
    expect(result).not.toHaveProperty("entries")
    expect(result).not.toHaveProperty("settingsByPlugin")
  } finally { f.service.dispose() }
})

it("requires the main window, its actual child document and a single handshake", async () => {
  const f = fixture()
  const owner = { id: 42, mainFrame: {}, isDestroyed: () => false }
  const [ipc] = desktopExtensionsIpc(() => f.service).register({ windowManager: { getMain: () => ({ webContents: owner }) } } as never)
  expect(() => ipc.handler({ sender: owner, senderFrame: {} } as never)).toThrow("owner")
  expect(() => ipc.handler({ sender: { ...owner }, senderFrame: owner.mainFrame } as never)).toThrow("owner")
  const frame = await f.mount()
  await expect(f.service.handshake(42, frame)).rejects.toThrow()
  expect(f.docs.authorizeRequest({ ownerId: 123, url: frame.url, method: "GET", resourceType: "subFrame", parentFrameTreeNodeId: 1, mainFrameTreeNodeId: 1, frameTreeNodeId: 9 })).toBe(false)
  f.service.release(42, frame)
  const active = await f.activate()
  await expect(f.service.handshake(42, active)).rejects.toThrow()
  expect(() => f.service.release(99, active)).toThrow()
  await expect(f.request(active.bindingId, "view.open", { id: "timer", pluginId: "other" })).rejects.toThrow()
  await expect(f.request(active.bindingId, "state.read", { sessionId: "other" })).rejects.toThrow()
  await expect(f.request(active.bindingId, "view.open", { id: "timer" })).resolves.toEqual({ key: f.key })
  await expect(f.request(active.bindingId, "context.read")).resolves.toEqual(context)
})
it("shares the window budget, retains the Apps session limit, and returns capacity on close", () => {
  const budget = new WindowDocumentBudget(), apps = new PluginAppDocumentStore(undefined, budget), ext = new DesktopExtensionDocumentStore(budget)
  const doc = { ownerId: 42, connection: {}, html, sha256: resource.sha256 }
  for (let i = 0; i < 4; i++) apps.register({ ...doc, sessionId: "s", appId: String(i) })
  expect(() => apps.register({ ...doc, sessionId: "s", appId: "five" })).toThrow("capacity")
  for (let i = 0; i < 4; i++) ext.register(doc)
  expect(() => apps.register({ ...doc, sessionId: "other", appId: "one" })).toThrow("capacity")
  expect(() => ext.register(doc)).toThrow("capacity")
  ext.revokeOwner(42)
  expect(apps.register({ ...doc, sessionId: "other", appId: "one" }).url).toContain("vykor-plugin-app")
})
it("keeps a served document available for handshake after a temporary catalog outage", async () => {
  const f = fixture()
  const frame = await f.serve()
  f.read.mockRejectedValueOnce(new Error("offline"))
  await expect(f.service.handshake(42, frame)).resolves.toBe("offline")
  await expect(f.request(frame.bindingId, "state.read")).rejects.toThrow()
  expect(f.docs.owns(frame.bindingId, 42)).toBe(true)
  await expect(f.service.handshake(42, frame)).resolves.toBe("ready")
  await expect(f.request(frame.bindingId, "state.read")).resolves.toBeNull()
})
it("checks the resource digest and stops host calls after an identical-HTML package is replaced", async () => {
  const f = fixture()
  f.getResource.mockResolvedValueOnce({ ...resource, bytes: Buffer.from("changed") })
  await expect(f.mount()).rejects.toThrow()
  const frame = await f.activate()
  f.state.entries = [{ ...timer, packageDigest: "2".repeat(64) }]; f.state.revision++
  await f.service.snapshot(42)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(true)
  await expect(f.request(frame.bindingId, "state.write", { value: 7 })).rejects.toThrow()
  f.state.entries = [{ ...timer, approvedCapabilities: [] }]; f.state.revision++
  await f.service.snapshot(42)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
})
it.each(["at upgrade", "after upgrade", "after rollback", "before upgrade"] as const)(
  "revokes the old document when an optional capability is removed %s", async (when) => {
    const f = fixture()
    const capabilities = ["desktop:render", "desktop:session.readContent"]
    const original = { ...timer, requiredCapabilities: capabilities, approvedCapabilities: capabilities }
    const upgrade = { ...original, version: "2", packageDigest: "2".repeat(64) }
    f.state.entries = [original]
    const frame = await f.activate()
    if (when !== "at upgrade") {
      f.state.entries = [when === "before upgrade" ? { ...original, approvedCapabilities: ["desktop:render"] } : upgrade]
      f.state.revision++
      await f.service.snapshot(42)
      expect(f.docs.owns(frame.bindingId, 42)).toBe(true)
      if (when === "before upgrade") await expect(f.request(frame.bindingId, "state.read")).resolves.toBeNull()
      else await expect(f.request(frame.bindingId, "state.read")).rejects.toThrow()
    }
    f.state.entries = [{ ...(when === "after rollback" ? original : upgrade), approvedCapabilities: ["desktop:render"] }]
    f.state.revision++
    await f.service.snapshot(42)
    expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(frame.bindingId, 42)
    await expect(f.activate()).resolves.toHaveProperty("bindingId")
  }
)
it("publishes one verified snapshot per catalog change and keeps a rolled-back workbench paused", async () => {
  const f = fixture()
  f.state.entries = [workbench]
  const { connectionGeneration } = await f.service.snapshot(42)
  const { bindingId } = await f.activate(() => f.service.mount(42, {
    key: f.key, expectedPackageDigest: workbench.packageDigest, expectedConnectionGeneration: connectionGeneration,
  }))
  f.read.mockClear()
  f.changed.mockClear()
  for (const entry of [{ ...workbench, version: "2", packageDigest: "2".repeat(64) }, workbench]) {
    f.state.entries = [entry]
    f.notify(++f.state.revision)
    await vi.waitFor(() => expect(f.changed).toHaveBeenLastCalledWith(expect.objectContaining({
      revision: f.state.revision, reloadRequiredBindings: [bindingId],
    })))
  }
  expect(f.read).toHaveBeenCalledTimes(2)
  expect(f.changed.mock.calls.map(([snapshot]) => snapshot.online)).toEqual([false, true, false, true])
  expect(f.docs.owns(bindingId, 42)).toBe(true)
  await expect(f.request(bindingId, "state.read")).rejects.toThrow()
})
it("checks the catalog once per ordinary request and advertises only supported start visual methods", async () => {
  const f = fixture()
  f.state.entries = [{ ...timer, placement: "start.visual" }]
  const { bindingId } = await f.activate()
  f.read.mockClear()
  const description = await f.request(bindingId, "host.describe") as { methods: string[]; parameters: Record<string, unknown> }
  expect(f.read).toHaveBeenCalledTimes(1)
  expect(description.methods).not.toContain("view.close")
  expect(description.parameters).not.toHaveProperty(["view.close"])
  await expect(f.request(bindingId, "view.close")).rejects.toThrow()
  await expect(f.request(bindingId, "surface.read")).resolves.toMatchObject({ visible: true })
  await expect(f.request(bindingId, "state.write", { value: 1 })).resolves.toBeNull()
  expect(f.read).toHaveBeenCalledTimes(4)
})
it("rejects an operation pending across a connection change and keeps source preferences separate", async () => {
  const f = fixture(), frame = await f.activate()
  await f.request(frame.bindingId, "state.write", { value: { count: 2 } })
  const read = deferred<DesktopContributionCatalog>()
  const started = deferred<void>()
  f.read.mockImplementationOnce(() => { started.resolve(); return read.promise })
  const pending = f.request(frame.bindingId, "state.read")
  await started.promise
  f.service.invalidateConnection()
  f.state.client = {}; f.state.storePath = join(f.dir, "another.db")
  const next = await f.service.snapshot(42)
  expect(next.sourceKey).not.toBe(f.key.sourceKey)
  expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
  read.resolve({ revision: 1, contributions: [timer], settingsByPlugin: {}, diagnostics: [] })
  await expect(pending).rejects.toThrow()
})
it("rechecks revision before delivering a pending request and cannot resurrect an invalidated catalog", async () => {
  const f = fixture(), frame = await f.activate()
  const seen = deferred<void>(), late = deferred<DesktopContributionCatalog>()
  f.read.mockImplementationOnce(() => { seen.resolve(); return late.promise })
  const pending = f.request(frame.bindingId, "state.write", { value: "late" })
  await seen.promise
  f.state.entries = []; f.state.revision = 2
  f.notify(2)
  await vi.waitFor(() => expect(f.docs.owns(frame.bindingId, 42)).toBe(false))
  late.resolve({ revision: 1, contributions: [timer], settingsByPlugin: {}, diagnostics: [] })
  await expect(pending).rejects.toThrow()
  expect(f.prefs.readState({ ...timer, ...f.key })).toBeNull()
})
it("discards pending writes across revised grants even if the final catalog entry matches", async () => {
  const f = fixture(), frame = await f.activate(), changed = deferred<void>(), late = deferred<DesktopContributionCatalog>()
  f.read.mockImplementationOnce(() => { changed.resolve(); return late.promise })
  const pending = f.request(frame.bindingId, "state.write", { value: "old" })
  await changed.promise
  f.state.revision = 3
  late.resolve({ revision: 3, contributions: [timer], settingsByPlugin: {}, diagnostics: [] })
  await expect(pending).rejects.toThrow()
  expect(f.prefs.readState({ ...timer, ...f.key })).toBeNull()
  await expect(f.request(frame.bindingId, "state.write", { value: "new" })).resolves.toBeNull()
})
it("quietly releases documents, cancels retries and discards late callbacks during shutdown", async () => {
  const f = fixture(), frame = await f.activate()
  vi.useFakeTimers()
  try {
    f.service.invalidateConnection()
    expect(vi.getTimerCount()).toBe(1)
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(frame.bindingId, 42)
    f.revoked.mockClear()
    const started = deferred<void>(), late = deferred<DesktopContributionCatalog>()
    f.read.mockImplementationOnce(() => { started.resolve(); return late.promise })
    const pending = f.service.snapshot(42)
    await started.promise
    f.changed.mockClear()
    f.service.dispose()
    f.service.invalidateConnection()
    f.notify(2)
    late.resolve({ revision: 2, contributions: [timer], settingsByPlugin: {}, diagnostics: [] })
    await expect(pending).rejects.toThrow()
    expect(f.docs.owns(frame.bindingId, 42)).toBe(false)
    expect(f.changed).not.toHaveBeenCalled()
    expect(f.revoked).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it("keeps the document during stream loss, rechecks before resuming and drops old reads", async () => {
  const f = fixture()
  const frame = await f.activate()
  const started = deferred<void>(), result = deferred<DesktopContributionCatalog>()
  f.read.mockImplementationOnce(() => { started.resolve(); return result.promise })
  const old = f.request(frame.bindingId, "state.write", { value: "late" })
  const rejected = expect(old).rejects.toThrow()
  await started.promise
  f.notify()
  await vi.waitFor(() => expect(f.changed).toHaveBeenLastCalledWith(expect.objectContaining({ online: false })))
  expect(f.docs.owns(frame.bindingId, 42)).toBe(true)
  await expect(f.service.snapshot(42)).resolves.toMatchObject({ online: true, revision: 1 })
  expect(f.subscribe).toHaveBeenCalledTimes(2)
  result.resolve({ revision: 1, contributions: [timer], settingsByPlugin: {}, diagnostics: [] })
  await rejected
  await expect(f.request(frame.bindingId, "state.read")).resolves.toBeNull()
})
it("returns an offline snapshot when the first catalog subscription fails and recovers on retry", async () => {
  const f = fixture()
  f.subscribe.mockImplementationOnce(async function* () {
    throw new Error("catalog revision stream is unavailable")
  })

  await expect(f.service.snapshot(42)).resolves.toMatchObject({ online: false })
  expect(f.read).not.toHaveBeenCalled()
  await expect(f.service.snapshot(42)).resolves.toMatchObject({ online: true, revision: 1 })
  expect(f.read).toHaveBeenCalledOnce()
})

it("coalesces simultaneous catalog reads and fetches again after the response", async () => {
  const f = fixture()
  await Promise.all([f.service.snapshot(42), f.service.snapshot(42)])
  expect(f.read).toHaveBeenCalledTimes(1)
  await f.service.snapshot(42)
  expect(f.read).toHaveBeenCalledTimes(2)
})
it("keeps the earlier file and reports an error when committing a preference fails", () => {
  const f = fixture(), entry = { ...timer, ...f.key }
  f.prefs.writeState(entry, "saved")
  const failing = new ExtensionPreferences(f.prefs.directory, () => { throw new Error("rename failed") })
  expect(() => failing.writeState(entry, "unsaved")).toThrow("rename failed")
  expect(f.prefs.readState(entry)).toBe("saved")
})
it("limits the aggregate state of a plugin and keeps the previously committed state on failure", async () => {
  const f = fixture(), entry = { ...timer, ...f.key }
  f.prefs.writeState(entry, "a".repeat(130_000))
  expect(() => f.prefs.writeState({ ...entry, id: "second" }, "b".repeat(150_000))).toThrow("quota")
  expect(f.prefs.readState(entry)).toHaveLength(130_000)
  expect(f.prefs.readState({ ...entry, version: "v2" })).toBeNull()
})
it("charges only the current plugin version and each view's current state format", () => {
  const f = fixture(), old = { ...timer, ...f.key }
  const large = "a".repeat(140 * 1024)
  f.prefs.writeState(old, large)
  const next = { ...old, version: "2" }
  expect(f.prefs.readState(next)).toBeNull()
  expect(() => f.prefs.writeState(next, "x".repeat(270 * 1024))).toThrow("quota")
  expect(f.prefs.readState(old)).toBe(large)
  f.prefs.writeState(next, large, "first")
  expect(f.prefs.readState(old)).toBeNull()
  f.prefs.writeState(next, "second", "second")
  expect(f.prefs.readState(next, "first")).toBe(large)
  expect(f.prefs.readState(next, "second")).toBe("second")
  const other = { ...next, id: "another" }
  f.prefs.writeState(other, "keep")
  const revised = { ...next, stateVersion: 2 }
  expect(f.prefs.readState(revised, "first")).toBeNull()
  f.prefs.writeState(revised, large, "first")
  expect(f.prefs.readState(next, "second")).toBeNull()
  expect(f.prefs.readState(other)).toBe("keep")
})
it("retains the copied picture and first frame after moving the source; invalid input preserves the selection", async () => {
  const f = fixture(), source = join(f.dir, "start.png")
  await sharp({ create: { width: 3, height: 2, channels: 4, background: "#fedcba" } }).png().toFile(source)
  f.state.file = source
  const result = await f.service.importStartVisual(42, f.key)
  const [{ id }] = result.localAssets
  renameSync(source, join(f.dir, "moved.png"))
  for (const kind of ["image", "cover"] as const) {
    expect(await f.service.localImage(42, { sourceKey: f.key.sourceKey, id, kind })).toMatch(/^data:image\/png;base64,/)
  }
  writeFileSync(source, "invalid")
  await expect(f.service.importStartVisual(42, f.key)).rejects.toThrow()
  expect(f.prefs.read(f.key.sourceKey).prefs.startVisual).toEqual({ localId: id })
})

it("keeps a personal brand and its checked icon in its source across selection and editing", async () => {
  const f = fixture()
  const {sourceKey} = f.key
  const icon = "data:image/png;base64," + (await sharp({create:{width:12,height:12,channels:4,background:"#563412"}}).png().toBuffer()).toString("base64")
  const save = (change: Parameters<typeof f.service.savePreference>[1]["change"]) =>
    f.service.savePreference(42,{sourceKey,change})
  const snapshot = await save({kind:"saveBrand",name:"墨室",icon})
  const brand = snapshot.prefs.personalBrands![0]!
  expect(snapshot.prefs.brand).toEqual({localId:brand.id})
  const loadIcon = () => f.service.localImage(42, {sourceKey, id:brand.iconDigest!, kind:"image"})
  expect(await loadIcon()).toMatch(/^data:image\/png;base64,/)
  await expect(save({kind:"saveBrand",id:brand.id,name:"不应保存",icon:"https://invalid/img.png"})).rejects.toThrow()
  expect(f.prefs.read(sourceKey).prefs.personalBrands).toEqual([brand])
  await save({kind:"brand",value:null})
  await expect(save({kind:"brand",value:{localId:"unknown"}})).rejects.toThrow()
  await save({kind:"brand",value:{localId:brand.id}})
  const edited = await save({kind:"saveBrand",id:brand.id,name:"墨室二号",icon:null})
  expect(edited.prefs.personalBrands).toEqual([{id:brand.id,name:"墨室二号"}])
  expect(await loadIcon()).toBeNull()
})
