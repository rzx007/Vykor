import assert from "node:assert/strict"
import { join } from "node:path"
import type { BrowserWindow, WebFrameMain } from "electron"

export function observeSessionTraffic() {
  const original = globalThis.fetch
  let paused = false, waiting = false
  let release: (() => void) | undefined
  const streams = new Map<string, number>()
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    const session = url.searchParams.get("sessionId")
    if (url.pathname === "/events/stream" && session) streams.set(session, (streams.get(session) ?? 0) + 1)
    const response = await original(input, init)
    if (paused && url.pathname === "/sessions/record-a/messages/record-a-2/parts/record-a-tool") {
      waiting = true
      await new Promise<void>(resolve => { release = resolve })
    }
    return response
  }
  return {
    streams,
    delayDetail() { paused = true; waiting = false },
    hasDelayedResponse: () => waiting,
    releaseDetail() { paused = false; release?.() },
  }
}

interface DesktopCheck {
  win: BrowserWindow
  evaluate<T>(script: string): Promise<T>
  wait<T>(label: string, read: () => Promise<T | null | undefined | false>): Promise<T>
  click(label: string, selector?: string): Promise<void>
  frame(title: string): Promise<WebFrameMain>
  daemonRequest(path: string, body: object, method?: string): Promise<{ archiveDigest?: string }>
  profile: string
  traffic: ReturnType<typeof observeSessionTraffic>
}

export async function checkSessionRecords({ win, evaluate, wait, click, frame, daemonRequest, profile, traffic }: DesktopCheck) {
  const visibleText = (view: WebFrameMain) => view.executeJavaScript("document.body?.innerText ?? ''")
  const inView = async (title: string, expected: string) => {
    return wait(title + "显示" + expected, async () => {
      const view = await frame(title)
      if (view.isDestroyed()) return false
      let text: string
      try { text = await visibleText(view) }
      catch (error) { if (view.isDestroyed()) return false; throw error }
      return text.includes(expected) ? view : false
    })
  }
  const inRow = async (view: WebFrameMain, id: string, label: string) => {
    await wait("记录按钮 " + label, () => view.executeJavaScript(`(() => {
      const row = document.querySelector('[data-message="' + ${JSON.stringify(id)} + '"]')
      const button = Array.from(row?.querySelectorAll('button') || []).find(b => !b.disabled && b.textContent === ${JSON.stringify(label)})
      if (button) { button.click(); return true }
    })()`))
  }
  const draft = "[contenteditable=true]"
  const waitDraft = (text: string) => wait("当前草稿 " + text, () => evaluate(`Array.from(document.querySelectorAll('${draft}')).some(e => e.textContent.includes(${JSON.stringify(text)}))`))
  const openChat = async (title: string, id: string) => {
    await click(title)
    await wait("进入 " + title, () => evaluate(`location.hash.includes('/conversation/${id}')`))
  }
  await click("插件", "nav button")
  await click("添加扩展")
  await click("导入插件包")
  await wait("真实原生组件运行权限提示", () => evaluate(
    "document.querySelector('[role=alertdialog]')?.textContent.includes('在桌面界面中运行插件代码')"
  ))
  for (const capability of ["session.readSummary", "session.readContent", "navigation.revealMessage", "composer.insert"]) {
    await wait("安装授权 " + capability, () => evaluate(`(() => {
      const toggle = document.querySelector('[role=alertdialog] [role=switch][data-permission="desktop:${capability}"]')
      if (!toggle) return false
      if (toggle.getAttribute('aria-checked') === 'true') return true
      toggle.click()
      return false
    })()`))
  }
  await click("安装", "[role=alertdialog] button")
  await wait("安装完成", () => evaluate("document.body.innerText.includes('已安装或更新')"))
  await openChat("春天的记录", "record-a")
  await wait("可编辑会话草稿", () => evaluate(`(() => { const e = Array.from(document.querySelectorAll('${draft}')).find(el => el.checkVisibility()); if(e){e.focus(); return true} })()`))
  await win.webContents.insertText("原有草稿。")
  await waitDraft("原有草稿。")
  const chooseTemplate = () => wait("选择记录模板", () => evaluate(`(() => {
    const select = document.querySelector('select[aria-label="选择记录模板"]')
    if (!select?.checkVisibility() || select.disabled) return false
    select.value = '整理讨论'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`))
  await chooseTemplate()
  await click("追加到草稿", "[role=alertdialog] button")
  await waitDraft("请整理这次讨论的结论和待办事项。")
  await wait("追加后继续编辑", () => evaluate("document.activeElement?.isContentEditable"))
  await click("开始专注计时")
  await wait("计时器实际走时", () => evaluate(
    "document.querySelector('button[aria-label=暂停专注计时]')?.textContent.includes('24:')"
  ))
  const bounds = win.getBounds()
  const [minWidth, minHeight] = win.getMinimumSize()
  try {
    win.setMinimumSize(400, minHeight)
    win.setSize(570, bounds.height)
    await click("更多右侧扩展")
    await click("暂停专注计时")
  } finally {
    win.setMinimumSize(minWidth, minHeight)
    win.setBounds(bounds)
  }
  const pausedTime = () => evaluate<string | null>("document.querySelector('button[aria-label=开始专注计时]')?.textContent ?? null")
  const paused = await wait("拉宽后保留已暂停时间", async () => {
    const value = await pausedTime()
    return value?.includes("24:") && value
  })
  await click("打开会话记录")
  const view = await inView("会话记录", "春天的记录第1条")
  assert.match(await visibleText(view), /105 条消息/)
  for (const count of [100, 105]) {
    await view.executeJavaScript("document.querySelector('#more').click()")
    await wait("分页到 " + count, () => view.executeJavaScript("document.querySelectorAll('[data-message]').length === " + count))
  }
  assert.equal(await view.executeJavaScript("document.querySelector('#more').hidden"), true)
  await inRow(view, "record-a-2", "查看工具 Read")
  await wait("公开工具详情", async () => (await visibleText(view)).includes("春季工具详情"))
  assert.doesNotMatch(await visibleText(view), /内部记录不可见|隐藏推理不可见/)
  await inRow(view, "record-a-1", "定位原消息")
  await wait("原消息进入可见对话区域", () => evaluate(`(() => {
    const target = document.querySelector('[data-message-id="record-a-1"]')
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    if (!target?.checkVisibility() || !viewport?.checkVisibility()) return false
    const a = target.getBoundingClientRect(), b = viewport.getBoundingClientRect()
    return a.top < b.bottom && a.bottom > b.top
  })()`))
  await click("打开记录面板")
  const panel = await inView("记录面板", "春天的记录第1条")
  assert.equal(traffic.streams.get("record-a"), 1, "多个视图复用会话订阅")
  await inRow(panel, "record-a-1", "引用到草稿")
  await click("取消", "[role=alertdialog] button")
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('${draft}')).some(e => e.textContent.includes('摘录：'))`), false)
  await inRow(panel, "record-a-1", "引用到草稿")
  await click("追加到草稿", "[role=alertdialog] button")
  await waitDraft("摘录：春天的记录第1条")
  await waitDraft("原有草稿。")
  await click("会话记录", "[role=tab],button")
  const original = await inView("会话记录", "春天的记录第2条")
  await original.executeJavaScript("const box=document.querySelector('#filter');box.value='第2条';box.dispatchEvent(new Event('input'))")
  await wait("会话筛选保存", () => original.executeJavaScript("document.querySelectorAll('[data-message]').length===1"))
  traffic.delayDetail()
  await inRow(original, "record-a-2", "查看工具 Read")
  await wait("工具详情已从后台返回并被延迟", async () => traffic.hasDelayedResponse())
  try {
    await openChat("冬天的记录", "record-b")
    await wait("另一会话独立计时", async () => (await pausedTime())?.includes("25:00"))
    await click("打开会话记录")
    const winter = await inView("会话记录", "冬天的记录第1条")
    traffic.releaseDetail()
    assert.notEqual(original.frameTreeNodeId, winter.frameTreeNodeId)
    assert.doesNotMatch(await visibleText(winter), /春天|春季工具详情/)
    assert.equal(await winter.executeJavaScript("document.querySelector('#filter').value"), "")
    await openChat("春天的记录", "record-a")
    await wait("返回原会话仍已暂停", async () => await pausedTime() === paused)
    const back = await inView("会话记录", "春天的记录第2条")
    assert.equal(back.frameTreeNodeId, original.frameTreeNodeId)
    assert.equal(await back.executeJavaScript("document.querySelector('#filter').value"), "第2条")
    assert.equal(await back.executeJavaScript("Array.from(document.querySelectorAll('pre')).some(el => el.textContent.includes('春季工具详情'))"), false)
  } finally { traffic.releaseDetail() }

  await click("插件", "nav button")
  await click("查看 会话记录助手 详情")
  await click("打开浮窗 当前会话摘要")
  await inView("当前会话摘要", "当前没有打开的会话")
  await click("打开 记录显示偏好")
  const prefs = await inView("记录显示偏好", "保存行间距")
  await wait("偏好表单就绪并提交", () => prefs.executeJavaScript(`(() => {
    const save = document.querySelector('#save-density')
    if (!save?.checkVisibility() || !save.onclick) return false
    document.querySelector('#density').value = '紧凑'
    save.click()
    return true
  })()`))
  await wait("自定义设置保存", async () => (await visibleText(prefs)).includes("行间距已保存"))
  await wait("原生设置同步自定义页的保存结果", () => evaluate("document.querySelector('[role=combobox][aria-label=行间距]')?.innerText.includes('紧凑')"))
  await openChat("冬天的记录", "record-b")
  await inView("当前会话摘要", "冬天的记录")

  // Re-approve the identical package with summary only, using the same install endpoint as the UI.
  const archivePath = join(profile, "records.zip")
  const preview = await daemonRequest("/plugins/archive/preview", { cwd: profile, archivePath })
  assert.ok(preview.archiveDigest)
  await daemonRequest("/plugins/archive/install", { cwd: profile, archivePath, expectedArchiveDigest: preview.archiveDigest,
    approvedPermissions: ["desktop:render", "desktop:nativeComponent", "desktop:session.readSummary"], allowSourceChange: true })
  await click("打开会话记录")
  const limited = await inView("会话记录", "未批准读取会话正文")
  await wait("撤正文后冬天的摘要仍可读", async () => (await visibleText(limited)).includes("冬天的记录 · 2 条消息"))
  assert.doesNotMatch(await visibleText(limited), /冬天的记录第1条/)
  await click("对话", "[role=tab]")
  if (await evaluate("document.querySelector('button[aria-label=更多左侧扩展]')?.checkVisibility()"))
    await click("更多左侧扩展")
  await chooseTemplate()
  await wait("未授权时提示原因", () => evaluate("document.body.innerText.includes('此插件未获准插入草稿')"))
  assert.equal(await evaluate(`document.querySelector('[role=alertdialog]') !== null ||
    Array.from(document.querySelectorAll('${draft}')).some(e => e.textContent.includes('请整理这次讨论'))`), false)
  await openChat("春天的记录", "record-a")
  const previouslyHidden = await inView("会话记录", "未批准读取会话正文")
  await wait("切回原会话后只读春天的摘要", async () => (await visibleText(previouslyHidden)).includes("春天的记录 · 105 条消息"))
  assert.doesNotMatch(await visibleText(previouslyHidden), /春天的记录第2条/)
  const closedFrameId = previouslyHidden.frameTreeNodeId
  await daemonRequest("/plugins/example.session-records/disable", { cwd: profile })
  await wait("停用后释放记录页和输入框控件", async () =>
    !win.webContents.mainFrame.framesInSubtree.some(f => !f.isDestroyed() && f.frameTreeNodeId === closedFrameId) &&
    await evaluate("!document.querySelector('[data-composer-extension]')"))
  // Read both conversations in the original version before upgrading with a reduced grant.
  await daemonRequest("/plugins/archive/install", { cwd: profile, archivePath, expectedArchiveDigest: preview.archiveDigest,
    approvedPermissions: ["desktop:render", "desktop:nativeComponent", "desktop:session.readSummary", "desktop:session.readContent"], allowSourceChange: true })
  await daemonRequest("/plugins/example.session-records/enable", { cwd: profile })
  await click("打开会话记录")
  const springNode = (await inView("会话记录", "春天的记录第2条")).frameTreeNodeId
  await openChat("冬天的记录", "record-b")
  await click("打开会话记录")
  const winterNode = (await inView("会话记录", "冬天的记录第1条")).frameTreeNodeId
  const updatePath = join(profile, "records-update.zip")
  const update = await daemonRequest("/plugins/archive/preview", { cwd: profile, archivePath: updatePath })
  assert.ok(update.archiveDigest)
  await daemonRequest("/plugins/archive/install", { cwd: profile, archivePath: updatePath, expectedArchiveDigest: update.archiveDigest,
    approvedPermissions: ["desktop:render", "desktop:nativeComponent", "desktop:session.readSummary"], allowSourceChange: true })
  await wait("升级撤权同时释放已显示和已隐藏的旧记录页", async () =>
    !win.webContents.mainFrame.framesInSubtree.some(f => !f.isDestroyed() && [springNode, winterNode].includes(f.frameTreeNodeId)))
  const reopen = () => click("重新打开页面", '[role=status][aria-label="会话记录"] button')
  await reopen()
  const winter = await inView("会话记录", "未批准读取会话正文")
  await wait("升级后重新打开冬天的摘要", async () => (await visibleText(winter)).includes("冬天的记录 · 2 条消息"))
  assert.doesNotMatch(await visibleText(winter), /冬天的记录第1条/)
  await openChat("春天的记录", "record-a")
  await reopen()
  const spring = await inView("会话记录", "未批准读取会话正文")
  await wait("升级后重新打开春天的摘要", async () => (await visibleText(spring)).includes("春天的记录 · 105 条消息"))
  assert.doesNotMatch(await visibleText(spring), /春天的记录第2条/)
  await daemonRequest("/plugins/example.session-records/disable", { cwd: profile })
  await wait("停用后释放会话视图和浮窗", () => evaluate("!document.querySelector('iframe[title=会话记录],iframe[title=记录面板],iframe[title=当前会话摘要]')"))
}
