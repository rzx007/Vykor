import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createServer, type ServerResponse } from "node:http"
import { join } from "node:path"
import { session, type Session } from "electron"
import type { DesktopCheck } from "./workbench-check"
import type { DownloadRecord } from "../../src/shared/downloads"

type Check = Pick<DesktopCheck, "win" | "evaluate" | "wait" | "click" | "frame" | "profile" | "chooseArchive">

export async function checkDownloads({ win, evaluate, wait, click, frame, profile, chooseArchive }: Check) {
  const list = () => evaluate<DownloadRecord[]>("window.desktop.downloads.list()")
  // Only substitute the user's destination. Production code still owns the DownloadItem.
  function chooseFile(partition: Session, filename: string) {
    const target = join(profile, filename)
    partition.prependOnceListener("will-download", (_event, item) => {
      const configure = item.setSaveDialogOptions.bind(item)
      item.setSaveDialogOptions = options => {
        assert.equal(options.title, "保存下载文件")
        configure(options)
        item.setSavePath(target)
      }
    })
    return target
  }
  win.show()
  win.focus()
  await click("春天的记录")
  await chooseArchive("downloads.zip")
  const permission = 'document.querySelector(\'[data-permission="desktop:files.download"]\')'
  await wait("下载授权", () => evaluate("!!" + permission))
  await evaluate(`if (${permission}.getAttribute("aria-checked") !== "true") ${permission}.click()`)
  await click("安装", "[role=alertdialog] button")
  await click("创作工作台", "nav button")
  const view = await frame("创作工作台")
  await wait("插件页面就绪", () => view.executeJavaScript("document.querySelector('#save')?.disabled === false"))
  const focusPage = () => wait("插件在前台且有焦点", async () => {
    if (!win.isFocused()) win.focus()
    if (!win.webContents.isFocused()) win.webContents.focus()
    return evaluate<boolean>(`(() => {
      const page = document.querySelector('iframe[title=创作工作台]')
      page.focus()
      return document.hasFocus() && document.activeElement === page && page.checkVisibility()
    })()`)
  })
  await focusPage()
  const output = chooseFile(win.webContents.session, "chosen.txt")
  const accepted = await view.executeJavaScript(`window.vykor.connect().then(({desktop}) =>
    desktop.files.download({filename:'export.txt',blob:new Blob(['插件文件'])}))`, true)
  assert.equal(accepted, true)
  await wait("插件下载已完成", async () => (await list()).some(row => row.source.kind === "plugin" && row.state === "completed"))
  assert.equal(await readFile(output, "utf8"), "插件文件")
  await focusPage()
  const linkTarget = chooseFile(win.webContents.session, "link.txt")
  await view.executeJavaScript(`{
    const a = document.createElement('a')
    a.download = 'link.txt'
    a.href = URL.createObjectURL(new Blob(['download link']))
    document.body.append(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(a.href)
  }`, true)
  await wait("原生附件链接已完成", async () => (await list()).filter(row => row.state === "completed").length === 2)
  assert.equal(await readFile(linkTarget, "utf8"), "download link")
  console.log("downloads: installed plugin, SDK and native Blob link passed")
  await click("关闭工作台")
  const firstChunk = Buffer.alloc(128 * 1024, 65)
  const lastChunk = Buffer.alloc(firstChunk.length, 66)
  let requests = 0
  let pending: ServerResponse | undefined
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "sample=yes; HttpOnly" })
      res.end('<a id="save" download href="/attachment">save</a>')
    } else if (req.url === "/attachment" && req.headers.cookie === "sample=yes") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="report.txt"', "Content-Length": firstChunk.length + lastChunk.length })
      res.write(firstChunk)
      pending = res
      requests++
    } else { res.writeHead(404); res.end() }
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const url = "http://127.0.0.1:" + address.port + "/"
    await click("视图")
    await wait("打开浏览器菜单", () => evaluate(`(() => {
      const item = Array.from(document.querySelectorAll('[role=menuitem]')).find(e => e.textContent.trim().startsWith('打开浏览器'))
      if (item) { item.click(); return true }
    })()`))
    await wait("浏览器初始标签已加载", () => evaluate(`(() => {
      const tab = document.querySelector('webview')
      return tab && tab.getURL() === 'about:blank' && !tab.isLoading()
    })()`).catch(() => false))
    await evaluate(`{
      const address = document.querySelector('input[aria-label=浏览器地址]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(address, ${JSON.stringify(url)})
      address.dispatchEvent(new Event('input', {bubbles:true}))
    }`)
    await evaluate("document.querySelector('input[aria-label=浏览器地址]').form.requestSubmit()")
    const guest = "Array.from(document.querySelectorAll('webview')).find(node=>node.getURL() === " + JSON.stringify(url) + ")"
    await wait("浏览器下载页就绪", () => evaluate(guest + "?.executeJavaScript(\"!!document.getElementById('save')\")").catch(() => false))
    const start = async (filename: string) => {
      const file = chooseFile(session.fromPartition("persist:vykor-browser"), filename)
      await evaluate(guest + ".executeJavaScript(\"document.getElementById('save').click()\",true)")
      await wait("下载中出现顶部入口", () => evaluate("!!document.querySelector('button[aria-label=下载中心]')"))
      const active = await wait("浏览器下载进度", async () => (await list()).find(row =>
        row.source.kind === "browser" && row.state === "progressing" && row.received === firstChunk.length && row.total === firstChunk.length + lastChunk.length))
      assert.ok(!("path" in active))
      return { file, id: active.id }
    }
    const first = await start("browser.txt")
    pending!.end(lastChunk)
    await wait("浏览器下载完成", async () => (await list()).some(row => row.id === first.id && row.state === "completed"))
    assert.deepEqual(await readFile(first.file), Buffer.concat([firstChunk, lastChunk]))
    const second = await start("cancelled.txt")
    await click("下载中心", "button[aria-label=下载中心]")
    await click("取消下载 report.txt")
    await wait("取消真实传输", async () => (await list()).some(row => row.id === second.id && row.state === "cancelled"))
    assert.equal(requests, 2, "每次点击只应有一次原始附件请求")
    assert.equal((await list()).length, 4)
    await click("下载中心", "button[aria-label=下载中心]")
    await wait("空闲后收起顶部入口", () => evaluate("!document.querySelector('button[aria-label=下载中心]')"))
    await click("视图")
    await click("下载中心", "[role=menuitem]")
    await wait("历史中显示插件和网页下载", () => evaluate(`!!document.querySelector('[aria-label="打开文件 chosen.txt"]') &&
      !!document.querySelector('[aria-label="打开文件 browser.txt"]')`))
    await click("清除下载记录")
    await wait("清空下载中心", async () => !(await list()).length)
    assert.deepEqual(await readFile(first.file), Buffer.concat([firstChunk, lastChunk]))
    console.log("downloads: browser cookie, progress, bytes, cancel, history and clear passed")
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
