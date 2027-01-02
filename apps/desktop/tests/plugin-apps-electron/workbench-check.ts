import assert from "node:assert/strict"
import type { BrowserWindow, WebFrameMain } from "electron"
import type { VykorClient } from "@rzx/client"
import { DESKTOP_DOCUMENT_HEADER } from "@vykor/protocol"

const title = "创作工作台"
const sidebar = 'nav button[aria-label="创作工作台"]'
const selector = JSON.stringify(sidebar)
const pluginId = "example.sidebar-workbench"

/** Use real HTTP bytes on success. One Main read can be held or failed to exercise retry. */
export function observeWorkbenchResource(daemon: () => Promise<{ token: string }>) {
  const original = globalThis.fetch
  let count = 0, failNext = false, pauseNext = false
  let catalogOffline = false
  let release: (() => void) | undefined
  const mainDocuments = new Map<string, string>()
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    const path = decodeURIComponent(url.pathname)
    if (path === "/plugins/desktop" || path === "/plugins/desktop/revisions" || path === "/plugins/" + pluginId + "/desktop/resources/workbench:html") {
      const headers = new Headers(init?.headers)
      const { token } = await daemon()
      assert.ok(headers.get("authorization") === "Bearer " + token, "Main must use the daemon instance credential")
      assert.equal(headers.get("origin"), "vykor-desktop://app")
      const document = headers.get(DESKTOP_DOCUMENT_HEADER)
      assert.ok(document && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(document), "Main must identify the live Desktop document")
      mainDocuments.set(path, document)
    }
    if (catalogOffline && url.pathname === "/plugins/desktop") return new Response(null, { status: 503 })
    if (path !== "/plugins/" + pluginId + "/desktop/resources/workbench:html") return original(input, init)
    count++
    if (failNext) { failNext = false; return new Response(null, { status: 503 }) }
    const response = await original(input, init)
    if (pauseNext) {
      pauseNext = false
      await new Promise<void>(resolve => { release = resolve })
    }
    return response
  }
  return {
    count: () => count, held: () => !!release,
    mainDocuments,
    setCatalogOffline(offline: boolean) { catalogOffline = offline },
    fail() { failNext = true }, pause() { pauseNext = true },
    resume() { release?.(); release = undefined },
  }
}

async function verifyRendererCatalog(win: BrowserWindow, wait: DesktopCheck["wait"]) {
  const expected = new Set(["/plugins/desktop", "/plugins/desktop/revisions"])
  const seen = new Set<string>()
  const { debugger: devtools } = win.webContents
  const observe = (_event: Electron.Event, method: string, event: { response?: { status: number; url: string } }) => {
    if (method !== "Network.responseReceived" || event.response?.status !== 200) return
    const path = new URL(event.response.url).pathname
    if (expected.has(path)) seen.add(path)
  }
  devtools.attach("1.3")
  devtools.on("message", observe)
  try {
    await devtools.sendCommand("Network.enable")
    const reloaded = new Promise<void>(resolve => win.webContents.once("did-finish-load", () => resolve()))
    win.webContents.reload()
    await reloaded
    await wait("页面直连读取扩展目录与版本流", async () => seen.size === expected.size)
  } finally {
    devtools.removeListener("message", observe)
    if (devtools.isAttached()) devtools.detach()
  }
}

export interface DesktopCheck {
  win: BrowserWindow
  evaluate<T>(script: string): Promise<T>
  wait<T>(label: string, read: () => Promise<T | null | undefined | false>): Promise<T>
  click(label: string, selector?: string): Promise<void>
  frame(title: string): Promise<WebFrameMain>
  profile: string
  daemonRequest(path: string, body: object, method?: string): Promise<unknown>
  plugins: VykorClient["plugins"]
  chooseArchive(name: string): Promise<void>
  readArchive(name: string): Promise<File>
  resource: ReturnType<typeof observeWorkbenchResource>
}

export async function checkWorkbench({ win, evaluate, wait, click, frame, profile, daemonRequest, plugins, chooseArchive, readArchive, resource }: DesktopCheck) {
  async function loaded() {
    const view = await frame(title)
    await wait("工作台 SDK 已连接", () => view.executeJavaScript("document.querySelector('#save')?.disabled === false"))
    return view
  }
  const home = () => wait("返回原会话", () => evaluate("location.hash === '#/conversation/record-a'"))
  const open = () => click(title, "nav button")
  function hostRequest(bindingId: string, method: string) {
    return evaluate<Record<string, unknown>>(`window.desktop.desktopExtensions.request(${JSON.stringify({
      bindingId, request: { version: 1, id: "acceptance", method },
      context: { theme: "light", reducedMotion: false, page: "workbench" },
      surface: { visible: true, width: 640, height: 480, pixelRatio: 1 },
    })})`)
  }
  function bindingId(view: WebFrameMain) { return new URL(view.url).pathname.slice(1) }
  async function assertReleased(id: string, node: number) {
    await wait("实际子页面已释放", async () => !win.webContents.mainFrame.framesInSubtree.some(f => !f.isDestroyed() && f.frameTreeNodeId === node))
    await assert.rejects(() => hostRequest(id, "state.read"))
  }
  await verifyRendererCatalog(win, wait)
  await click("春天的记录")
  await home()
  await chooseArchive("workbench.zip")
  await wait("安装预览展示桌面扩展权限", () => evaluate("document.querySelector('[role=alertdialog]')?.innerText.includes('桌面扩展')"))
  await click("安装", "[role=alertdialog] button")
  await wait("安装后出现侧栏工作台", () => evaluate(`!!document.querySelector(${selector})`))
  assert.equal(resource.count(), 0, "安装完成后等待用户打开工作台")
  await click("打开 " + title, "button, a")
  const first = await loaded()
  const { connectionId } = await evaluate<{ connectionId: string }>("window.desktop.sessions.connect()")
  assert.ok(resource.mainDocuments.get("/plugins/" + pluginId + "/desktop/resources/workbench:html") === connectionId,
    "Main must read the resource under the renderer's live Desktop document")
  const firstId = bindingId(first), firstNode = first.frameTreeNodeId
  const route = await evaluate<string>("location.hash")
  assert.ok(route.startsWith("#/workbench/"))
  assert.equal(await evaluate(`document.querySelector(${selector}).getAttribute('aria-current')`), "page")
  assert.equal(await first.executeJavaScript("typeof window.desktop"), "undefined")
  const descriptor = await hostRequest(firstId, "host.describe")
  assert.equal(descriptor.placement, "main.page")
  assert.deepEqual(descriptor.capabilities, ["desktop:render"])
  assert.equal(Object.hasOwn(await hostRequest(firstId, "context.read"), "session"), false)
  await assert.rejects(() => hostRequest(firstId, "session.readSummary"))
  await first.executeJavaScript("document.querySelector('#note').value='线索一';document.querySelector('#settings').click();document.querySelector('#compact').click();document.querySelector('#save').click()")
  await wait("页面私有设置写入", () => first.executeJavaScript("document.querySelector('#status').textContent === '已保存'"))
  await open()
  assert.equal((await loaded()).frameTreeNodeId, firstNode)
  assert.equal(await first.executeJavaScript("document.querySelector('#settings').getAttribute('aria-selected')"), "true")
  assert.equal(await evaluate("location.hash"), route)
  await wait("重复点击聚焦原工作台", () => evaluate("document.activeElement?.tagName === 'IFRAME'"))
  assert.equal(resource.count(), 1)

  await click("插件", "nav button")
  await assertReleased(firstId, firstNode)
  win.webContents.navigationHistory.goBack()
  const back = await loaded()
  assert.notEqual(back.frameTreeNodeId, firstNode)
  assert.equal(await back.executeJavaScript("document.querySelector('#note').value"), "线索一")
  assert.equal(await back.executeJavaScript("document.querySelector('#compact').checked"), true)
  const backId = bindingId(back), backNode = back.frameTreeNodeId
  await click("关闭工作台")
  await home()
  await assertReleased(backId, backNode)

  resource.fail()
  win.focus()
  win.webContents.focus()
  await evaluate(`document.querySelector(${selector}).focus()`)
  assert.equal(await evaluate(`document.activeElement.matches(${selector})`), true)
  win.webContents.debugger.attach()
  try {
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
    await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
    await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
  } finally { win.webContents.debugger.detach() }
  await click("重试")
  const retried = await loaded()
  assert.equal(await evaluate("location.hash"), route)
  await retried.executeJavaScript("document.querySelector('#close').click()")
  await home()
  resource.pause()
  await open()
  try {
    await wait("插件资源读取已开始", async () => resource.held())
    await click("插件", "nav button")
  } finally { resource.resume() }
  await wait("切出工作台后仍在插件管理页", () => evaluate("location.hash === '#/plugins' && !document.querySelector('iframe[title=创作工作台]')"))
  await click("禁用 创作工作台", "[role=switch],button")
  await wait("管理页禁用后侧栏入口撤下", () => evaluate(`!document.querySelector(${selector})`))
  await click("启用 创作工作台", "[role=switch],button")
  await open()
  const pinned = await loaded()
  const pinnedNode = pinned.frameTreeNodeId, pinnedId = bindingId(pinned)
  await pinned.executeJavaScript("document.querySelector('#note').value='尚未保存的线索'")
  resource.setCatalogOffline(true)
  try {
    await assert.rejects(() => hostRequest(pinnedId, "host.describe"))
    await wait("目录读取失败时保留工作台", () => evaluate("document.body.innerText.includes('无法读取工作台目录')"))
  } finally { resource.setCatalogOffline(false) }
  await evaluate("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim()==='重试')?.click()")
  await wait("目录恢复", () => evaluate("!document.body.innerText.includes('无法读取工作台目录')"))
  assert.equal((await loaded()).frameTreeNodeId, pinnedNode)
  assert.equal(await pinned.executeJavaScript("document.querySelector('#note').value"), "尚未保存的线索")
  async function install(name: string) {
    const archive = await readArchive(name)
    const preview = await plugins.previewArchive({ archive, cwd: profile })
    assert.ok(preview.archiveDigest)
    await plugins.installArchive({ archive, cwd: profile, expectedArchiveDigest: preview.archiveDigest,
      approvedPermissions: ["desktop:render"], allowSourceChange: true })
  }
  await install("workbench-update.zip")
  await wait("更新等待明确重载", () => evaluate("Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim()==='加载新版本' || b.getAttribute('aria-label')==='加载新版本')"))
  assert.equal((await frame(title)).frameTreeNodeId, pinnedNode)
  await assert.rejects(() => hostRequest(pinnedId, "state.read"))
  await click("加载新版本")
  await wait("提示重载会丢失未保存的内容", () => evaluate("document.querySelector('[role=alertdialog]')?.innerText.includes('尚未保存的内容将丢失')"))
  await click("取消", "[role=alertdialog] button")
  assert.equal((await frame(title)).frameTreeNodeId, pinnedNode)
  assert.equal(await pinned.executeJavaScript("document.querySelector('#note').value"), "尚未保存的线索")
  await install("workbench.zip")
  await click("重新加载工作台")
  assert.equal(await pinned.executeJavaScript("document.querySelector('#note').value"), "尚未保存的线索")
  await assert.rejects(() => hostRequest(pinnedId, "state.read"))
  await click("重新加载", "[role=alertdialog] button")
  await assertReleased(pinnedId, pinnedNode)
  const rolledBack = await loaded()
  const rolledBackNode = rolledBack.frameTreeNodeId
  assert.equal(await rolledBack.executeJavaScript("document.querySelector('#note').value"), "线索一")
  await hostRequest(bindingId(rolledBack), "state.read")
  await install("workbench-update.zip")
  await click("加载新版本")
  await click("重新加载", "[role=alertdialog] button")
  const current = await wait("明确重载后创建新工作台", async () => {
    const page = await frame(title)
    return page.frameTreeNodeId !== rolledBackNode && page
  })
  await loaded()
  assert.equal(await current.executeJavaScript("document.querySelector('#note').value"), "")
  await current.executeJavaScript("document.querySelector('#note').value='新版便笺';document.querySelector('#save').click()")
  await wait("保存新版便笺", () => current.executeJavaScript("document.querySelector('#status').textContent === '已保存'"))
  const currentId = bindingId(current), currentNode = current.frameTreeNodeId
  await daemonRequest("/plugins/" + pluginId, { cwd: profile }, "DELETE")
  await home()
  await wait("卸载后侧栏移除入口", () => evaluate(`!document.querySelector(${selector})`))
  await assertReleased(currentId, currentNode)
}
