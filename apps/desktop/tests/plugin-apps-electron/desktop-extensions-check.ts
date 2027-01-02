import assert from "node:assert/strict"
import { readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { app, BrowserWindow, dialog, type WebFrameMain } from "electron"
import { VykorClient } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol"
import { checkSessionRecords, observeSessionTraffic } from "./session-records-check"
import { checkDownloads } from "./downloads-check"
import { checkWorkbench, observeWorkbenchResource } from "./workbench-check"

const desktop = process.env.VYKOR_UI_TEST_DESKTOP!
const profile = process.env.VYKOR_UI_TEST_PROFILE!
const phase = process.env.VYKOR_UI_TEST_PHASE!
app.setAppPath(desktop)
app.setPath("documents", profile)
// The image setting still chooses a local file through Electron.
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [join(profile, "import.png")] })
let win: BrowserWindow
function evaluate<T>(script: string): Promise<T> { return win.webContents.executeJavaScript(script, true) }
async function expectEventually<T>(label: string, read: () => Promise<T | undefined | null | false>): Promise<T> {
  let expired = false
  const deadline = Promise.withResolvers<undefined>()
  const timer = setTimeout(() => { expired = true; deadline.resolve(undefined) }, 22_000)
  try {
    while (!expired) {
      const value = await Promise.race([read(), deadline.promise])
      if (value) return value
      if (!expired) await delay(80)
    }
    const page = win && await Promise.race([
      evaluate(`location.hash + " " + document.body.innerText.slice(0,1600)`).catch(() => undefined),
      delay(1_000),
    ])
    throw new Error(label + (page ? " — " + page : ""))
  } finally { clearTimeout(timer) }
}
async function click(label: string, selector = "button, [role=menuitem]") {
  await expectEventually("点击 " + label, () => evaluate(`(() => {
    const e = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e =>
      !e.disabled && e.getClientRects().length && (e.getAttribute("aria-label") === ${JSON.stringify(label)} || e.textContent.trim() === ${JSON.stringify(label)}));
    if (e) { e.click(); return true }
  })()`))
}
async function floatingAction(title: string, action: string) {
  await click(title + "操作")
  await click(action, "[role=menuitem]")
}
async function selectCard(anchor: string, title: string) {
  const selector = '[id="' + anchor + '"] input[type="radio"]'
  await click(title, selector)
  await expectEventually("选中 " + title, () => evaluate(`document.querySelector(${JSON.stringify(selector + ":checked")})?.getAttribute("aria-label") === ${JSON.stringify(title)}`))
}

async function chooseArchive(name: string) {
  await click("插件", "nav button")
  await expectEventually("插件列表已加载", () => evaluate(`document.querySelector('input[aria-label="选择插件包"]') !== null &&
    !document.querySelector('[aria-label="正在加载插件"]') &&
    performance.getEntriesByType('resource').some(({name}) => new URL(name).pathname === '/plugins')`))
  await click("添加扩展")
  const devtools = win.webContents.debugger
  let input: number | undefined
  const chooserOpened = (_event: Electron.Event, method: string, params: { backendNodeId?: number }) => {
    if (method === "Page.fileChooserOpened") input = params.backendNodeId
  }
  devtools.attach("1.3")
  devtools.on("message", chooserOpened)
  try {
    await devtools.sendCommand("Page.enable")
    await devtools.sendCommand("DOM.enable")
    await devtools.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true })
    await click("导入插件包")
    const backendNodeId = await expectEventually("插件包选择器已打开", async () => input)
    await devtools.sendCommand("DOM.setFileInputFiles", { backendNodeId, files: [join(profile, name)] })
  } finally {
    devtools.removeListener("message", chooserOpened)
    if (devtools.isAttached()) devtools.detach()
  }
}

async function installVisuals() {
  await chooseArchive("visuals.zip")
  await expectEventually("真实安装权限预览", () => evaluate("document.querySelector('[role=alertdialog]')?.innerText.includes('桌面扩展')"))
  await click("安装", "[role=alertdialog] button")
  await expectEventually("安装回执", () => evaluate("document.body.innerText.includes('已安装或更新')"))
}

async function checkThemeUndo() {
  win.webContents.on("console-message", (_event, level, message) => {
    if (level >= 3) console.error(message)
  })
  win.focus()
  win.webContents.focus()
  await installVisuals()
  await appearance()
  await click("浅色主题")
  await selectCard("start.visual", "狐狸画像")
  await selectCard("shell.brand", "狐狸工作室")
  await selectCard("appearance.theme", "雾青")
  await click("调整配色")
  await click("另存为我的主题")
  await evaluate("document.querySelector('input[aria-label=主题名称]').focus()")
  await win.webContents.insertText("海盐")
  await click("保存主题")
  await expectEventually("创建个人主题", () => evaluate("!!document.querySelector('input[type=radio][aria-label=海盐]:checked')"))
  await selectCard("appearance.theme", "陶土")
  const matches = (background: string, foreground: string) => evaluate<boolean>(`(() => {
    const root = getComputedStyle(document.documentElement);
    return root.getPropertyValue('--background').trim().toUpperCase() === ${JSON.stringify(background)}
      && root.getPropertyValue('--foreground').trim().toUpperCase() === ${JSON.stringify(foreground)};
  })()`)
  await expectEventually("陶土配色生效", () => matches("#F8F2EA", "#352820"))

  const customBackground = "#FFF1CF"
  const customForeground = "#263544"
  await click("调整配色")
  for (const [field, color] of [["background", customBackground], ["foreground", customForeground]]) {
    await click(field === "background" ? "背景色" : "前景色")
    await evaluate(`document.getElementById('appearance-${field}-color').select()`)
    await win.webContents.insertText(color)
  }
  await click("应用")
  await expectEventually("手调颜色应用到桌面", () => matches(customBackground, customForeground))
  await selectCard("appearance.theme", "海盐")
  await expectEventually("切换后使用个人主题的配色", () => matches("#E8F2F2", "#1E353A"))
  await click("撤销主题切换")
  await expectEventually("撤销恢复陶土的手调颜色", async () => await matches(customBackground, customForeground) &&
    await evaluate("document.getElementById('appearance.theme').querySelector('input:checked')?.getAttribute('aria-label')==='陶土'"))
  assert.deepEqual(await evaluate("['start.visual','shell.brand'].map(id => document.getElementById(id).querySelector('input:checked')?.getAttribute('aria-label'))"), ["狐狸画像", "狐狸工作室"])
}
async function appearance() { await click("打开设置"); await click("外观", "[data-settings-sidebar] button") }
async function leaveSettings() {
  if (await evaluate("!!document.querySelector('[data-settings-sidebar]')")) await click("返回应用")
}
async function foxDetails() {
  await leaveSettings()
  await click("插件", "nav button")
  if (!(await evaluate("!!document.querySelector('[aria-label=\"狐狸桌面 插件详情\"]')"))) {
    await click("查看 狐狸桌面 详情")
  }
}
async function start() { await leaveSettings(); await click("新对话", "nav button") }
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
async function daemonRegistry(): Promise<{ url: string; token: string }> {
  return JSON.parse(await readFile(join(process.env.VYKOR_CONFIG_DIR!, "data/daemon/registry.json"), "utf8"))
}
async function readArchive(name: string): Promise<File> {
  return new File([new Uint8Array(await readFile(join(profile, name)))], name)
}
async function archiveClient() {
  const { url, token } = await daemonRegistry()
  return new VykorClient({ baseUrl: url, token }).plugins
}
async function daemonRequest(path: string, body: object, method = "POST") {
  const r = await daemonRegistry()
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
  if (phase === "install" || phase === "session" || phase === "workbench")
    await expectEventually("侧栏已装入测试项目", () => evaluate("document.body.innerText.includes('春天的记录')"))
  if (phase === "downloads") {
    await checkDownloads({ win, evaluate, wait: expectEventually, click, frame, profile, chooseArchive })
  } else if (phase === "appearance") {
    await checkThemeUndo()
  } else if (phase === "workbench") {
    await checkWorkbench({ win, evaluate, wait: expectEventually, click, frame, profile, daemonRequest,
      plugins: await archiveClient(), chooseArchive, readArchive, resource: workbenchResource! })
  } else if (phase === "session") {
    await checkSessionRecords({ win, evaluate, wait: expectEventually, click, frame, daemonRequest, profile,
      plugins: await archiveClient(), chooseArchive, readArchive, traffic: sessionTraffic! })
  } else if (phase === "install") {
    const pet = await expectEventually("独立宠物窗口", async () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith("#/pet")))
    const petState = await evaluate("window.desktop.pet.getState()")
    await installVisuals()
    await click("查看 狐狸桌面 详情")
    await click("选择起始页造型", "a")
    await expectEventually("从插件详情定位造型", () => evaluate("document.getElementById('start.visual')?.contains(document.activeElement)"))
    await selectCard("start.visual", "狐狸画像")
    await selectCard("appearance.theme", "陶土")
    await expectEventually("陶土配色实际应用", () => evaluate("['#F8F2EA','#292321'].includes(document.documentElement.style.getPropertyValue('--background').toUpperCase())"))
    await selectCard("shell.brand", "狐狸工作室")
    await foxDetails()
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
    const left = await evaluate<number>(section + ".getBoundingClientRect().x")
    await evaluate("document.querySelector('[aria-label=\"移动 计时器\"]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))")
    await expectEventually("键盘向左移动浮窗 8px", () => evaluate(section + ".getBoundingClientRect().x === " + (left - 8)))
    await click("重启恢复 计时器", "[role=switch]")
    await click("打开浮窗 临时计时器")
    await readyTimer("临时计时器")
    await start()
    await expectEventually("品牌和静态造型生效", () => evaluate("document.body.innerText.includes('狐狸工作室') && [...document.images].some(img => img.alt === '狐狸画像' && img.naturalWidth > 0)"))
    await click("浮窗验收对话")
    await expectEventually("对话中保持浮窗", () => evaluate("location.hash.includes('/conversation/desktop-visual-check') && !!document.querySelector('iframe[title=计时器]')"))
    await click("插件", "nav button")
    assert.equal(timer.frameTreeNodeId, (await frame("计时器")).frameTreeNodeId)
    await floatingAction("计时器", "收起")
    await expectEventually("收起时暂停宿主访问", () => read("(async()=>{try{await (await window.desktopHost).context.read();return false}catch{return true}})()"))
    await floatingAction("计时器", "展开")
    assert.equal(await read("document.querySelector('button').textContent"), "暂停")
    await expectEventually("跨页收到窗口上下文", () => read("window.pages.includes('plugins')"))
    await appearance()
    await selectCard("start.visual", "像素狐狸")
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
    await expectEventually("登记本机图片", () => evaluate("document.getElementById('start.visual')?.querySelector('input:checked')?.getAttribute('aria-label')?.includes('import')"))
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
    const plugins = await archiveClient()
    const archive = await readArchive("updated.zip")
    const preview = await plugins.previewArchive({ cwd: profile, archive })
    await plugins.installArchive({ cwd: profile, archive, expectedArchiveDigest: preview.archiveDigest,
      approvedPermissions: preview.requestedPermissions, allowSourceChange: true })
    await click("计时器操作")
    await expectEventually("新版本等待明确重载", () => evaluate("Array.from(document.querySelectorAll('[role=menuitem]')).some(item => item.textContent.trim() === '加载新版本')"))
    assert.equal(restored.frameTreeNodeId, (await frame("计时器")).frameTreeNodeId)
    assert.equal(await restored.executeJavaScript("(async()=>{try {await (await window.desktopHost).state.read();return false}catch{return true}})()"), true)
    await click("加载新版本", "[role=menuitem]")
    await click("重新加载", "[role=alertdialog] button")
    await expectEventually("明确重载后新实例", async () => (await frame("计时器")).frameTreeNodeId !== restoredId)
    const updated = await readyTimer()
    assert.equal(await updated.executeJavaScript("(async()=> (await window.desktopHost).state.read())()"), null)
    await changePlugin("disable")
    await expectEventually("从后台停用后移除静置浮窗", () => evaluate("!document.querySelector('iframe[title=计时器]')"))
    await appearance()
    await expectEventually("停用后移除候选", () => evaluate("!!document.getElementById('start.visual') && !document.querySelector('input[type=radio][aria-label=狐狸画像]')"))
    await changePlugin("enable")
    await foxDetails()
    await click("打开浮窗 计时器")
    await readyTimer()
    await daemonRequest("/settings", { path: "plugins.uiEnabled", value: false }, "PATCH")
    await expectEventually("全局关闭插件界面后移除静置浮窗", () => evaluate("!document.querySelector('iframe[title=计时器]') && !document.querySelector('[aria-label=\"打开浮窗 计时器\"]')"))
    await daemonRequest("/settings", { path: "plugins.uiEnabled", value: true }, "PATCH")
    await foxDetails()
    await click("打开浮窗 计时器")
    await readyTimer()
    await floatingAction("计时器", "关闭")
    await expectEventually("关闭释放页面", () => evaluate("!document.querySelector('iframe[title=计时器]')"))
    await foxDetails()
    await click("打开浮窗 计时器")
    await readyTimer()
    await changePlugin("uninstall")
    await expectEventually("卸载移除入口及浮窗", () => evaluate("!document.querySelector('[aria-label=\"打开浮窗 计时器\"]') && !document.querySelector('iframe[title=计时器]')"))
  }
  console.log("desktop-extensions: passed " + phase)
}
const sessionTraffic = phase === "session" ? observeSessionTraffic() : undefined
const workbenchResource = phase === "workbench" ? observeWorkbenchResource(daemonRegistry) : undefined
require(join(desktop, "out/desktop-extensions/main/index.js"))
void run().then(() => app.quit()).catch(error => { console.error(error); app.exit(1) })
