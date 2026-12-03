// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouter,
  useRouterState,
} from "@tanstack/react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AppearanceProvider } from "@renderer/components/appearance/appearance-provider"
import { Route as WorkbenchRoute } from "@renderer/routes/_main.workbench.$contributionKey"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  emptySessionView,
  resetDesktopSessionStore,
} from "@renderer/stores/desktop-session/store-test-fixtures"
import {
  desktopExtensionKey,
  desktopExtensionHostSnapshot,
  type DesktopExtensionEntry,
  type DesktopExtensionHostSnapshot,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { DesktopExtensionsProvider } from "../../../shell/desktop-extensions/provider"
import { useDesktopExtensions } from "../../../shell/desktop-extensions/context"
import { catalogFixture } from "../../../shell/desktop-extensions/__test__/catalog-fixture"
import { Sidebar } from "../sidebar/sidebar"
import { openWorkbench } from "../workbench-navigation"

const scopedConnection = vi.hoisted(() => vi.fn())
vi.mock("@renderer/stores/desktop-session/sidebar-query", async importOriginal => ({
  ...await importOriginal<typeof import("@renderer/stores/desktop-session/sidebar-query")>(),
  useSidebarConnection: scopedConnection,
}))

function TestShell() {
  const router = useRouter()
  const host = useDesktopExtensions()!
  return (
    <>
      <Sidebar
        open
        archiveMode={false}
        onArchiveModeChange={vi.fn()}
        onNewConversation={vi.fn()}
        onOpenScheduled={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenPlugins={vi.fn()}
        onOpenNotes={() => void router.navigate({ to: "/notes" })}
        onOpenConversation={() =>
          void router.navigate({ to: "/conversation/$sessionId", params: { sessionId: "A" } })
        }
        workbenches={host.snapshot?.online && !host.catalogError ? host.snapshot.entries : []}
        onOpenWorkbench={(entry) => void host.open(entry)}
      />
      <Outlet />
    </>
  )
}

const rootRoute = createRootRoute({
  component: () => {
    const router = useRouter()
    const path = useRouterState({ select: (state) => state.location.pathname })
    return (
      <AppearanceProvider>
        <DesktopExtensionsProvider
          pathname={path}
          onOpenWorkbench={(key, generation) => openWorkbench(router, key, generation)}
        >
          <TestShell />
        </DesktopExtensionsProvider>
      </AppearanceProvider>
    )
  },
})
const main = createRoute({ getParentRoute: () => rootRoute, id: "_main" })
const routeTree = rootRoute.addChildren([
  main.addChildren([
    createRoute({ getParentRoute: () => main, path: "/", component: () => <p>首页</p> }),
    createRoute({ getParentRoute: () => main, path: "/notes", component: () => <p>便签正文</p> }),
    createRoute({
      getParentRoute: () => main,
      path: "/conversation/$sessionId",
      component: () => <p>会话正文</p>,
    }),
    createRoute({
      getParentRoute: () => main,
      path: "/workbench/$contributionKey",
      component: WorkbenchRoute.options.component,
    }),
  ]),
])

const entry: DesktopExtensionEntry = {
  sourceKey: "local:甲/乙",
  pluginId: "first",
  id: "workbench",
  title: "创作工作台",
  placement: "main.page",
  navigation: { position: "sidebar", icon: "layout-dashboard" },
  scope: "user",
  version: "1",
  packageDigest: "first-digest",
  requiredCapabilities: ["desktop:render"],
  approvedCapabilities: ["desktop:render"],
}
const other = { ...entry, pluginId: "second", packageDigest: "second-digest" }
let snapshot: DesktopExtensionSnapshot
let changed: (snapshot: DesktopExtensionHostSnapshot) => void
let scopedCatalog: ReturnType<typeof catalogFixture>
let container: HTMLDivElement
let root: Root
const catalog = vi.fn<() => Promise<DesktopExtensionHostSnapshot>>()
const mount = vi.fn<Window["desktop"]["desktopExtensions"]["mount"]>()
const release = vi.fn<Window["desktop"]["desktopExtensions"]["release"]>()
const request = vi.fn<Window["desktop"]["desktopExtensions"]["request"]>()
const setFrameVisible = vi.fn<Window["desktop"]["desktopExtensions"]["setFrameVisible"]>()
let count = 0

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}
async function start(path = "/") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
  })
  await router.load()
  await act(async () => root.render(<RouterProvider router={router} />))
  return router
}
const buttons = () =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="创作工作台"]'))
const frame = () => container.querySelector<HTMLIFrameElement>("iframe")
const click = async (button: HTMLElement) => act(async () => button.click())
const byText = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!
const dialog = () => document.querySelector('[role="alertdialog"]')
const dialogButton = (label: string) =>
  Array.from(dialog()!.querySelectorAll("button")).find((button) => button.textContent === label)!
const locationFor = (key: string) => "/workbench/" + encodeURIComponent(key)
async function publish(next: Partial<DesktopExtensionSnapshot>) {
  snapshot = { ...snapshot, ...(next.entries && { revision: snapshot.revision + 1 }), ...next }
  await act(async () => {
    changed(desktopExtensionHostSnapshot(snapshot))
    scopedCatalog.publish()
  })
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.getAnimations = () => []
  vi.stubGlobal("scrollTo", () => {})
  resetDesktopSessionStore()
  snapshot = {
    readAccessId: "scoped-fixture",
    sourceKey: entry.sourceKey,
    online: true,
    connectionGeneration: 1,
    revision: 1,
    entries: [entry, other],
    settingsByPlugin: {},
    localAssets: [],
    reloadRequiredBindings: [],
    prefs: { startVisual: "builtin", brand: null, floating: {} },
  }
  scopedCatalog = catalogFixture(() => snapshot, "scoped-fixture")
  scopedConnection.mockReturnValue(scopedCatalog.connection)
  count = 0
  catalog.mockReset().mockImplementation(async () => desktopExtensionHostSnapshot(snapshot))
  mount
    .mockReset()
    .mockImplementation(async () => ({ bindingId: String(++count), url: "about:blank#" + count }))
  release.mockReset().mockResolvedValue(undefined)
  request.mockReset()
  setFrameVisible.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal("desktop", {
    desktopExtensions: {
      snapshot: catalog,
      mount,
      release,
      onChanged: (callback: typeof changed) => {
        changed = callback
        return () => {}
      },
      onRevoked: () => () => {},
      setSessionRoute: async () => {},
      handshake: async () => "ready",
      setFrameVisible,
      request,
    },
  })
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  scopedCatalog.close()
  container.remove()
  vi.unstubAllGlobals()
})

it("waits for the host and the scoped catalog to agree on the same authorization", async () => {
  snapshot = { ...snapshot, readAccessId: "previous-grant" }
  await start()
  expect(buttons()).toHaveLength(0)
  expect(mount).not.toHaveBeenCalled()
  await publish({ readAccessId: "scoped-fixture" })
  expect(buttons()).toHaveLength(2)
})

it("opens the selected identity, focuses repeats and releases it across history and host close", async () => {
  useDesktopSessionStore.setState({ activeSessionId: "A", sessionView: emptySessionView("A") })
  const router = await start("/conversation/A")
  expect(buttons()).toHaveLength(2)
  await click(buttons()[1]!)
  const firstFrame = frame()
  expect(firstFrame?.title).toBe(entry.title)
  expect(buttons().map((b) => b.getAttribute("aria-current"))).toEqual([null, "page"])
  expect(mount.mock.calls[0]?.[0]).toEqual({
    key: { sourceKey: other.sourceKey, pluginId: other.pluginId, id: other.id },
    expectedConnectionGeneration: 1,
    expectedPackageDigest: other.packageDigest,
  })
  await click(buttons()[1]!)
  expect(document.activeElement).toBe(firstFrame)
  expect(frame()).toBe(firstFrame)
  expect(mount).toHaveBeenCalledOnce()
  await act(async () => router.history.back())
  expect(router.state.location.pathname).toBe("/conversation/A")
  expect(release).toHaveBeenCalledWith({ bindingId: "1" })
  await act(async () => router.history.forward())
  expect(frame()).not.toBe(firstFrame)
  await click(container.querySelector<HTMLButtonElement>('[aria-label="关闭工作台"]')!)
  expect(router.state.location.pathname).toBe("/")
  expect(release).toHaveBeenCalledWith({ bindingId: "2" })
})

it("releases a late resource for the first workbench before mounting the second", async () => {
  const late = deferred<{ bindingId: string; url: string }>()
  mount.mockImplementationOnce(() => late.promise)
  await start()
  await click(buttons()[0]!)
  await click(buttons()[1]!)
  expect(frame()).toBeNull()
  expect(mount).toHaveBeenCalledTimes(1)
  await act(async () => late.resolve({ bindingId: "late", url: "about:blank#old" }))
  expect(release).toHaveBeenCalledWith({ bindingId: "late" })
  expect(release.mock.invocationCallOrder[0]).toBeLessThan(mount.mock.invocationCallOrder[1]!)
  expect(frame()?.src).toBe("about:blank#1")
  expect(mount.mock.calls[1]?.[0].key.pluginId).toBe(other.pluginId)
})

it("keeps the direct route during catalog and resource failures and retries each through IPC", async () => {
  const loading = deferred<DesktopExtensionSnapshot>()
  catalog.mockImplementationOnce(() => loading.promise)
  mount.mockRejectedValueOnce(new Error("resource unavailable"))
  const router = await start(locationFor(desktopExtensionKey(entry)))
  expect(container.textContent).toContain("正在读取工作台")
  await act(async () => loading.reject(new Error("catalog unavailable")))
  expect(container.textContent).toContain("无法读取工作台目录")
  await click(byText("重试"))
  expect(container.textContent).toContain("工作台页面加载失败")
  await click(byText("重试"))
  expect(frame()?.title).toBe(entry.title)
  expect(router.state.location.pathname).toContain("/workbench/")
})

it("keeps a pushed catalog when the initial request returns older data", async () => {
  const initial = deferred<DesktopExtensionSnapshot>()
  catalog.mockImplementationOnce(() => initial.promise)
  const stale = snapshot
  await start()
  await publish({ revision: 2, entries: [other] })
  await act(async () => initial.resolve(stale))
  expect(buttons()).toHaveLength(1)
  await click(buttons()[0]!)
  expect(mount.mock.calls[0]?.[0].key.pluginId).toBe(other.pluginId)
  expect(catalog).toHaveBeenCalledOnce()
})

it("honors a reload after an unseen upgrade and rollback, preserving edits until confirmed", async () => {
  mount.mockResolvedValueOnce({ bindingId: "initial", url: "about:blank" })
  const router = await start()
  await click(buttons()[0]!)
  const original = frame()
  const draft = original!.contentDocument!.body.appendChild(document.createElement("textarea"))
  draft.value = "待保存的输入"
  // Main observed an upgrade and rollback. The renderer receives only the final, identical package.
  await publish({ revision: 3, reloadRequiredBindings: ["initial"] })
  expect(catalog).toHaveBeenCalledOnce()
  expect(frame()).toBe(original)
  await click(byText("重新加载工作台"))
  expect(dialog()?.textContent).toContain("尚未保存的内容将丢失")
  await click(dialogButton("取消"))
  expect(frame()).toBe(original)
  expect(draft.value).toBe("待保存的输入")
  expect(release).not.toHaveBeenCalled()
  await click(byText("重新加载工作台"))
  await publish({ entries: [{ ...entry, version: "3", packageDigest: "newest-version" }, other] })
  expect(dialog()).toBeNull()
  expect(mount).toHaveBeenCalledOnce()
  await click(byText("加载新版本"))
  await click(dialogButton("重新加载"))
  expect(frame()).not.toBe(original)
  expect(mount.mock.calls.at(-1)?.[0].expectedPackageDigest).toBe("newest-version")
  await publish({ entries: [entry, other], reloadRequiredBindings: [String(count)] })
  await click(byText("加载新版本"))
  await publish({ entries: [other] })
  expect(router.state.location.pathname).toBe("/")
  expect(frame()).toBeNull()
  expect(buttons()).toHaveLength(1)
  expect(dialog()).toBeNull()
})

it("preserves the same workbench and pauses its SDK during a catalog outage or IPC failure", async () => {
  mount.mockResolvedValueOnce({ bindingId: "1", url: "about:blank" })
  let port!: { onmessage?: (e: MessageEvent) => void; postMessage: ReturnType<typeof vi.fn> }
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = { postMessage: vi.fn(), close: vi.fn() }
      port2 = {}
      constructor() {
        port = this.port1
      }
    }
  )
  await start()
  await click(buttons()[0]!)
  const first = frame()!
  first.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  first.contentWindow!.postMessage = vi.fn()
  const draft = first.contentDocument!.body.appendChild(document.createElement("textarea"))
  draft.value = "待保存"
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: first.contentWindow,
        origin: "null",
        data: { type: "vykor.desktop.ready", version: 1 },
      })
    )
  })
  for (const outage of ["offline", "ipc"]) {
    await publish({ online: false, entries: [] })
    if (outage === "ipc") {
      catalog.mockRejectedValueOnce(new Error("IPC unavailable"))
      await click(byText("重试"))
    }
    expect(container.textContent).toContain("工作台已暂停")
    expect(frame()).toBe(first)
    expect(first.closest("[hidden]")).not.toBeNull()
    expect(setFrameVisible).toHaveBeenLastCalledWith({ bindingId: "1", visible: false })
    await act(async () =>
      port.onmessage!({ data: { version: 1, id: outage, method: "state.read" } } as MessageEvent)
    )
    expect(request).not.toHaveBeenCalled()
    expect(port.postMessage).toHaveBeenCalledWith({
      version: 1,
      id: outage,
      error: "桌面连接已暂停",
    })
    snapshot = { ...snapshot, online: true, entries: [entry, other] }
    await click(byText("重试"))
    expect(first.closest("[hidden]")).toBeNull()
    expect(first.contentDocument!.querySelector("textarea")?.value).toBe("待保存")
    expect(setFrameVisible).toHaveBeenLastCalledWith({ bindingId: "1", visible: true })
  }
  await act(async () =>
    port.onmessage!({ data: { version: 1, id: "resumed", method: "state.read" } } as MessageEvent)
  )
  expect(request).toHaveBeenCalledOnce()
  expect(release).not.toHaveBeenCalled()
  expect(mount).toHaveBeenCalledOnce()
  await publish({ online: false, sourceKey: "another-source", entries: [] })
  expect(frame()).toBeNull()
  expect(release).toHaveBeenCalledWith({ bindingId: "1" })
})

it("retries an interrupted mount once the same connection has a verified catalog", async () => {
  const pending = deferred<{ bindingId: string; url: string }>()
  mount.mockImplementationOnce(() => pending.promise)
  await start()
  await click(buttons()[0]!)
  await publish({ online: false })
  await act(async () => pending.reject(new Error("catalog unavailable during mount")))
  expect(frame()).toBeNull()
  expect(mount).toHaveBeenCalledOnce()
  await publish({ online: true })
  expect(frame()?.title).toBe(entry.title)
  expect(mount).toHaveBeenCalledTimes(2)
})

it("requires a fresh click after a same-source reconnect, even with a previous resource still pending", async () => {
  const late = deferred<{ bindingId: string; url: string }>()
  mount.mockImplementationOnce(() => late.promise)
  const router = await start()
  await click(buttons()[0]!)
  await publish({ online: false, connectionGeneration: 2 })
  expect(buttons()).toHaveLength(0)
  await publish({ online: true })
  expect(router.state.location.pathname).toBe("/")
  expect(frame()).toBeNull()
  await click(buttons()[0]!)
  const replacement = frame()
  expect(replacement).toBeTruthy()
  expect(mount.mock.calls.at(-1)?.[0].expectedConnectionGeneration).toBe(2)
  await act(async () => late.resolve({ bindingId: "expired", url: "about:blank#expired" }))
  expect(frame()).toBe(replacement)
  expect(release).toHaveBeenCalledWith({ bindingId: "expired" })
})

it("replaces an invalid direct route with the homepage after the catalog is verified", async () => {
  const router = await start(locationFor("bad-key"))
  expect(router.state.location.pathname).toBe("/")
  expect(mount).not.toHaveBeenCalled()
})

it("rejects an SDK navigation approved on an earlier connection and drops a close after leaving its frame", async () => {
  let port!: { onmessage?: (e: MessageEvent) => void; postMessage: ReturnType<typeof vi.fn> }
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = { postMessage: vi.fn(), close: vi.fn() }
      port2 = {}
      constructor() {
        port = this.port1
      }
    }
  )
  const router = await start()
  await click(buttons()[0]!)
  const first = frame()!
  first.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: first.contentWindow,
        origin: "null",
        data: { type: "vykor.desktop.ready", version: 1 },
      })
    )
  )
  const send = async (id: string, method: string) =>
    act(async () =>
      port.onmessage!({
        data: { id, version: 1, method, params: method === "view.open" ? { id: entry.id } : {} },
      } as MessageEvent)
    )
  request.mockResolvedValueOnce({ key: entry, expectedConnectionGeneration: 0 })
  await send("old", "view.open")
  expect(port.postMessage).toHaveBeenCalledWith({
    version: 1,
    id: "old",
    error: "宿主未能完成请求",
  })
  request.mockResolvedValueOnce({ key: entry, expectedConnectionGeneration: 1 })
  await send("same", "view.open")
  expect(port.postMessage).toHaveBeenCalledWith({ version: 1, id: "same", result: null })
  expect(document.activeElement).toBe(first)
  const late = deferred<unknown>()
  request.mockImplementationOnce(() => late.promise)
  await send("close", "view.close")
  await click(buttons()[1]!)
  await act(async () => late.resolve({ key: entry }))
  expect(router.state.location.pathname).toContain(other.pluginId)
  expect(frame()).not.toBe(first)
})
