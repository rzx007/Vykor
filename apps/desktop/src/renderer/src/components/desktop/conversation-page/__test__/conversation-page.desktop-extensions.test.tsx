// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  emptySessionView,
  resetDesktopSessionStore,
} from "@renderer/stores/desktop-session/store-test-fixtures"
import {
  selectDraftDocument,
  sessionComposerScope,
} from "@renderer/stores/desktop-session/composer-draft-state"
import { composerDocument } from "@renderer/stores/desktop-session/composer-document"
import { emptyGoalComposer } from "@renderer/stores/desktop-session/goal-actions"
import type {
  DesktopExtensionEntry,
  DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { ExtensionContext } from "../../shell/desktop-extensions/context"
import { ComposerExtensions } from "../../shell/desktop-extensions/composer-extensions"
import { PluginPreferences } from "../../plugin-page/plugins/plugin-preferences"
import {
  ConversationExtensionTabs,
  SessionHeaderActions,
} from "../../shell/desktop-extensions/session-entries"
import {
  SessionViewsProvider,
  SessionViewAnchor,
  useSessionViews,
} from "../../shell/desktop-extensions/session-views"

const record: DesktopExtensionEntry = {
  id: "records",
  pluginId: "demo",
  sourceKey: "source",
  title: "会话记录",
  placement: "conversation.view",
  scope: "user",
  version: "1",
  packageDigest: "digest",
  requiredCapabilities: ["desktop:render"],
  approvedCapabilities: ["desktop:render", "desktop:session.readContent"],
}
const action: DesktopExtensionEntry = {
  ...record,
  placement: "conversation.header.actions",
  id: "button",
  title: "打开会话记录",
  targetId: record.id,
}
let root: Root,
  container: HTMLDivElement,
  snapshot: DesktopExtensionSnapshot,
  host: ReturnType<typeof useSessionViews>
const mount = vi.fn(),
  mountComponent = vi.fn(),
  componentInsert = vi.fn(),
  release = vi.fn(),
  save = vi.fn(),
  target = vi.fn(),
  confirm = vi.fn(),
  discard = vi.fn()
const revoked = new Set<(event: { bindingId: string }) => void>()
function Page() {
  host = useSessionViews()
  return (
    <>
      <ConversationExtensionTabs />
      <SessionHeaderActions />
      <ComposerExtensions placement="composer.toolbar.right" />
      {host?.selected && <SessionViewAnchor id={host.selected} />}
      <textarea id="message-composer" />
      <PluginPreferences pluginId="demo" />
    </>
  )
}
const render = async (id: string, extensionGeneration: number | null = 1) => {
  location.hash = "/conversation/" + id
  const session = emptySessionView(id)
  session.extensionSessionGeneration = extensionGeneration ?? undefined
  if (extensionGeneration === null) session.syncStatus = "reconnecting"
  await act(async () => {
    useDesktopSessionStore.setState({ activeSessionId: id, sessionView: session })
    root.render(
      <ExtensionContext.Provider
        value={{
          refreshCatalog: vi.fn(),
          catalogError: false,
          context: { theme: "light", page: "conversation", reducedMotion: false },
          snapshot,
          windowVisible: true,
          save,
          importVisual: vi.fn(),
          open: vi.fn(),
          close: vi.fn(),
        }}
      >
        <SessionViewsProvider pathname={"/conversation/" + id}>
          <Page />
        </SessionViewsProvider>
      </ExtensionContext.Provider>
    )
  })
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  )
  resetDesktopSessionStore()
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  snapshot = {
    connectionGeneration: 1,
    sourceKey: "source",
    revision: 1,
    online: true,
    entries: [record, action],
    settingsByPlugin: {},
    localAssets: [],
    reloadRequiredBindings: [],
    prefs: { startVisual: "builtin", brand: null, floating: {} },
  }
  let currentRoute: string | null = null
  mount.mockImplementation(async ({ sessionId }) => {
    if (
      sessionId &&
      (currentRoute !== sessionId ||
        useDesktopSessionStore.getState().activeSessionId !== sessionId)
    )
      throw new Error("只能挂载当前已打开的会话")
    return { bindingId: String(mount.mock.calls.length), url: "about:blank" }
  })
  target.mockResolvedValue(record)
  confirm.mockResolvedValue({ sessionId: "A", text: "追加" })
  discard.mockResolvedValue(undefined)
  release.mockResolvedValue(undefined)
  vi.stubGlobal("desktop", {
    desktopExtensions: {
      mount,
      mountComponent,
      componentInsert,
      release,
      actionTarget: target,
      confirmSessionAction: confirm,
      discardSessionAction: discard,
      onRevoked: (callback: (event: { bindingId: string }) => void) => {
        revoked.add(callback)
        return () => revoked.delete(callback)
      },
      handshake: async () => "ready",
      request: async () => ({ key: { sourceKey: "source", pluginId: "demo", id: "settings" } }),
      setSessionRoute: async ({ sessionId }: { sessionId: string | null }) => {
        currentRoute = sessionId
      },
    },
  })
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  resetDesktopSessionStore()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it("keeps a native control mounted across catalog refreshes and ignores an insert returning after a session switch", async () => {
  const component: DesktopExtensionEntry = {
    ...record, placement: "composer.toolbar.right", id: "timer",
    approvedCapabilities: ["desktop:render", "desktop:nativeComponent", "desktop:composer.insert"],
    component: { resourceId: "timer", mimeType: "text/javascript", sha256: "digest" },
  }
  snapshot = { ...snapshot, entries: [component] }
  const source = `
    const React = globalThis[Symbol.for("vykor.component.react")];
    export default function Timer({sessionId, insertDraft}) {
      const [count, setCount] = React.useState(0);
      return React.createElement("button", {
        type: "button", "aria-label": sessionId + "-timer",
        onClick() { setCount(count + 1); void insertDraft("template"); }
      }, count);
    }`
  const url = "data:text/javascript," + encodeURIComponent(source)
  mountComponent.mockImplementation(async ({ sessionId }) => ({ bindingId: sessionId, url }))
  const approval = Promise.withResolvers<{ sessionId: string; bindingId: string; actionId: string }>()
  componentInsert.mockReturnValue(approval.promise)
  await render("A")
  await act(async () => vi.dynamicImportSettled())
  const timer = container.querySelector<HTMLButtonElement>('[aria-label="A-timer"]')!
  expect(timer).toBeTruthy()
  await act(async () => timer.click())
  expect(componentInsert).toHaveBeenCalledWith({ bindingId: "A", text: "template" })
  snapshot = { ...snapshot, revision: snapshot.revision + 1, entries: [{ ...component }] }
  await render("A")
  expect(container.querySelector('[aria-label="A-timer"]')).toBe(timer)
  expect(timer.textContent).toBe("1")
  await render("B")
  await act(async () => vi.dynamicImportSettled())
  expect(release).toHaveBeenCalledWith({ bindingId: "A" })
  await act(async () => approval.resolve({ sessionId: "A", bindingId: "A", actionId: "old" }))
  expect(discard).toHaveBeenCalledWith({ sessionId: "A", bindingId: "A", actionId: "old" })
  expect(document.querySelector("[role=alertdialog]")).toBeNull()
  expect(container.querySelector('[aria-label="B-timer"]')?.textContent).toBe("0")
})

it("leaves the composer available when a widget fails to load and retries an updated package", async () => {
  const control: DesktopExtensionEntry = {
    ...record, id: "templates", title: "选择模板", placement: "composer.toolbar.right",
    component: { resourceId: "templates", mimeType: "text/javascript", sha256: "script" },
  }
  snapshot = { ...snapshot, entries: [control] }
  mountComponent.mockRejectedValueOnce(new Error("unavailable"))
  await render("A")
  expect(container.querySelector("[role=status]")?.textContent).toBe("选择模板加载失败")
  expect(container.querySelector("textarea")?.disabled).toBe(false)

  const url = "data:text/javascript,export default function Template(){return '可用模板'}"
  mountComponent.mockResolvedValueOnce({ bindingId: "v2", url })
  snapshot = { ...snapshot, entries: [{ ...control, version: "2", packageDigest: "v2" }] }
  await render("A")
  await act(async () => vi.dynamicImportSettled())
  expect(container.querySelector("[data-slot-control]")?.textContent).toBe("可用模板")
})

it("binds a fresh control after the same chat reconnects, even when snapshots coalesce", async () => {
  snapshot.entries = [{
    ...record, id: "templates", placement: "composer.toolbar.right",
    approvedCapabilities: ["desktop:render", "desktop:nativeComponent", "desktop:composer.insert"],
    component: { resourceId: "templates", mimeType: "text/javascript", sha256: "digest" },
  }]
  const source = `export default function Template({insertDraft}) {
    return globalThis[Symbol.for("vykor.component.react")].createElement("button",
      {type: "button", onClick: () => void insertDraft("追加")}, "模板");
  }`
  const url = "data:text/javascript," + encodeURIComponent(source)
  mountComponent.mockImplementation(async () => ({ bindingId: String(mountComponent.mock.calls.length), url }))
  componentInsert.mockImplementation(async ({ bindingId }) => ({ bindingId, actionId: "insert", sessionId: "A" }))
  const control = () => container.querySelector<HTMLButtonElement>("[data-slot-control] button")
  await render("A")
  await act(async () => vi.dynamicImportSettled())
  await act(async () => control()!.click())
  expect(document.querySelector("[role=alertdialog]")).not.toBeNull()
  await render("A", null)
  expect(control()).toBeNull()
  expect(release).toHaveBeenCalledWith({ bindingId: "1" })
  expect(discard).toHaveBeenCalledWith(expect.objectContaining({ bindingId: "1" }))
  expect(document.querySelector("[role=alertdialog]")).toBeNull()
  await render("A", 2)
  await act(async () => vi.dynamicImportSettled())
  expect(control()).not.toBeNull()
  await render("A", 3) // The stream recovered before the previous snapshot was acknowledged.
  await act(async () => vi.dynamicImportSettled())
  expect(release).toHaveBeenCalledWith({ bindingId: "2" })
  await act(async () => control()!.click())
  expect(componentInsert).toHaveBeenLastCalledWith({ bindingId: "3", text: "追加" })
  const append = Array.from(document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button"))
    .find((button) => button.textContent === "追加到草稿")!
  await act(async () => append.click())
  expect(selectDraftDocument(useDesktopSessionStore.getState(), sessionComposerScope("A")).items)
    .toContainEqual({ type: "text", text: "追加" })
})

it("opens a composer action in its own session and ignores a target returned after switching chats", async () => {
  const button = { ...action, id: "toolbar", placement: "composer.toolbar.right" } as const
  snapshot.entries = [record, button]
  const click = () => container
    .querySelector<HTMLButtonElement>('[data-composer-extension] button[aria-label="打开会话记录"]')!
    .click()
  let resolveTarget!: (entry: DesktopExtensionEntry) => void
  target.mockReturnValueOnce(new Promise<DesktopExtensionEntry>((resolve) => {
    resolveTarget = resolve
  }))

  await render("A")
  await act(async () => click())
  await render("B")
  await act(async () => resolveTarget(record))
  expect(host?.views).toHaveLength(0)

  await act(async () => click())
  expect(target).toHaveBeenLastCalledWith({
    key: { id: "toolbar", pluginId: "demo", sourceKey: "source" },
    sessionId: "B",
  })
  expect(host?.views.map((view) => view.sessionId)).toEqual(["B"])
  expect(mountComponent).not.toHaveBeenCalled()
})

it("opens a validated native target, retains each session's frame and replaces private DOM on a reduced grant", async () => {
  await render("A")
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="打开会话记录"]')!.click()
  )
  const first = container.querySelector("iframe")!
  expect(first).toBeTruthy()
  expect(target).toHaveBeenCalledWith({
    key: { id: "button", pluginId: "demo", sourceKey: "source" },
    sessionId: "A",
  })
  expect(mount.mock.calls[0]![0].sessionId).toBe("A")
  snapshot = { ...snapshot, online: false }
  await render("A")
  expect(first.classList.contains("invisible")).toBe(true)
  expect(container.textContent).toContain("会话已断开")
  snapshot = { ...snapshot, online: true }
  await render("A")
  expect(first.classList.contains("invisible")).toBe(false)
  await render("B")
  expect(first.closest("[hidden]")).toBeTruthy()
  await act(async () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("[role=tab]"))
      .find((b) => b.textContent === "会话记录")!
      .click()
  )
  expect(container.querySelectorAll("iframe")).toHaveLength(2)
  await render("A")
  expect(first.closest("[hidden]")).toBeNull()
  expect(mount).toHaveBeenCalledTimes(2)
  snapshot = {
    ...snapshot,
    revision: 2,
    entries: [{ ...record, approvedCapabilities: ["desktop:render"] }, action],
  }
  await render("A")
  expect(first.isConnected).toBe(false)
  expect(release).toHaveBeenCalledTimes(2)
  expect(container.querySelectorAll("iframe")).toHaveLength(1)
  await render("B")
  expect(container.querySelectorAll("iframe")).toHaveLength(2)
  await act(async () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) => tab.textContent === "对话")!.click()
  )
  expect(host?.selected).toBeNull()
})

it("waits for a verified catalog after Main revokes before offering to reopen the old page", async () => {
  await render("A")
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="打开会话记录"]')!.click()
  )
  expect(container.querySelector("iframe")).toBeTruthy()
  await act(async () => {
    for (const callback of revoked) callback({ bindingId: "1" })
  })
  expect(container.querySelector("iframe")).toBeNull()
  const reopen = () =>
    container.querySelector<HTMLButtonElement>("[role=status][aria-label=会话记录] button")!
  expect(reopen().textContent).toBe("刷新目录")
  await act(async () => reopen().click())
  expect(mount).toHaveBeenCalledOnce()
  const upgrade = {
    ...record,
    version: "2",
    packageDigest: "fresh",
    approvedCapabilities: ["desktop:render"],
  }
  snapshot = { ...snapshot, entries: [upgrade, action] }
  await render("A")
  expect(reopen().textContent).toBe("重新打开页面")
  await act(async () => reopen().click())
  expect(mount.mock.calls.at(-1)?.[0].expectedPackageDigest).toBe("fresh")
  expect(container.querySelector("iframe")).toBeTruthy()
})

it.each([false, true])(
  "retires visible and hidden private pages on an upgrade with fewer grants (previous replacement: %s)",
  async (previousReplacement) => {
    const limited = { ...record, approvedCapabilities: ["desktop:render"] }
    snapshot = { ...snapshot, entries: [limited, action] }
    const open = async () =>
      act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="打开会话记录"]')!.click()
      )
    await render("A")
    await open()
    snapshot = { ...snapshot, entries: [record, action] }
    await render("A")
    const first = container.querySelector("iframe")!
    first.contentDocument!.body.textContent = "甲会话的正文"
    await render("B")
    await open()
    const second = container.querySelectorAll("iframe")[1]!
    second.contentDocument!.body.textContent = "乙会话的正文"
    const upgraded = { ...record, version: "2", packageDigest: "new-digest" }
    if (previousReplacement) {
      snapshot = { ...snapshot, entries: [upgraded, action] }
      await render("B")
      expect(container.querySelectorAll("iframe")).toHaveLength(2)
      expect(second.contentDocument!.body.textContent).toBe("乙会话的正文")
      expect(first.closest("[hidden]")).not.toBeNull()
    }
    const before = mount.mock.calls.length
    snapshot = {
      ...snapshot,
      entries: [{ ...upgraded, approvedCapabilities: ["desktop:render"] }, action],
    }
    await render("B")
    expect(first.isConnected).toBe(false)
    expect(second.isConnected).toBe(false)
    expect(container.querySelector("iframe")).toBeNull()
    expect(mount).toHaveBeenCalledTimes(before)
    // Even restoring the old install before reopening must never bring back the retired pages.
    snapshot = { ...snapshot, entries: [record, action] }
    await render("A")
    expect(container.querySelector("iframe")).toBeNull()
    snapshot = {
      ...snapshot,
      entries: [{ ...upgraded, approvedCapabilities: ["desktop:render"] }, action],
    }
    await render("A")
    const reopen = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="status"] button')
    ).find((button) => !button.closest("[hidden]"))!
    expect(reopen.textContent).toBe("重新打开页面")
    await act(async () => reopen.click())
    expect(container.querySelectorAll("iframe")).toHaveLength(1)
    expect(mount).toHaveBeenCalledTimes(before + 1)
    expect(mount.mock.calls.at(-1)?.[0]).toMatchObject({
      sessionId: "A",
      expectedPackageDigest: upgraded.packageDigest,
    })
  }
)

it("appends to the current structured draft after confirmation and cancels the preview on a session switch", async () => {
  await render("A")
  let result!: Promise<boolean>
  const propose = () =>
    host!.handleAction(
      "composer.insert",
      { bindingId: "binding", actionId: "approved", sessionId: "A" },
      "追加",
      new AbortController().signal
    )
  await act(async () => {
    result = propose()
  })
  const scope = sessionComposerScope("A")
  const existing = composerDocument([{ type: "text", text: "输入中" }])
  useDesktopSessionStore.getState().setComposerDraftDocument(scope, existing)
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")
  ).find((b) => b.textContent === "追加到草稿")!
  await act(async () => button.click())
  expect(await result).toBe(true)
  expect(selectDraftDocument(useDesktopSessionStore.getState(), scope)).toEqual(
    composerDocument([...existing.items, { type: "text", text: "追加" }])
  )
  await act(async () => {
    result = propose()
  })
  await render("B")
  expect(await result).toBe(false)
  expect(discard).toHaveBeenCalled()
  expect(confirm).toHaveBeenCalledTimes(1)
})

it("preserves the draft if the editor becomes read-only while the confirmation is open", async () => {
  await render("A")
  let result!: Promise<boolean>
  await act(async () => {
    result = host!.handleAction(
      "composer.insert",
      { bindingId: "b", actionId: "a", sessionId: "A" },
      "追加",
      new AbortController().signal
    )
  })
  container.querySelector("textarea")!.disabled = true
  const accept = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")
  ).find((b) => b.textContent === "追加到草稿")!
  await act(async () => accept.click())
  expect(await result).toBe(false)
  expect(
    selectDraftDocument(useDesktopSessionStore.getState(), sessionComposerScope("A")).items
  ).toEqual([])
})

it("withdraws an open preview when the editor switches to a goal on the same route", async () => {
  await render("A")
  let result!: Promise<boolean>
  await act(async () => {
    result = host!.handleAction(
      "composer.insert",
      { bindingId: "b", actionId: "a", sessionId: "A" },
      "追加",
      new AbortController().signal
    )
  })
  const scope = sessionComposerScope("A")
  await act(async () => {
    useDesktopSessionStore.setState({
      goalComposersByScope: { [scope]: { ...emptyGoalComposer, mode: true } },
    })
  })
  expect(await result).toBe(false)
  expect(confirm).not.toHaveBeenCalled()
  expect(document.querySelector("[role=alertdialog]")).toBeNull()
  expect(selectDraftDocument(useDesktopSessionStore.getState(), scope).items).toEqual([])
})

it("renders one set of declared fields for a plugin with multiple entries and no settings view", async () => {
  snapshot = {
    ...snapshot,
    settingsByPlugin: { demo: [{ id: "dense", title: "紧凑布局", type: "boolean", default: false }] },
    prefs: { ...snapshot.prefs, pluginSettings: { demo: { dense: true } } },
  }
  await render("A")
  const fields = container.querySelectorAll<HTMLButtonElement>('[aria-label="紧凑布局"]')
  expect(fields).toHaveLength(1)
  const field = fields[0]!
  expect(field.getAttribute("aria-checked")).toBe("true")
  snapshot = { ...snapshot, entries: [action] }
  await render("A")
  expect(container.querySelector('[aria-label="紧凑布局"]')).toBe(field)
  await act(async () => field.click())
  expect(save).toHaveBeenCalledWith({ kind: "setting", pluginId: "demo", id: "dense", value: false })
})

it("shows no preference section for a plugin when only another plugin has settings", async () => {
  snapshot = {
    ...snapshot,
    entries: [record, { ...record, pluginId: "other", placement: "settings.extension" }],
    settingsByPlugin: { other: [{ id: "dense", title: "紧凑布局", type: "boolean", default: true }] },
  }
  await render("A")
  expect(container.querySelector("section[aria-label='插件偏好']")).toBeNull()
})

it("closes the custom settings view through its own verified port", async () => {
  let port!: { onmessage?: (event: MessageEvent) => void }
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = { postMessage: vi.fn(), close: vi.fn() }
      port2 = {}
      constructor() {
        port = this.port1 as typeof port
      }
    }
  )
  snapshot = {
    ...snapshot,
    entries: [{ ...record, id: "settings", title: "阅读偏好", placement: "settings.extension" }],
  }
  await render("A")
  const open = Array.from(container.querySelectorAll("button")).find(
    (button) => button.getAttribute("aria-label") === "打开 阅读偏好"
  )!
  await act(async () => open.click())
  const frame = container.querySelector("iframe")!
  frame.getBoundingClientRect = () => new DOMRect(0, 0, 220, 100)
  frame.contentWindow!.postMessage = vi.fn()
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { type: "vykor.desktop.ready", version: 1 },
      })
    )
  })
  await act(async () =>
    port.onmessage!({ data: { version: 1, id: "close", method: "view.close" } } as MessageEvent)
  )
  expect(frame.isConnected).toBe(false)
  expect(open.getAttribute("aria-expanded")).toBe("false")
  expect(release).toHaveBeenCalledOnce()
})
