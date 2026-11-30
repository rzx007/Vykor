import assert from "node:assert/strict"
import { readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { app, BrowserWindow, dialog, type WebFrameMain } from "electron"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol"
import { checkSessionRecords, observeSessionTraffic } from "./session-records-check"
import { checkWorkbench, observeWorkbenchResource } from "./workbench-check"

const desktop = process.env.VYKOR_UI_TEST_DESKTOP!
const profile = process.env.VYKOR_UI_TEST_PROFILE!
const phase = process.env.VYKOR_UI_TEST_PHASE!
app.setAppPath(desktop)
app.setPath("documents", profile)
// The OS chooser is the only substituted UI. Main imports the chosen file and the user confirms in the real dialog.
dialog.showOpenDialog = async (...args) => {
  const options = args.at(-1) as Electron.OpenDialogOptions
  const archive = phase === "workbench" ? "workbench.zip" : phase === "session" ? "records.zip" : "visuals.zip"
  const file = options.title === "导入插件" ? archive : "import.png"
  return { canceled: false, filePaths: [join(profile, file)] }
}
let win: BrowserWindow
function evaluate<T>(script: string): Promise<T> { return win.webContents.executeJavaScript(script, true) }
async function expectEventually<T>(label: string, read: () => Promise<T | undefined | null | false>): Promise<T> {
  const end = Date.now() + 22_000
  do {
    const value = await read()
    if (value) return value
    await delay(80)
  } while (Date.now() < end)
  const page = win && await evaluate("location.hash+' '+document.body.innerText.slice(0,1600)")
  throw new Error(label + " — " + page)
}
async function click(label: string, selector = "button, [role=menuitem]") {
  await expectEventually("点击 " + label, () => evaluate(`(() => {
    const e = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e =>
      !e.disabled && e.getClientRects().length && (e.getAttribute("aria-label") === ${JSON.stringify(label)} || e.textContent.trim() === ${JSON.stringify(label)}));
    if (e) { e.click(); return true }
  })()`))
}
async function select(label: string, title: string) {
  await openOptions(label)
  await click(title, '[role="option"]')
  await expectEventually("保存 " + title, () => evaluate(`document.querySelector(${JSON.stringify('[role="combobox"][aria-label="' + label + '"]')})?.textContent.trim() === ${JSON.stringify(title)}`))
}
async function openOptions(label: string) {
  await expectEventually("聚焦 " + label, () => evaluate(`(() => {
    const control = document.querySelector(${JSON.stringify('[role="combobox"][aria-label="' + label + '"]')});
    if (!control || control.disabled) return false;
    control.focus(); return true;
  })()`))
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "ArrowDown" })
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "ArrowDown" })
  await expectEventually("展开 " + label, () => evaluate("!!document.querySelector('[role=listbox]')"))
}
async function appearance() { await click("打开设置"); await click("外观", "[data-settings-sidebar] button") }
async function start() { await click("返回应用"); await click("新对话", "nav button") }
async function frame(title: string): Promise<WebFrameMain> {
  const selector = JSON.stringify("iframe[title='" + title + "']")
  return expectEventually(title + " 子页面", async () => {
    const url = await evaluate<string | undefined>(`Array.from(document.querySelectorAll(${selector})).find(f => f.checkVisibility())?.src`)
    return url && win.webContents.mainFrame.framesInSubtree.find(f => !f.isDestroyed() && f.url === url) || undefined
  })
}
async function readyTimer(title = "计时器") {
  const timer = await frame(title)
  await expectEventually(title + " SDK 就绪", () => timer.executeJavaScript("window.desktopHost && window.desktopHost.then(host=>host.host.describe())"))
  return timer
}
async function daemonRequest(path: string, body: object, method = "POST") {
  const r = JSON.parse(await readFile(join(process.env.VYKOR_CONFIG_DIR!, "data/daemon/registry.json"), "utf8"))
  const response = await fetch(new URL(path, r.url), { method, headers: { Authorization: "Bearer " + r.token, "Content-Type": "application/json", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) }, body: JSON.stringify(body) })
  const data = await response.json()
  assert.equal(response.status, 200, JSON.stringify(data))
  return data
}
async function changePlugin(action: "disable" | "enable" | "uninstall") {
  const path = "/plugins/example.desktop-visuals"
  await daemonRequest(action === "uninstall" ? path : path + "/" + action, { cwd: profile }, action === "uninstall" ? "DELETE" : "POST")
}

async function run() {
  await app.whenReady()
  win = await expectEventually("主窗口", async () => BrowserWindow.getAllWindows().find(w => /index\.html#\/(?!pet)/.test(w.webContents.getURL())))
  if (phase === "workbench") {
    await checkWorkbench({ win, evaluate, wait: expectEventually, click, frame, profile, daemonRequest, resource: workbenchResource! })
  } else if (phase === "session") {
    await checkSessionRecords({ win, evaluate, wait: expectEventually, click, frame, daemonRequest, profile, traffic: sessionTraffic! })
  } else if (phase === "install") {
    const pet = await expectEventually("独立宠物窗口", async () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith("#/pet")))
    const petState = await evaluate("window.desktop.pet.getState()")
    await click("插件", "nav button")
    await click("添加扩展")
    await click("导入插件包")
    await expectEventually("真实安装权限预览", () => evaluate("document.querySelector('[role=alertdialog]')?.innerText.includes('桌面扩展')"))
    await click("安装", "[role=alertdialog] button")
    await expectEventually("安装回执", () => evaluate("document.body.innerText.includes('已安装或更新')"))
    await appearance()
    await select("起始页造型", "狐狸画像")
    await select("插件主题", "陶土")
    await expectEventually("陶土配色实际应用", () => evaluate("['#F8F2EA','#292321'].includes(document.documentElement.style.getPropertyValue('--background').toUpperCase())"))
    await select("应用内品牌", "狐狸工作室")
    await click("打开浮窗 计时器")
    const timer = await readyTimer()
    const read = (js: string) => timer.executeJavaScript(js)
    assert.equal(await read("document.querySelector('button').click(); document.querySelector('button').textContent"), "暂停")
    assert.equal(await read("typeof window.desktop"), "undefined")
    assert.equal(await read("(async()=>{const host=await window.desktopHost; await host.state.write({count:3});return (await host.state.read()).count})()"), 3)
    const surface = await read("(async()=> (await window.desktopHost).surface.read())()")
    assert.ok(surface.width > 0 && surface.height > 0 && surface.seed && surface.visible)
    await read("(async()=>{const host=await window.desktopHost;window.pages=[];await host.context.subscribe(ctx=>window.pages.push(ctx.page))})()")
    const section = "document.querySelector('section[aria-label=计时器]')"
    const left = await evaluate<number>(section + ".offsetLeft")
    await evaluate("document.querySelector('[aria-label=\"移动 计时器\"]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))")
    await expectEventually("键盘移动浮窗", () => evaluate(section + ".offsetLeft < " + left))
    await click("重启恢复 计时器", "[role=switch]")
    await click("打开浮窗 临时计时器")
    await readyTimer("临时计时器")
    await start()
    await expectEventually("品牌和静态造型生效", () => evaluate("document.body.innerText.includes('狐狸工作室') && [...document.images].some(img => img.alt === '狐狸画像' && img.naturalWidth > 0)"))
    await click("浮窗验收对话")
    await expectEventually("对话中保持浮窗", () => evaluate("location.hash.includes('/conversation/desktop-visual-check') && !!document.querySelector('iframe[title=计时器]')"))
    await click("插件", "nav button")
    assert.equal(timer.frameTreeNodeId, (await frame("计时器")).frameTreeNodeId)
    await click("收起 计时器")
    await expectEventually("收起时暂停宿主访问", () => read("(async()=>{try{await (await window.desktopHost).context.read();return false}catch{return true}})()"))
    await click("展开 计时器")
    assert.equal(await read("document.querySelector('button').textContent"), "暂停")
    await expectEventually("跨页收到窗口上下文", () => read("window.pages.includes('plugins')"))
    await appearance()
    await select("起始页造型", "像素狐狸")
    await start()
    const fox = await frame("像素狐狸")
    assert.equal(await fox.executeJavaScript("document.querySelector('canvas').getContext('2d').getImageData(24,24,1,1).data[3]"), 255)
    await appearance()
    await expectEventually("离开起始页释放狐狸", () => evaluate("!document.querySelector('iframe[title=像素狐狸]')"))
    await click("开启", "[aria-labelledby=reduced-motion-label] button")
    await start()
    await expectEventually("减少动态显示静态封面", () => evaluate("!document.querySelector('iframe[title=像素狐狸]') && [...document.images].some(i=>i.alt==='像素狐狸' && i.naturalWidth)"))
    await appearance()
    await click("导入本机图片或动画")
    await expectEventually("登记本机图片", () => evaluate("document.querySelector('[role=combobox][aria-label=起始页造型]')?.textContent.includes('import')"))
    await rename(join(profile, "import.png"), join(profile, "moved.png"))
    await start()
    await expectEventually("移动原文件后仍可显示", () => evaluate("[...document.images].some(i=>i.alt.includes('import') && i.naturalWidth)"))
    assert.deepEqual(await evaluate("window.desktop.pet.getState()"), petState)
    assert.equal(await pet.webContents.executeJavaScript("!!document.querySelector('[data-pet-window]') && !document.querySelector('iframe')"), true)
  } else {
    const restored = await readyTimer()
    const restoredId = restored.frameTreeNodeId
    assert.equal(await evaluate("!!document.querySelector('iframe[title=临时计时器]')"), false)
    assert.equal(await restored.executeJavaScript("(async()=> (await (await window.desktopHost).state.read()).count)()"), 3)
    const archivePath = join(profile, "updated.zip")
    const preview = await daemonRequest("/plugins/archive/preview", { cwd: profile, archivePath })
    await daemonRequest("/plugins/archive/install", { cwd: profile, archivePath, expectedArchiveDigest: preview.archiveDigest,
      approvedPermissions: preview.requestedPermissions, allowSourceChange: true })
    await expectEventually("新版本等待明确重载", () => evaluate("document.querySelector('[aria-label=\"重新加载 计时器\"]')?.title === '加载新版本'"))
    assert.equal(restored.frameTreeNodeId, (await frame("计时器")).frameTreeNodeId)
    assert.equal(await restored.executeJavaScript("(async()=>{try {await (await window.desktopHost).state.read();return false}catch{return true}})()"), true)
    await click("重新加载 计时器")
    await click("重新加载", "[role=alertdialog] button")
    await expectEventually("明确重载后新实例", async () => (await frame("计时器")).frameTreeNodeId !== restoredId)
    const updated = await readyTimer()
    assert.equal(await updated.executeJavaScript("(async()=> (await window.desktopHost).state.read())()"), null)
    await changePlugin("disable")
    await expectEventually("从后台停用后移除静置浮窗", () => evaluate("!document.querySelector('iframe[title=计时器]')"))
    await appearance()
    await openOptions("起始页造型")
    assert.equal(await evaluate("[...document.querySelectorAll('[role=option]')].some(o => o.textContent.includes('狐狸画像'))"), false)
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" })
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" })
    await changePlugin("enable")
    await click("打开浮窗 计时器")
    await readyTimer()
    await daemonRequest("/settings", { path: "plugins.uiEnabled", value: false }, "PATCH")
    await expectEventually("全局关闭插件界面后移除静置浮窗", () => evaluate("!document.querySelector('iframe[title=计时器]') && !document.querySelector('[aria-label=\"打开浮窗 计时器\"]')"))
    await daemonRequest("/settings", { path: "plugins.uiEnabled", value: true }, "PATCH")
    await click("打开浮窗 计时器")
    await readyTimer()
    await click("关闭 计时器")
    await expectEventually("关闭释放页面", () => evaluate("!document.querySelector('iframe[title=计时器]')"))
    await click("打开浮窗 计时器")
    await readyTimer()
    await changePlugin("uninstall")
    await expectEventually("卸载移除入口及浮窗", () => evaluate("!document.querySelector('[aria-label=\"打开浮窗 计时器\"]') && !document.querySelector('iframe[title=计时器]')"))
  }
  console.log("desktop-extensions: passed " + phase)
}
const sessionTraffic = phase === "session" ? observeSessionTraffic() : undefined
const workbenchResource = phase === "workbench" ? observeWorkbenchResource() : undefined
require(join(desktop, "out/desktop-extensions/main/index.js"))
void run().then(() => app.quit()).catch(error => { console.error(error); app.exit(1) })
