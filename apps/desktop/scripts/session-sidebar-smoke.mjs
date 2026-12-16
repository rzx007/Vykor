import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { once } from "node:events"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { promisify, stripVTControlCharacters } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"

const exec = promisify(execFile)
const repo = process.cwd()
const desktop = resolve("apps/desktop")
const mode = process.argv[2] ?? "web"
assert.ok(["web", "web-write", "web-auxiliary", "web-attachments", "web-read-images", "web-extensions", "dev", "dev-projects", "dev-handoff", "packaged", "offline"].includes(mode), "Unknown smoke mode")
const writingWeb = mode === "web-write"
const auxiliaryWeb = mode === "web-auxiliary"
const attachmentWeb = mode === "web-attachments"
const readImageWeb = mode === "web-read-images"
const extensionWeb = mode === "web-extensions"
const web = mode === "web" || writingWeb || auxiliaryWeb || attachmentWeb || readImageWeb || extensionWeb
const newProjectTest = mode === "dev-projects"
const handoffTest = mode === "dev-handoff"
const development = mode === "dev" || newProjectTest || handoffTest
const profile = await mkdtemp(join(tmpdir(), "vykor-sidebar-smoke-"))
const root = join(profile, "root")
const args = ["--import", pathToFileURL(resolve("apps/cli/node_modules/tsx/dist/loader.mjs")).href]
const cli = [...args, resolve("apps/cli/src/index.ts"), "--data-root", root]
const env = { ...process.env, HOME: profile, USERPROFILE: profile, VYKOR_AGENT_ENVIRONMENT: "native", VYKOR_DISABLE_MODELS_FETCH: "1" }
delete env.VYKOR_CONFIG_DIR
delete env.VYKOR_DESKTOP_SESSION_PROJECTS
delete env.ELECTRON_RUN_AS_NODE
const children = []
const output = []
function run(executable, args, cwd = repo, extraEnv = {}) {
  const child = spawn(executable, args, { cwd, env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  child.stdout.on("data", bytes => output.push(String(bytes)))
  child.stderr.on("data", bytes => output.push(String(bytes)))
  child.on("error", error => output.push(error.message + "\n"))
  children.push(child)
  return child
}
async function until(check, label, ms = 120000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const value = await check()
      if (value) return value
    } catch { /* not ready */ }
    await delay(250)
  }
  throw Error(label)
}
async function connect(port, urlMatches) {
  const target = await until(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    return list.find(tab => tab.type === "page" && urlMatches(tab.url))
  }, "No matching debuggable page", 240000)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { socket.addEventListener("open", ok); socket.addEventListener("error", fail) })
  const pending = new Map()
  const exceptions = []
  const calls = []
  let sequence = 0
  socket.addEventListener("message", ({ data }) => {
    const parsed = JSON.parse(data)
    if (parsed.id) {
      const callback = pending.get(parsed.id)
      pending.delete(parsed.id)
      callback?.(parsed)
    } else if (parsed.method === "Runtime.exceptionThrown") {
      exceptions.push(parsed.params.exceptionDetails.exception?.description ?? parsed.params.exceptionDetails.text)
    } else if (parsed.method === "Network.requestWillBeSent") {
      const { url, method, headers } = parsed.params.request
      const headerNames = Object.entries(headers).find(([name]) => name.toLowerCase() === "access-control-request-headers")?.[1]
      calls.push({ url, method, headerNames })
    }
  })
  const call = (method, params = {}) => new Promise((ok, fail) => {
    const id = ++sequence
    pending.set(id, response => response.error ? fail(new Error(response.error.message)) : ok(response.result))
    socket.send(JSON.stringify({ id, method, params }))
  })
  await call("Runtime.enable"); await call("Network.enable")
  return {
    call, calls, exceptions, targetId: target.id, close: () => socket.close(),
    async evaluate(expression) {
      const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    },
  }
}

function openChrome(webUrl) {
  const chrome = process.env.VYKOR_SMOKE_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe"
  run(chrome, ["--headless", "--disable-gpu", "--no-first-run", "--remote-debugging-port=9431", `--user-data-dir=${join(profile, "chrome")}`, webUrl],
    repo, { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE })
  return connect(9431, url => url === webUrl + "/")
}
let browser
let secondBrowser
let terminal
let modelServer
let daemonProcess
let finishReply
const setInput = (selector, value) => `{const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));}`
const setMessage = value => `{const input=document.querySelector('textarea[aria-label="消息"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));}`
const liveReply = "sidebar-fixture-live-prefix"
const finalReply = "sidebar-fixture-final"
const remainingReply = "sidebar-fixture-after-tab-close"
const desktopReply = "sidebar-fixture-desktop-composer"
const model = "sidebar-fixture-model"
const provider = "sidebar-fixture-provider"
const history = "sidebar commonkeyword Alpha visible"
const handoffCases = [
  { request: "另开一个会话，继续处理项目交接任务。", title: "继续项目任务", instruction: "交接验收：在项目目录继续。" },
  { request: "另开一个会话，在独立工作副本中继续。", title: "隔离的交接任务", instruction: "交接验收：在独立目录继续。", location: "worktree" },
  { request: "另开一个会话，继续执行待批准的写入。", title: "重试后等待批准", instruction: "交接验收：申请批准后写入。" },
]
const handoffModelReply = "交接验收：目标任务已完成。"
const imageFixture = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII="

async function checkGeneratedImage(page, daemonUrl) {
  await until(() => page.evaluate(`document.querySelector('img[alt="生成的图片"]')?.naturalWidth === 2`),
    "The conversation did not render the generated image", 15000)
  assert.ok(page.calls.some(call => call.method === "GET" &&
    call.url === daemonUrl + "/sessions/alpha-active/messages/alpha-image-message/parts/alpha-image"))
}

async function clickText(page, label) {
  await until(() => page.evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`),
    "No enabled button: " + label, 20000)
  return page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})?.click()`)
}

async function checkAuxiliaryWeb(page, { project, webUrl, daemonUrl, registryPath, startDaemon }) {
  const { CURRENT_PROTOCOL_VERSION } = await import("@rzx/client")
  const operations = ["create", "create.reconcile", "prompt", "prompt.reconcile", "auxiliary.destroy", "prompt.edit",
    "session.fork", "session.rename", "session.pin", "session.configure", "session.archive", "session.delete"]
  const alias = crypto.randomUUID()
  const admin = async (path, body, method = body === undefined ? "GET" : "POST") => {
    const { token } = JSON.parse(await readFile(registryPath, "utf8"))
    return fetch(daemonUrl + path, { method, headers: { authorization: "Bearer " + token,
      "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  }
  const issue = async (clientId) => {
    const response = await admin("/session-access", { projectIds: [project], operations,
      origin: webUrl, ...(clientId ? { clientId } : {}) })
    assert.equal(response.status, 201, await response.clone().text())
    return response.json()
  }
  const see = async (tab, text) => until(() => tab.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`),
    "Auxiliary Web did not display " + text, 20000)
  const connectGrant = async (tab, grant) => {
    await tab.evaluate(setInput("input[type=password]", grant.token))
    await tab.evaluate("document.querySelector('input[type=password]').form.requestSubmit()")
    await see(tab, "已连接")
  }
  const instrument = async tab => tab.evaluate(`{
    window.fixtureAuxRequests=[];
    const original=window.fetch.bind(window);
    window.fetch=async (url, options)=>{
      const path=new URL(String(url)).pathname;
      if(options?.method==='POST') window.fixtureAuxRequests.push({path,body:JSON.parse(options.body)});
      const response=await original(url,options);
      if(response.ok && path===window.fixtureAuxDrop){window.fixtureAuxDrop=undefined;throw new TypeError('Fixture lost success response');}
      return response;
    };
  }`)
  const latestCreate = tab => tab.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').at(-1).body")
  const panelReady = (tab, label) => until(() => tab.evaluate(`Boolean(document.querySelector('aside[aria-label="${label}"] textarea'))`),
    label + " composer did not open", 20000)
  const write = async (tab, label, text) => {
    await tab.evaluate(`{const section=document.querySelector('aside[aria-label="${label}"]'); const input=section.querySelector('textarea[aria-label="消息"]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event('input',{bubbles:true}));}`)
    await tab.evaluate(`document.querySelector('aside[aria-label="${label}"] form[aria-label="消息草稿"]').requestSubmit()`)
    await until(() => tab.evaluate(`document.querySelector('aside[aria-label="${label}"] textarea[aria-label="消息"]')?.value === ""`),
      "The accepted message did not clear its draft")
  }
  const closeEntry = (tab, id) => tab.evaluate(`document.querySelector('[data-temporary-id="${id}"] button:last-of-type').click()`)
  const readState = async id => {
    const response = await admin(`/sessions/${id}/state`)
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  let grant = await issue(alias)
  await instrument(page)
  await connectGrant(page, grant)
  await page.evaluate("window.fixtureAuxDrop='/sessions/temporary'")
  await clickText(page, "临时聊天")
  await see(page, "临时聊天暂未打开")
  const first = await latestCreate(page)
  await clickText(page, "重试打开")
  await panelReady(page, "临时聊天")
  assert.equal(await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').length"), 1)
  await write(page, "临时聊天", "auxiliary-first-input")
  assert.equal((await readState(first.id)).inputs.filter(input => input.content === "auxiliary-first-input").length, 1)
  assert.equal(await page.evaluate("Object.values(localStorage).join(' ').includes('auxiliary-first-input')"), false)
  await until(async () => {
    const state = await readState(first.id)
    return state.session.status === "idle" && state.runs.length > 0 && state.runs.every(run => !["pending", "running"].includes(run.status))
  }, "The original run did not finish before editing", 20000)
  await until(() => page.evaluate("Boolean(document.querySelector('aside[aria-label=\"临时聊天\"] button[aria-label=\"重新编辑\"]:enabled'))"),
    "Temporary latest message could not be edited", 20000)
  await page.evaluate("document.querySelector('aside[aria-label=\"临时聊天\"] button[aria-label=\"重新编辑\"]').click()")
  await page.evaluate(`{const editor=document.getElementById('latest-message-editor');editor.focus();
    const range=document.createRange();range.selectNodeContents(editor);const selected=window.getSelection();selected.removeAllRanges();selected.addRange(range);}`)
  await page.call("Input.insertText", { text: "auxiliary-edited-input" })
  await until(() => page.evaluate("document.getElementById('latest-message-editor')?.textContent==='auxiliary-edited-input'"),
    "Rich editor did not apply the typed replacement")
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
  await page.evaluate("document.getElementById('latest-message-editor').closest('form').requestSubmit()")
  try {
    await until(async () => {
      if ((await readState(first.id)).inputs.some(input => input.content === "auxiliary-edited-input")) return true
      // The terminal event can precede the runtime releasing its active lane.
      if (await page.evaluate("document.body.innerText.includes('Wait for the active session run')"))
        await clickText(page, "重试编辑")
      return false
    }, "Web transcript edit never reached the real ordinary edit route", 20000)
  } catch (error) {
    error.message += await page.evaluate("JSON.stringify({text:document.body.innerText,requests:window.fixtureAuxRequests})")
    throw error
  }
  const editRequest = await page.evaluate(`window.fixtureAuxRequests.find(r=>r.path==='/sessions/${first.id}/prompts/latest/edit')`)
  assert.ok(editRequest?.body.id)
  assert.equal((await readState(first.id)).inputs.filter(input => input.id === editRequest.body.id).length, 1)
  const renewal = await issue(alias)
  await connectGrant(page, renewal)
  assert.equal((await admin("/session-access/" + grant.id, undefined, "DELETE")).status, 204)
  grant = renewal
  await page.evaluate(`document.querySelector('[data-temporary-id="${first.id}"] button').click()`)
  await panelReady(page, "临时聊天")
  assert.equal((await readState(first.id)).session.id, first.id)
  await page.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  await until(() => page.evaluate("!document.querySelector('aside[aria-label=\"临时聊天\"] form[aria-label=\"消息草稿\"] button[type=submit]:enabled')"),
    "Offline temporary composer retained stale access", 20000)
  await page.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  await panelReady(page, "临时聊天")
  await page.evaluate(`window.fixtureAuxDrop='/sessions/${first.id}/temporary/destroy'`)
  await closeEntry(page, first.id)
  await see(page, "临时聊天暂未关闭")
  await closeEntry(page, first.id)
  await until(() => page.evaluate(`!document.querySelector('[data-temporary-id="${first.id}"]')`), "Closed temporary entry was not removed")
  assert.equal(await page.evaluate(`window.fixtureAuxRequests.filter(r=>r.path==='/sessions/${first.id}/temporary/destroy').length`), 1)

  await clickText(page, "Alpha visible")
  await see(page, "查看 Agent · Review child")
  await clickText(page, "查看 Agent · Review child")
  await see(page, "Real Agent child fixture history")
  assert.ok(page.calls.some(call => call.url.includes("/sessions/fixture-agent-child/state?") && call.url.includes("agentTaskId=fixture-agent-task")))
  await clickText(page, "关闭 Agent 详情")
  await clickText(page, "分支会话")
  const persistentFork = await until(() => page.evaluate("window.fixtureAuxRequests.find(r=>r.path==='/sessions/alpha-active/fork-persistent')?.body.forkID"),
    "Persistent fork UI never submitted")
  await until(() => page.evaluate(`Boolean(document.querySelector('section[data-session-id="${persistentFork}"] input[aria-label="会话名称"]'))`),
    "Persistent fork never opened", 20000)
  await page.evaluate(setInput('section[data-session-id="' + persistentFork + '"] input[aria-label="会话名称"]', "Auxiliary fork renamed"))
  await clickText(page, "重命名")
  await until(async () => (await readState(persistentFork)).session.title === "Auxiliary fork renamed", "Web rename was not persisted")
  await clickText(page, "置顶会话")
  await until(async () => (await readState(persistentFork)).session.metadata.desktop?.pinnedAt > 0, "Web pin was not persisted")
  await page.evaluate(`document.querySelector('section[data-session-id="${persistentFork}"] select[aria-label="审批模式"]').closest('details').querySelector('summary').click()`)
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
  await until(() => page.evaluate(`Boolean(document.querySelector('section[data-session-id="${persistentFork}"] select[aria-label="审批模式"]:enabled'))`),
    "Execution settings were not ready", 20000)
  await page.evaluate(`{const select=document.querySelector('section[data-session-id="${persistentFork}"] select[aria-label="审批模式"]');select.value='ask';select.dispatchEvent(new Event('change',{bubbles:true}));}`)
  await until(async () => (await readState(persistentFork)).session.metadata.runtime?.approvalMode === "ask", "Web configuration was not persisted")
  await clickText(page, "归档会话")
  await until(async () => (await readState(persistentFork)).session.status === "archived", "Web archive was not persisted")
  await clickText(page, "删除会话")
  await until(async () => (await admin(`/sessions/${persistentFork}/state`)).status === 404, "Web delete did not remove the fork")
  assert.equal((await readState("alpha-active")).session.title, "Alpha visible")
  await clickText(page, "Alpha visible")
  await until(() => page.evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='侧边聊天'&&!b.disabled)"), "Parent access after fork operations did not recover")
  await clickText(page, "侧边聊天")
  await panelReady(page, "侧边聊天")
  const fork = await page.evaluate("window.fixtureAuxRequests.find(r=>r.path==='/sessions/alpha-active/side-chat').body")
  await write(page, "侧边聊天", "auxiliary-side-input")
  assert.equal((await readState(fork.id)).session.parentId, "alpha-active")
  await clickText(page, "Alpha other")
  assert.equal(await page.evaluate("Boolean(document.querySelector('aside[aria-label=\"侧边聊天\"]'))"), false)
  await clickText(page, "Alpha visible")
  await until(() => page.evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='侧边聊天'&&!b.disabled)"), "Parent access did not recover")
  await clickText(page, "侧边聊天")
  await panelReady(page, "侧边聊天")
  assert.equal(await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/alpha-active/side-chat').length"), 1)

  await page.evaluate("window.fixtureAuxDrop='/sessions/temporary'")
  await clickText(page, "临时聊天")
  await see(page, "临时聊天暂未打开")
  const old = await latestCreate(page)
  const other = await issue()
  await connectGrant(page, other)
  const count = await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').length")
  await clickText(page, "重试打开")
  await see(page, "客户端身份已变化")
  assert.equal(await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').length"), count)
  assert.equal((await readState(old.id)).session.id, old.id)

  await clickText(page, "临时聊天")
  await panelReady(page, "临时聊天")
  const ownedHere = await latestCreate(page)
  const secondUrl = webUrl + "/?auxiliary=second"
  await page.call("Target.createTarget", { url: secondUrl })
  secondBrowser = await connect(9431, url => url === secondUrl)
  await until(() => secondBrowser.evaluate("Boolean(document.querySelector('input[type=password]'))"), "Second page unavailable")
  await instrument(secondBrowser)
  await connectGrant(secondBrowser, other)
  await clickText(secondBrowser, "临时聊天")
  await panelReady(secondBrowser, "临时聊天")
  const ownedThere = await latestCreate(secondBrowser)
  assert.notEqual(ownedHere.id, ownedThere.id)
  await closeEntry(page, ownedHere.id)
  await until(() => page.evaluate(`!document.querySelector('[data-temporary-id="${ownedHere.id}"]')`), "Page-owned close did not finish")
  assert.equal((await readState(ownedThere.id)).session.id, ownedThere.id)
  assert.equal((await admin("/session-access/" + other.id, undefined, "DELETE")).status, 204)
  await until(() => secondBrowser.evaluate("!document.querySelector('aside[aria-label=\"临时聊天\"] textarea')"), "Revoked temporary view remained active", 20000)
  secondBrowser.close()
  secondBrowser = undefined

  const restartAlias = crypto.randomUUID()
  grant = await issue(restartAlias)
  await connectGrant(page, grant)
  await page.evaluate("window.fixtureAuxDrop='/sessions/temporary'")
  await clickText(page, "临时聊天")
  await see(page, "临时聊天暂未打开")
  const beforeRestart = await latestCreate(page)
  const previous = daemonProcess
  previous.kill()
  if (previous.exitCode === null && previous.signalCode === null) await once(previous, "exit")
  await startDaemon()
  const afterRestart = await issue(restartAlias)
  await connectGrant(page, afterRestart)
  const posts = await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').length")
  await page.evaluate(`document.querySelector('[data-temporary-id="${beforeRestart.id}"] button').click()`)
  await see(page, "客户端身份已变化")
  assert.equal(await page.evaluate("window.fixtureAuxRequests.filter(r=>r.path==='/sessions/temporary').length"), posts)
  assert.equal(await page.evaluate("typeof window.desktop"), "undefined")
  assert.equal((await readState("alpha-active")).session.id, "alpha-active")
  console.log("web-auxiliary: real temporary/side-chat sends, Agent details, lost replies, source/owner changes, offline reconnect, restart, revoke and page-owned close passed")
}

async function startFixtureModel(projectPath) {
  let replyCount = 0
  modelServer = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) if (writingWeb || auxiliaryWeb || attachmentWeb || handoffTest) body += chunk
    if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    response.writeHead(200, { "content-type": "text/event-stream" })
    const frame = (delta, finish = null) => "data: " + JSON.stringify({
      id: "chatcmpl-sidebar-fixture", object: "chat.completion.chunk", created: 0, model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + "\n\n"
    if (handoffTest) {
      const messages = JSON.parse(body).messages
      const lastUser = JSON.stringify(messages.findLast(message => message.role === "user")?.content) ?? ""
      const tool = (id, name, input) => response.end(frame({ role: "assistant", tool_calls: [{ index: 0, id,
        type: "function", function: { name, arguments: JSON.stringify(input) } }] }) + frame({}, "tool_calls") + "data: [DONE]\n\n")
      const fixture = handoffCases.find(item => lastUser.includes(item.request))
      if (fixture && messages.at(-1)?.role !== "tool") {
        const { title, instruction, location } = fixture
        tool("handoff-fixture-" + handoffCases.indexOf(fixture), "SessionHandoff", { title, instruction, location })
        return
      }
      if (lastUser.includes(handoffCases[2].instruction) && messages.at(-1)?.role !== "tool") {
        tool("handoff-fixture-write", "Write", { file_path: join(projectPath, "handoff-approved.txt"), content: "approved once" })
        return
      }
      if (lastUser.includes(handoffCases[0].instruction) && !fixture) {
        response.write(frame({ role: "assistant", content: "交接验收：目标正在运行。" }))
        await new Promise(resolve => { finishReply = resolve; response.once("close", resolve) })
        finishReply = undefined
      }
      if (!response.destroyed) response.end(frame({ role: "assistant", content: fixture ? "交接已记录。" : handoffModelReply }) + frame({}, "stop") + "data: [DONE]\n\n")
      return
    }
    if (writingWeb || auxiliaryWeb || attachmentWeb) {
      const messages = JSON.parse(body).messages
      const last = messages.at(-1)
      const lastUser = JSON.stringify(messages.findLast(message => message.role === "user")?.content)
      if (last.role === "tool") {
        response.end(frame({ content: "浏览器审批后的回复" }) + frame({}, "stop") + "data: [DONE]\n\n")
      } else if (lastUser.includes("web-approval")) {
        response.end(frame({ tool_calls: [{ index: 0, id: "web-fixture-write", type: "function", function: {
          name: "Write", arguments: JSON.stringify({ file_path: join(projectPath, "approved.txt"), content: "approved once" }),
        } }] }) + frame({}, "tool_calls") + "data: [DONE]\n\n")
      } else if (lastUser.includes("web-hold")) {
        response.write(frame({ role: "assistant", content: liveReply }))
        await new Promise(resolve => { finishReply = resolve; response.once("close", resolve) })
        finishReply = undefined
        if (!response.destroyed) response.end(frame({}, "stop") + "data: [DONE]\n\n")
      } else {
        response.end(frame({ role: "assistant", content: "浏览器发送后的回复" }) + frame({}, "stop") + "data: [DONE]\n\n")
      }
      return
    }
    const finalText = ++replyCount === 1 ? finalReply : mode === "dev" ? desktopReply : remainingReply
    const released = new Promise(resolve => { finishReply = () => { finishReply = undefined; resolve() } })
    response.write(frame({ role: "assistant", content: liveReply }))
    await released
    response.end(frame({ content: "\n\n" + "line of deterministic reply\n\n".repeat(200) + finalText }) +
      frame({}, "stop") + "data: [DONE]\n\n")
  }).listen(0, "127.0.0.1")
  await once(modelServer, "listening")
  await writeFile(join(root, "settings.json"), JSON.stringify({
    provider, model, apiFormat: "openai",
    customProviders: [{ id: provider, displayName: "Sidebar fixture", apiFormat: "openai",
      baseUrl: "http://127.0.0.1:" + modelServer.address().port + "/v1",
      models: [{ id: model, displayName: model }] }],
    permission: { mode: writingWeb || handoffTest ? "ask" : "default" }, plugins: { enabled: false },
    memory: { enabled: false, sessionMemoryEnabled: false, autoExtractEnabled: false, autoDreamEnabled: false },
  }))
  await writeFile(join(root, "credentials.json"), JSON.stringify({ [provider]: { api_key: "isolated-fixture" } }))
}

async function openCli(daemonUrl, registryPath, cwd) {
  const { token } = JSON.parse(await readFile(registryPath, "utf8"))
  const { spawn: spawnTerminal } = createRequire(import.meta.url)(join(desktop, "node_modules/node-pty"))
  terminal = spawnTerminal(process.execPath, [
    ...cli, "--tui", "--daemon-url", daemonUrl, "--daemon-token", token,
  ], { cwd, env, cols: 120, rows: 40 })
  let transcript = ""
  terminal.onData(chunk => { transcript = (transcript + stripVTControlCharacters(chunk)).slice(-16_000) })
  await until(() => transcript.includes("Ask anything"), "CLI composer was unavailable", 60000)
  await typePrompt(terminal, "/sessions open alpha-active")
  await until(() => transcript.includes("Alpha visible") || transcript.includes("sidebar commonkeyword"),
    "CLI did not open the existing session", 25000).catch(error => {
      console.error("CLI terminal:", transcript.slice(-3500))
      throw error
    })
  return terminal
}

async function typePrompt(tui, text) {
  tui.write(text)
  await delay(150)
  tui.write("\r")
}

async function checkLiveReply(pages, daemonUrl, registryPath, cwd) {
  const tui = await openCli(daemonUrl, registryPath, cwd)
  const see = async (page, text) => until(() => page.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`),
    "Conversation did not display " + text, 25000)
  const seeCompleted = async (page, text) => until(() => page.evaluate(`[...document.querySelectorAll('[data-message-id]')].some(row =>
    row.innerText.includes(${JSON.stringify(text)}) && row.querySelector('[data-task-duration]')?.textContent.includes('已完成，用时'))`),
    "Conversation did not display completed state for " + text, 25000)
  await typePrompt(tui, "Generate the fixture reply.")
  try {
    await Promise.all(pages.map(page => see(page, liveReply)))
    assert.equal(await pages[0].evaluate(`document.body.innerText.includes(${JSON.stringify(finalReply)})`), false)
  } catch (error) {
    for (const page of pages) console.error("Observation:", await page.evaluate("document.body.innerText.slice(-1400)"), page.exceptions.slice(-3))
    throw error
  } finally { finishReply?.() }
  await Promise.all(pages.map(page => seeCompleted(page, finalReply)))
  const { token } = JSON.parse(await readFile(registryPath, "utf8"))
  await until(async () => {
    const result = await fetch(daemonUrl + "/sessions/alpha-active/state", {
      headers: { authorization: "Bearer " + token, "x-vykor-protocol-version": "8" },
    }).then(response => response.json())
    return result.runs?.at(-1)?.status === "completed"
  }, "CLI reply did not reach completed state", 10000)
  if (pages.length > 1) {
    await pages[0].call("Target.closeTarget", { targetId: pages[1].targetId })
    secondBrowser?.close()
    secondBrowser = undefined
    await typePrompt(tui, "Generate another fixture reply.")
    await until(() => typeof finishReply === "function", "Remaining observation lost its model reply", 10000)
    finishReply()
    await seeCompleted(pages[0], remainingReply)
  }
}

async function checkDesktopHandoff(page, { project, daemonUrl, registryPath, cwd }) {
  const { CURRENT_PROTOCOL_VERSION } = await import("@rzx/client")
  const Database = createRequire(resolve("packages/services/package.json"))("better-sqlite3")
  const { token } = JSON.parse(await readFile(registryPath, "utf8"))
  const headers = { authorization: "Bearer " + token, "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION) }
  const sourceId = "alpha-active"
  const approvedFile = join(cwd, "handoff-approved.txt")
  const read = async path => {
    const response = await fetch(daemonUrl + path, { headers })
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    return body
  }
  const targets = async title => (await read("/sessions")).sessions.filter(session => session.title === title)
  const state = id => read(`/sessions/${id}/state`)
  const see = text => until(() => page.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`),
    "Desktop did not show " + text, 25000)
  const atSession = id => page.evaluate(`location.hash.split('?')[0] === ${JSON.stringify("#/conversation/" + id)}`)
  const cardFor = title => `[...document.querySelectorAll('[data-message-id] [role=status]')]
    .find(status=>status.previousElementSibling?.textContent===${JSON.stringify(title)})?.closest('section[aria-label="会话交接"]')`
  const cardShows = (title, status) => page.evaluate(`Boolean((${cardFor(title)})?.innerText.includes(${JSON.stringify(status)}))`)
  const seeCard = (title, status) => until(() => cardShows(title, status),
    `Handoff card ${title} did not show ${status}`, 25000)
  const hasButton = (label, scope = "document") => `[...(${scope})?.querySelectorAll('button') ?? []].find(b=>!b.disabled&&b.getClientRects().length&&(b.textContent.trim()===${JSON.stringify(label)}||b.getAttribute('aria-label')===${JSON.stringify(label)}))`
  const click = async (label, scope) => {
    const button = hasButton(label, scope)
    await until(() => page.evaluate(`Boolean(${button})`), "Desktop handoff button unavailable: " + label, 25000)
    await page.evaluate(`(${button}).click()`)
  }
  const send = async fixture => {
    const editor = "document.querySelector('#message-composer[contenteditable=true]')"
    await until(() => page.evaluate(`Boolean(${editor}) && !document.querySelector('[role=combobox]') &&
      document.body.innerText.includes(${JSON.stringify(history)})`), "Desktop composer unavailable", 15000)
    assert.equal(await atSession(sourceId), true)
    await page.call("Page.bringToFront")
    await until(() => page.evaluate(`(() => {
      const editor = ${editor}; editor?.focus();
      return document.hasFocus() && document.activeElement === editor;
    })()`), "Desktop composer did not take focus", 10000)
    await page.call("Input.insertText", { text: fixture.request })
    await until(() => page.evaluate(`(${editor})?.textContent.includes(${JSON.stringify(fixture.request)})`),
      "The Desktop editor did not receive the handoff prompt", 10000)
    await click("发送", `${editor}?.closest('form')`)
  }
  const openOrigin = async () => {
    await click("来源会话")
    await until(() => atSession(sourceId), "Source link did not reopen the source")
  }
  const database = new Database(join(root, "data/session-runtime/sessions.db"), { fileMustExist: true })
  try {
    for (const [index, fixture] of handoffCases.entries()) {
      const retry = index === 2
      let initialReceipt
      if (retry) {
        database.exec(`CREATE TRIGGER fixture_fail_handoff BEFORE INSERT ON session_input
          WHEN NEW.content = '${fixture.instruction}' BEGIN SELECT RAISE(ABORT, 'handoff smoke rejected first input'); END`)
      }
      await send(fixture)
      if (retry) {
        await seeCard(fixture.title, "提交失败")
        assert.deepEqual(await targets(fixture.title), [])
        initialReceipt = (await state(sourceId)).parts.find(part => part.toolUseId === `handoff-fixture-${index}`)?.metadata.sessionHandoff
        assert.ok(initialReceipt?.sessionId && initialReceipt.inputId)
        assert.equal(initialReceipt.runId, undefined)
        database.exec("DROP TRIGGER fixture_fail_handoff")
        await page.evaluate(`(() => {
          const fetch = window.fetch;
          window.fetch = async (url, options) => {
            const response = await fetch(url, options);
            if (response.ok && options?.method === 'POST' && new URL(String(url)).pathname === '/sessions/alpha-active/handoff-retry') {
              window.fixtureLostHandoffRetry = true;
              window.fetch = fetch;
              throw new TypeError('Fixture lost the handoff retry response');
            }
            return response;
          };
        })()`)
        await click("核对并重试", cardFor(fixture.title))
        await until(() => page.evaluate("window.fixtureLostHandoffRetry === true"), "Fixture did not drop the retry response", 25000)
        assert.deepEqual((await targets(fixture.title)).map(target => target.id), [initialReceipt.sessionId])
        const recovered = await until(async () => {
          if (await cardShows(fixture.title, "等待批准")) return "observed"
          return await cardShows(fixture.title, "核对或重试失败") && "retry"
        }, "The lost retry response did not reach the card", 25000)
        if (recovered === "retry")
          await page.evaluate(`(${hasButton("核对并重试", cardFor(fixture.title))})?.click()`)
        await seeCard(fixture.title, "等待批准")
        await assert.rejects(readFile(approvedFile), { code: "ENOENT" })
      } else if (index === 0) {
        await seeCard(fixture.title, "处理中")
        finishReply?.()
      }
      if (!retry) await seeCard(fixture.title, "已完成")
      assert.equal(await atSession(sourceId), true)
      const [target] = await until(async () => {
        const matches = await targets(fixture.title)
        return matches.length ? matches : false
      }, "Handoff target missing from normal session listing", 25000)
      const openScope = cardFor(fixture.title)
      await click("打开会话", openScope)
      await until(() => atSession(target.id), "Handoff card did not open the target")
      await see(fixture.instruction)
      if (retry) {
        await click("允许本次")
        assert.equal(await until(() => readFile(approvedFile, "utf8"), "Approved write did not run"), "approved once")
      }
      await see(handoffModelReply)
      const saved = await until(async () => {
        const result = await state(target.id)
        return result.runs[0]?.status === "completed" && result
      }, "Handoff did not finish its first Run", 25000)
      assert.equal(saved.session.projectId, project)
      assert.ok(!saved.session.parentId)
      assert.equal(saved.inputs.length, 1)
      assert.equal(saved.inputs[0].content, fixture.instruction)
      assert.equal(saved.runs.length, 1)
      assert.equal(saved.messages.filter(message => message.role === "user").length, 1)
      assert.equal((await targets(fixture.title)).length, 1)
      if (fixture.location === "worktree") {
        assert.notEqual(await realpath(saved.session.cwd), await realpath(cwd))
        assert.equal(await readFile(join(saved.session.cwd, "local-preview.txt"), "utf8"), "offline-local-fixture")
      } else {
        assert.equal(await realpath(saved.session.cwd), await realpath(cwd))
      }
      if (retry) {
        assert.equal(target.id, initialReceipt.sessionId)
        assert.equal(saved.inputs[0].id, initialReceipt.inputId)
        const writes = saved.parts.filter(part => part.type === "tool" && part.toolName === "Write")
        assert.equal(writes.length, 1)
        assert.equal(writes[0].output.executionState, "completed")
      }
      await openOrigin()
      await seeCard(fixture.title, "已完成")
    }
  } finally {
    database.close()
  }
  console.log("dev-handoff: Desktop dispatch, isolated worktree, rollback, lost response recovery, target approval and both navigation links passed")
}

async function checkOrdinaryWeb(page, { project, webUrl, daemonUrl, registryPath, cwd, startDaemon }) {
  const issue = async () => JSON.parse((await exec(process.execPath, [...cli, "daemon", "session-access", "issue",
    "--project", project, "--origin", webUrl, "--prompt", "--create", "--controls"], { env, cwd: repo })).stdout)
  const see = async text => until(() => page.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`),
    "Web did not display " + text, 20000).catch(async error => {
      console.error("Web write state:", await page.evaluate("document.body.innerText.slice(-1800)"))
      throw error
    })
  const credential = async () => (await issue()).token
  const connectGrant = async token => {
    await page.evaluate(setInput("input[type=password]", token))
    await page.evaluate("document.querySelector('form').requestSubmit()")
    await see("Alpha visible")
  }
  const reload = async () => {
    await page.call("Page.reload")
    await until(() => page.evaluate("Boolean(document.querySelector('input[type=password]')) && !document.querySelector('input[type=password]').value"),
      "Browser credential was not cleared")
  }
  const drop = `{
    const original=window.fetch.bind(window);
    window.fetch=async (url, options) => {
      const response=await original(url, options);
      if (window.fixtureLoseReceipt && new URL(String(url)).pathname.endsWith('/reconcile')) {
        window.fixtureLoseReceipt=false;
        throw new TypeError('Fixture also lost the automatic status check');
      }
      if (response.ok && options?.method==='POST' && new URL(String(url)).pathname === window.fixtureDropPath) {
        window.fixtureLoseReceipt=true;
        window.fixtureDropPath=undefined;
        throw new TypeError('Fixture lost the success response');
      }
      return response;
    };
  }`
  await page.evaluate(drop)
  await connectGrant(await credential())
  await page.evaluate("document.querySelector('summary').click()")
  await until(() => page.evaluate("[...document.querySelectorAll('button')].some(b => b.textContent==='创建' && !b.disabled)"),
    "Project model defaults never appeared", 15000)
  await page.evaluate("window.fixtureDropPath='/sessions'")
  await clickText(page, "创建")
  await see("暂时无法开始聊天，草稿已保留")
  const createdID = await page.evaluate(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('vykor.web.creation.v1:')))).sessionID`)
  const previous = daemonProcess
  previous.kill()
  if (previous.exitCode === null && previous.signalCode === null) await once(previous, "exit")
  await startDaemon()
  await reload()
  await page.evaluate(drop)
  await connectGrant(await credential())
  await page.evaluate("document.querySelector('summary').click()")
  await until(() => page.evaluate("document.querySelector('details form button[type=submit]')?.disabled === false"), "The draft was not ready")
  await clickText(page, "创建")
  await until(() => page.evaluate("Boolean(document.querySelector('textarea[aria-label=消息]'))"), "Created session was not recovered")

  await page.evaluate(`{
    const save=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value) {
      if (key.startsWith('vykor.web.composer.v1:') && key.split(':').length===4)
        throw new DOMException('Fixture full storage','QuotaExceededError');
      return save.call(this,key,value);
    };
    window.fixtureRestoreStorage=()=>{Storage.prototype.setItem=save};
  }`)
  const promptPath = "/sessions/" + createdID + "/prompts"
  const submits = () => page.calls.filter(call => call.method === "POST" && new URL(call.url).pathname === promptPath).length
  const before = submits()
  await page.evaluate(setMessage("web-storage-full"))
  await clickText(page, "发送")
  await see("无法保存发送记录")
  assert.equal(submits(), before)
  await page.evaluate("window.fixtureRestoreStorage()")

  await page.evaluate("window.fixtureDropPath=" + JSON.stringify(promptPath))
  await page.evaluate(setMessage("web-first"))
  await clickText(page, "发送")
  await see("暂时无法确认消息是否送达")
  await see("浏览器发送后的回复")
  await reload()
  await connectGrant(await credential())
  await clickText(page, "web-first")
  await see("上次发送中断")
  await page.evaluate(setMessage("edited-draft"))
  await clickText(page, "重试")
  await until(() => page.evaluate("!document.body.innerText.includes('上次发送中断')"), "The recovered message still shows a retry")
  assert.equal(await page.evaluate("document.querySelector('textarea[aria-label=消息]').value"), "edited-draft")
  await page.evaluate(setMessage("web-hold"))
  await clickText(page, "发送")
  await see(liveReply)
  await clickText(page, "Alpha visible")
  await see(history)
  await clickText(page, "web-first")
  await see("停止当前运行")
  await page.evaluate(setMessage("web-queued"))
  await clickText(page, "发送")
  await until(() => page.evaluate("Boolean(document.querySelector('button[aria-label=删除待处理消息]'))"), "Queue entry missing")
  await page.evaluate("document.querySelector('button[aria-label=删除待处理消息]').click()")
  await until(() => page.evaluate("!document.querySelector('button[aria-label=删除待处理消息]')"), "Queue cancellation not observed")
  await clickText(page, "停止当前运行")
  await until(() => page.evaluate("![...document.querySelectorAll('button')].some(b=>b.textContent==='停止当前运行')"), "Run was not stopped")
  await page.evaluate(setMessage("web-approval"))
  await clickText(page, "发送")
  await see("允许本次")
  await clickText(page, "允许本次")
  await see("浏览器审批后的回复")
  assert.equal(await readFile(join(cwd, "approved.txt"), "utf8"), "approved once")
  const { token } = JSON.parse(await readFile(registryPath, "utf8"))
  const headers = { authorization: "Bearer " + token, "x-vykor-protocol-version": "8", "content-type": "application/json" }
  const readState = () => fetch(daemonUrl + "/sessions/" + createdID + "/state", { headers }).then(response => response.json())
  const state = await until(async () => {
    const snapshot = await readState()
    return snapshot.runs?.every(run => !["pending", "running"].includes(run.status)) && snapshot
  }, "The final browser Run did not finish", 10000)
  assert.equal(state.inputs.filter(input => input.content === "web-first").length, 1)
  assert.equal(state.inputs.some(input => input.content === "edited-draft"), false)
  assert.equal(state.inputs.some(input => input.content === "web-storage-full"), false)
  assert.equal(state.permissions.filter(item => item.status === "approved").length, 1)
  const original = state.inputs.find(input => input.content === "web-approval")
  const source = state.messages.find(message => message.role === "user" && message.inputId === original.id)
  const editRequest = {
    headers, method: "POST", body: JSON.stringify({
      id: crypto.randomUUID(), sourceMessageId: source.id, items: [{ type: "text", text: "updated history" }],
    }),
  }
  const sendEdit = () => fetch(daemonUrl + promptPath + "/latest/edit", editRequest)
  let edit = await sendEdit()
  // A terminal Run can still hold its execution slot briefly. Retry only the explicit
  // refusal, with the same input ID. A lost reply must fail this fixture.
  for (let attempt = 0; attempt < 20 && edit.status === 409; attempt++) {
    const { error } = await edit.clone().json()
    if (error !== "Wait for the active session run before editing the latest prompt") break
    await delay(250)
    edit = await sendEdit()
  }
  assert.equal(edit.status, 202, await edit.text())
  assert.equal((await readState()).inputs.some(input => input.id === original.id), false)
  const fresh = await credential()
  const scopedHeaders = { ...headers, authorization: "Bearer " + fresh, origin: webUrl }
  const library = await fetch(daemonUrl + "/session-sidebar/library", { headers: scopedHeaders }).then(response => response.json())
  const proof = await fetch(daemonUrl + promptPath + "/" + original.id + "/reconcile", {
    headers: scopedHeaders, method: "POST",
    body: JSON.stringify({ libraryID: library.id, id: original.id, items: original.items }),
  }).then(response => response.json())
  assert.equal(proof.status, "admitted")
  assert.equal(proof.inputID, original.id)
  console.log("web-write: daemon restart, dropped creation/send replies, original request recovery, queue, stop and ordinary approval passed")
}


function attachmentPdfFixture() {
  const content = "BT /F1 16 Tf 20 100 Td (attachment-preview-fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += "xref\n0 6\n0000000000 65535 f \n" + offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join("");
  return Buffer.from(pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

async function checkAttachmentWeb(page, { project, webUrl, daemonUrl, registryPath, startDaemon }) {
  const { CURRENT_PROTOCOL_VERSION } = await import("@rzx/client");
  let { token: instanceToken } = JSON.parse(await readFile(registryPath, "utf8"));
  const admin = async (path, init = {}) => {
    const response = await fetch(daemonUrl + path, { ...init, headers: {
      authorization: "Bearer " + instanceToken, "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION), ...init.headers,
    } });
    assert.ok(response.ok, `Fixture administration ${path}: HTTP ${response.status}`);
    return response;
  };
  const pdf = attachmentPdfFixture();
  const fixtures = [];
  for (const [displayName, mediaType, bytes] of [
    ["history-photo.png", "image/png", Buffer.from(imageFixture, "base64")], ["history.pdf", "application/pdf", pdf],
  ]) {
    const response = await admin("/attachments", { method: "POST", headers: {
      "x-vykor-filename": encodeURIComponent(displayName), "content-type": mediaType,
    }, body: bytes });
    assert.equal(response.status, 201, await response.clone().text());
    fixtures.push(await response.json());
  }
  // Prepare durable history before the daemon reloads its session state. UI admission below is real.
  const previous = daemonProcess;
  previous.kill();
  if (previous.exitCode === null && previous.signalCode === null) await once(previous, "exit");
  await exec(process.execPath, [...args, "--input-type=module", "-e", `
    import {join} from 'node:path'; import {SessionStore} from '@vykor/services';
    const store=new SessionStore({path:join(process.env.SIDEBAR_SMOKE_ROOT,'data/session-runtime/sessions.db')});
    const message=store.conversations.createMessage({id:'attachment-history',sessionId:'alpha-active',role:'user'});
    for(const asset of JSON.parse(process.env.SIDEBAR_ATTACHMENT_ASSETS))
      store.conversations.upsertMessagePart({id:'part-'+asset.id,sessionId:'alpha-active',messageId:message.id,
        type:'attachment',status:'completed',assetId:asset.id,displayName:asset.displayName,mediaType:asset.mediaType,
        sizeBytes:asset.sizeBytes,intent:'auto'});
    store.close();
  `], { cwd: repo, env: { ...env, SIDEBAR_SMOKE_ROOT: root, SIDEBAR_ATTACHMENT_ASSETS: JSON.stringify(fixtures) } });
  await startDaemon();
  ({ token: instanceToken } = JSON.parse(await readFile(registryPath, "utf8")));
  let grant = JSON.parse((await exec(process.execPath, [...cli, "daemon", "session-access", "issue",
    "--project", project, "--origin", webUrl, "--prompt", "--create"], { env, cwd: repo })).stdout);
  await page.evaluate(setInput("input[type=password]", grant.token));
  await page.evaluate("document.querySelector('form').requestSubmit()");
  await until(() => page.evaluate("document.body.innerText.includes('Alpha visible')"), "Attachment list unavailable");
  await clickText(page, "Alpha visible");
  await until(() => page.evaluate("document.querySelector('img[alt=\"history-photo.png\"]')?.naturalWidth === 2"), "Web history image did not load");
  const downloadPath = join(profile, "downloads");
  await mkdir(downloadPath, { recursive: true });
  await page.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath });
  await page.evaluate("document.querySelector('button[aria-label=\"查看图片 history-photo.png\"]').click()");
  await until(() => page.evaluate("document.querySelector('button[aria-label=\"下载原图\"]')?.disabled === false"), "Web image viewer did not become ready without a host");
  assert.equal(await page.evaluate("Boolean(document.querySelector('button[aria-label=\"添加批注\"]'))"), false);
  const originalZoom = await page.evaluate("document.querySelector('[aria-label=图片缩放]').textContent");
  await page.evaluate("document.querySelector('[aria-label=图片缩放]').click()");
  await page.evaluate("document.querySelector('[aria-label=\"放大（+）\"]').click()");
  await until(() => page.evaluate(`document.querySelector('[aria-label=图片缩放]').textContent !== ${JSON.stringify(originalZoom)}`), "Web image zoom did not change");
  await page.evaluate("document.querySelector('button[aria-label=\"下载原图\"]').click()");
  await until(async () => (await readFile(join(downloadPath, "history-photo.png"))).equals(Buffer.from(imageFixture, "base64")), "Image viewer download did not preserve the original bytes");
  await clickText(page, "关闭预览");
  await page.evaluate(`window.fixtureDocumentEvents=[];window.addEventListener('message',event=>{
    if(event.source===document.querySelector('iframe')?.contentWindow) window.fixtureDocumentEvents.push(event.data?.type);
  });`);
  await clickText(page, "history.pdf");
  await until(() => page.evaluate("window.fixtureDocumentEvents.includes('document:loaded')"), "Real isolated PDF viewer did not load");
  assert.equal(await page.evaluate("document.querySelector('iframe').getAttribute('sandbox')"), "allow-scripts");
  assert.ok((await page.evaluate("document.querySelector('iframe').src")).startsWith(webUrl + "/document-preview/"));
  assert.equal(await page.evaluate("(() => { try { return document.querySelector('iframe').contentWindow.document.title } catch (error) { return error.name } })()"), "SecurityError");
  await page.evaluate("document.querySelector('button[aria-label=\"另存为 history.pdf\"]').click()");
  await until(async () => (await readFile(join(downloadPath, "history.pdf"))).equals(pdf), "Web download bytes differ from the daemon asset");
  await clickText(page, "关闭预览");
  await page.evaluate("document.querySelector('details').open=true");
  const pngPath = join(profile, "selected-photo.png"), textPath = join(profile, "selected-text.txt");
  await writeFile(pngPath, Buffer.from(imageFixture, "base64"));
  await writeFile(textPath, "attachment-only-first-prompt");
  async function choose(path) {
    const { root: document } = await page.call("DOM.getDocument");
    const { nodeId } = await page.call("DOM.querySelector", { nodeId: document.nodeId, selector: "details input[type=file]" });
    await page.call("DOM.setFileInputFiles", { nodeId, files: [path] });
  }
  await choose(pngPath);
  await until(() => page.evaluate("document.querySelector('details img[alt=\"selected-photo.png\"]')?.naturalWidth===2"), "SDK draft image did not preview");
  await rm(pngPath);
  await page.evaluate("document.querySelector('details button[aria-label=\"移除附件 selected-photo.png\"]').click()");
  // Both successful upload and the first status reply are lost. The explicit retry must query the original draft.
  await page.evaluate(`{const original=window.fetch.bind(window);window.fixtureLostUpload=false;window.fixtureLostStatus=false;
    window.fetch=async(input,options)=>{const response=await original(input,options);const path=new URL(String(input)).pathname;
      if(response.ok&&/^\\/attachments\\/drafts\\/[^/]+$/.test(path)) {
        if(options?.method==='POST'&&!window.fixtureLostUpload){window.fixtureLostUpload=true;throw new TypeError('lost upload response')}
        if((!options?.method||options.method==='GET')&&!window.fixtureLostStatus){window.fixtureLostStatus=true;throw new TypeError('lost status response')}
      }return response;};}`);
  await choose(textPath);
  await until(() => page.evaluate("Boolean(document.querySelector('details button[aria-label=\"重试上传 selected-text.txt\"]'))"), "Lost upload did not retain a retryable original draft");
  const uploads = page.calls.filter(call => call.method === "POST" && /\/attachments\/drafts\/[^/]+$/.test(new URL(call.url).pathname));
  await page.evaluate("document.querySelector('details button[aria-label=\"重试上传 selected-text.txt\"]').click()");
  await until(() => page.evaluate("document.querySelector('details').innerText.includes('已就绪')"), "Upload receipt was not recovered");
  assert.equal(page.calls.filter(call => call.method === "POST" && /\/attachments\/drafts\/[^/]+$/.test(new URL(call.url).pathname)).length, uploads.length);
  await page.evaluate(`{const original=window.fetch.bind(window);window.fetch=async(input,options)=>{
    const response=await original(input,options);if(response.ok&&options?.method==='POST'&&/\\/sessions\\/[^/]+\\/prompts$/.test(new URL(String(input)).pathname)&&!window.fixtureLostPrompt){
      window.fixtureLostPrompt=true;throw new TypeError('lost first attachment prompt response');}
    if(window.fixtureLostPrompt&&new URL(String(input)).pathname.endsWith('/reconcile'))throw new TypeError('lost automatic status check');
    return response;};}`);
  const before = (await (await admin("/sessions")).json()).sessions.map(session => session.id);
  await page.evaluate("document.querySelector('details form').requestSubmit()");
  await until(() => page.evaluate("window.fixtureLostPrompt === true && document.body.innerText.includes('暂时无法确认消息是否送达')"), "Lost attachment-only creation did not retain its original request");
  const admitted = (await (await admin("/sessions")).json()).sessions.filter(session => !before.includes(session.id));
  assert.equal(admitted.length, 1);
  await until(async () => {
    const view = await (await admin(`/sessions/${admitted[0].id}/state`)).json();
    return view.parts.some(part => part.text?.includes("浏览器发送后的回复"));
  }, "Fixture reply was not committed before restart");
  const beforeRestart = daemonProcess;
  beforeRestart.kill();
  if (beforeRestart.exitCode === null && beforeRestart.signalCode === null) await once(beforeRestart, "exit");
  await startDaemon();
  ({ token: instanceToken } = JSON.parse(await readFile(registryPath, "utf8")));
  grant = JSON.parse((await exec(process.execPath, [...cli, "daemon", "session-access", "issue",
    "--project", project, "--origin", webUrl, "--prompt", "--create"], { env, cwd: repo })).stdout);
  await page.call("Page.reload");
  await until(() => page.evaluate("Boolean(document.querySelector('input[type=password]'))"), "Web page did not reload");
  await page.evaluate(setInput("input[type=password]", grant.token));
  await page.evaluate("document.querySelector('form').requestSubmit()");
  await until(() => page.evaluate("document.body.innerText.includes('Alpha visible')"), "New credential did not connect after restart");
  await page.evaluate("document.querySelector('details').open=true");
  await until(() => page.evaluate("document.querySelector('details').innerText.includes('selected-text.txt') && document.querySelector('details form button[type=submit]')?.disabled===false"), "Original creation was not recoverable after restart");
  await clickText(page, "创建");
  await until(() => page.evaluate("document.body.innerText.includes('浏览器发送后的回复')"), "Attachment-only first prompt did not recover");
  const created = (await (await admin("/sessions")).json()).sessions.filter(session => !before.includes(session.id));
  assert.equal(created.length, 1);
  const snapshot = await (await admin(`/sessions/${created[0].id}/state`)).json();
  assert.equal(snapshot.inputs.length, 1);
  assert.equal(snapshot.inputs[0].attachments.length, 1);
  assert.equal(snapshot.inputs[0].attachments[0].displayName, "selected-text.txt");
  const submits = page.calls.filter(call => call.method === "POST" && new URL(call.url).pathname === `/sessions/${created[0].id}/prompts`);
  assert.equal(submits.length, 1);
  assert.equal(await page.evaluate("typeof window.desktop"), "undefined");
  assert.ok(page.calls.some(call => call.method === "GET" && call.url.includes(`/sessions/alpha-active/attachments/${fixtures[0].id}/content`)));
  await exec(process.execPath, [...cli, "daemon", "session-access", "revoke", grant.id], { env, cwd: repo });
  await until(() => page.evaluate("!document.querySelector('main section h2')"), "Revoked attachment view remained active");
  assert.deepEqual(page.exceptions, []);
  console.log("web-attachments: real File inputs, scoped image zoom/download, isolated PDF, lost upload/status recovery, attachment-only first prompt reconciliation after daemon restart and revoke passed");
}

async function checkReadImageWeb(page, { project, webUrl, daemonUrl, startDaemon }, grant) {
  const initialToken = grant.token
  const name = "read-preview.png"
  const previewSelector = 'aside[aria-label="附件预览"]'
  const toolRow = `[...document.querySelectorAll('section[aria-label="工具活动组"] button[aria-expanded]')]
    .find(button => button.textContent.startsWith('读取文件'))`
  const ready = 'button[aria-label="下载原图"]'
  const endpoint = daemonUrl + "/sessions/alpha-active/messages/alpha-read-message/parts/alpha-read-part/image"
  const requests = () => page.calls.filter(call => call.method === "GET" && call.url === endpoint).length
  const connectGrant = async token => {
    await page.evaluate(setInput("input[type=password]", token))
    await page.evaluate("document.querySelector('form').requestSubmit()")
    await until(() => page.evaluate("document.querySelector('[aria-label=会话侧栏]').innerText.includes('Alpha visible')"), "Read image sidebar did not connect")
  }
  const choose = async title => {
    await clickText(page, title)
    await until(() => page.evaluate(`document.querySelector('main section h2')?.textContent === ${JSON.stringify(title)}`), "Session did not open: " + title)
  }
  const assertGone = async url => {
    await until(() => page.evaluate(`!document.querySelector(${JSON.stringify(previewSelector)}) &&
      fetch(${JSON.stringify(url)}).then(() => false, () => true)`), "Stale Read preview or its Blob URL survived revocation", 25000)
  }
  const toggleTool = () => page.evaluate(`(${toolRow}).click()`)
  const openImage = async () => {
    await until(() => page.evaluate(`Boolean(${toolRow})`), "Read history did not appear", 15000)
    const before = requests()
    await toggleTool()
    await until(() => page.evaluate(`document.querySelector('img[alt="${name}"]')?.naturalWidth === 2`), "Read thumbnail did not load through SDK", 15000)
    await page.evaluate(`document.querySelector('button[aria-label="查看图片 ${name}"]').click()`)
    await until(() => page.evaluate(`document.querySelector('${ready}')?.disabled === false`), "Read viewer did not display the image", 15000)
    assert.equal(requests(), before + 1, "Thumbnail and viewer must share one SDK request")
    assert.equal(await page.evaluate("typeof window.desktop"), "undefined")
    assert.equal(await page.evaluate("Boolean(document.querySelector('button[aria-label=\"添加批注\"]'))"), false)
    return page.evaluate("document.querySelector('[data-image-sheet] img').src")
  }
  await connectGrant(grant.token)
  await choose("Alpha visible")
  const first = await openImage()
  const zoom = await page.evaluate("document.querySelector('[aria-label=图片缩放]').textContent")
  await page.evaluate("document.querySelector('[aria-label=图片缩放]').click()")
  await page.evaluate("document.querySelector('[aria-label=\"放大（+）\"]').click()")
  await until(() => page.evaluate(`document.querySelector('[aria-label=图片缩放]').textContent !== ${JSON.stringify(zoom)}`), "Read image zoom did not change")
  const downloadPath = join(profile, "downloads")
  await mkdir(downloadPath, { recursive: true })
  await page.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath })
  await page.evaluate(`document.querySelector('${ready}').click()`)
  await until(async () => (await readFile(join(downloadPath, name))).equals(Buffer.from(imageFixture, "base64")), "Read image download did not preserve the original bytes")
  await toggleTool()
  assert.equal(await page.evaluate(`Boolean(document.querySelector('button[aria-label="查看图片 ${name}"]'))`), false)
  assert.equal(await page.evaluate("document.querySelector('[data-image-sheet] img').src"), first)
  assert.equal(requests(), 1)

  await choose("Alpha other")
  await assertGone(first)
  await choose("Alpha visible")
  const returned = await openImage()
  assert.notEqual(returned, first)
  await choose("Alpha visible")
  await assertGone(returned)
  const beforeRestart = await openImage()

  const previous = daemonProcess
  previous.kill()
  if (previous.exitCode === null && previous.signalCode === null) await once(previous, "exit")
  await assertGone(beforeRestart)
  await startDaemon()
  grant = JSON.parse((await exec(process.execPath, [...cli, "daemon", "session-access", "issue",
    "--project", project, "--origin", webUrl], { env, cwd: repo })).stdout)
  await connectGrant(grant.token)
  await choose("Alpha visible")
  const current = await openImage()
  assert.notEqual(current, beforeRestart)
  await exec(process.execPath, [...cli, "daemon", "session-access", "revoke", grant.id], { env, cwd: repo })
  await assertGone(current)
  await until(() => page.evaluate("!document.querySelector('main section h2')"), "Revoked session remained visible")
  assert.ok(page.calls.every(call => !call.url.includes(initialToken) && !call.url.includes(grant.token)))
  assert.deepEqual(page.exceptions, [])
  console.log("web-read-images: scoped history, shared thumbnail and viewer, zoom, byte-identical download, A→B→A and reopen, daemon restart, reauthorization and revoke passed")
}

try {
  await mkdir(profile, { recursive: true })
  await mkdir(join(profile, "Documents"), { recursive: true })
  const seed = await exec(process.execPath, [...args, "--input-type=module", "-e", `
    import {mkdir,writeFile} from 'node:fs/promises';
    import {join} from 'node:path';
    import {SessionStore} from '@vykor/services';
    import {initializeDataRoot} from '@vykor/host-config/paths';
    import {importLegacyNotes} from '@vykor/services/notes';
    const root=process.env.SIDEBAR_SMOKE_ROOT;
    await initializeDataRoot({explicitRoot:root});
    const db=join(root,'data','session-runtime','sessions.db');
    await importLegacyNotes({databasePath:db,destination:join(root,'data','desktop','notes')});
    const store=new SessionStore({path:db});
    const a=join(root,'fixtures','Project Alpha'), b=join(root,'fixtures','Project Beta');
    await mkdir(a,{recursive:true}); await mkdir(b,{recursive:true});
    await writeFile(join(a,'local-preview.txt'),'offline-local-fixture');
    function make(id,title,cwd,storage){
      const session=store.sessions.create({id,title,cwd,model:${JSON.stringify(model)},storage,
        metadata:{runtime:{model:${JSON.stringify(model)},provider:${JSON.stringify(provider)}}}});
      const m=store.conversations.createMessage({sessionId:id,role:'user'});
      store.conversations.upsertMessagePart({id:id+'-text',sessionId:id,messageId:m.id,type:'text',status:'completed',text:'sidebar commonkeyword '+title});
      return session;
    }
    if(process.env.SIDEBAR_SMOKE_MODE==='web'){
      const old=store.sessions.create({id:'alpha-outside-sidebar',title:'Alpha older match',cwd:a,model:'fixture'});
      const message=store.conversations.createMessage({sessionId:old.id,role:'user'});
      store.conversations.upsertMessagePart({id:'alpha-old-text',sessionId:old.id,messageId:message.id,type:'text',status:'completed',text:'outside-sidebar-needle'});
      await new Promise(resolve=>setTimeout(resolve,20));
      for(let i=0;i<398;i++) store.sessions.create({id:'alpha-sidebar-'+i,title:'Alpha sidebar fixture',cwd:a,model:'fixture'});
    }
    const alpha=make('alpha-active','Alpha visible',a);
    if(process.env.SIDEBAR_SMOKE_MODE==='web-auxiliary'){
      const child=store.sessions.create({id:'fixture-agent-child',parentId:alpha.id,cwd:a,projectId:alpha.projectId,
        title:'Agent child history',model:${JSON.stringify(model)},metadata:{childId:'fixture-agent-task'}});
      store.runs.createSessionTask({id:'fixture-agent-task',sessionId:alpha.id,childSessionId:child.id,
        type:'agent',description:'Review child',cwd:a});
      const message=store.conversations.createMessage({sessionId:child.id,role:'assistant'});
      store.conversations.upsertMessagePart({id:'agent-child-text',sessionId:child.id,messageId:message.id,
        type:'text',status:'completed',text:'Real Agent child fixture history'});
      make('alpha-other','Alpha other',a);
    }
    if(process.env.SIDEBAR_SMOKE_MODE==='web-read-images'){
      const image=Buffer.from(${JSON.stringify(imageFixture)},'base64');
      const path=join(a,'read-preview.png');
      await writeFile(path,image);
      const message=store.conversations.createMessage({id:'alpha-read-message',sessionId:alpha.id,role:'assistant'});
      store.conversations.upsertMessagePart({id:'alpha-read-part',sessionId:alpha.id,messageId:message.id,
        type:'tool',toolUseId:'alpha-read-call',toolName:'Read',status:'completed',input:{file_path:path},
        output:{content:[{type:'image',source:{type:'file',path,mediaType:'image/png',sizeBytes:image.length}}]}});
      make('alpha-other','Alpha other',a);
    }
    if(['web','dev'].includes(process.env.SIDEBAR_SMOKE_MODE)){
      const output=${JSON.stringify(imageFixture)};
      const message=store.conversations.createMessage({id:'alpha-image-message',sessionId:alpha.id,role:'assistant'});
      store.conversations.upsertMessagePart({id:'alpha-image',sessionId:alpha.id,messageId:message.id,
        type:'text',status:'completed',mediaType:'image/png',sizeBytes:Buffer.from(output,'base64').length,output,
        metadata:{generatedImage:true,modelGeneration:{generationId:'fixture-image',attempt:1,committed:true}}});
    }
    make('alpha-archive','Alpha archived',a);
    store.sessions.archive('alpha-archive');
    make('alpha-memory','Alpha memory fixture',a,'memory');
    const betaCount=process.env.SIDEBAR_SMOKE_MODE==='web-extensions' ? 0 :
      ['dev-projects','dev-handoff'].includes(process.env.SIDEBAR_SMOKE_MODE) ? 1 : 401;
    for(let i=0;i<betaCount;i++) make('beta-'+i,'Beta hidden fixture',b);
    store.close();
    process.stdout.write(JSON.stringify({project:alpha.projectId,a}));
  `], { cwd: repo, env: { ...env, SIDEBAR_SMOKE_ROOT: root, SIDEBAR_SMOKE_MODE: mode } })
  const { project, a } = JSON.parse(seed.stdout)
  if (handoffTest) {
    await exec("git", ["init"], { env, cwd: a })
    await exec("git", ["add", "local-preview.txt"], { env, cwd: a })
    await exec("git", ["-c", "user.name=Vykor Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture"], { env, cwd: a })
  }
  if ((web && !extensionWeb && !readImageWeb) || mode === "dev" || handoffTest) await startFixtureModel(a)
  const daemonPort = web ? "4310" : newProjectTest ? "4315" : handoffTest ? "4316" : mode === "dev" ? "4312" : mode === "offline" ? "4314" : "4313"
  const daemonUrl = "http://127.0.0.1:" + daemonPort
  const webUrl = "http://127.0.0.1:4311"
  const registryPath = join(root, "data/daemon/registry.json")
  const composerPath = join(root, "data/desktop/composer-recovery.json")
  const startDaemon = async () => {
    daemonProcess = run(process.execPath, [...cli, "serve", "--register", "--port", daemonPort, "--allow-origin", webUrl])
    await until(async () => {
      const registered = JSON.parse(await readFile(registryPath, "utf8"))
      if (registered.pid !== daemonProcess.pid) return false
      const health = await fetch(daemonUrl + "/health").then(r => r.json())
      return health.ok && health.ready !== false
    }, "Daemon did not start", 90000)
  }
  if (mode !== "offline") {
    await startDaemon()
  } else {
    await mkdir(join(root, "data/daemon"), { recursive: true })
    await writeFile(registryPath, JSON.stringify({
      url: daemonUrl, pid: process.pid, token: "offline-fixture", storePath: join(root, "data/session-runtime/sessions.db"),
      startedAt: Date.now(), version: "offline-fixture",
    }))
  }
  if (extensionWeb) {
    const { CURRENT_PROTOCOL_VERSION } = await import("@rzx/client")
    const { token } = JSON.parse(await readFile(registryPath, "utf8"))
    const pluginId = "fixture.browser-extensions"
    const sourcePath = join(profile, "extension")
    const html = "<!doctype html><title>获准浏览器扩展</title>"
    await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true })
    await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({
      schemaVersion: 1, id: pluginId, name: "browser-extensions", version: "1",
      components: { desktop: "./desktop.json" },
    }))
    await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
      "shell.floating": [{ id: "sample", title: "Sample", html: "./sample.html" }],
    } }))
    await writeFile(join(sourcePath, "sample.html"), html)
    const manage = async (path, input) => {
      const response = await fetch(daemonUrl + path, { method: "POST", headers: {
        authorization: "Bearer " + token, "content-type": "application/json",
        "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION),
      }, body: JSON.stringify({ cwd: a, ...input }) })
      assert.equal(response.status, 200, await response.text())
    }
    await manage("/plugins/install-local", { sourcePath, scope: "user", approvedPermissions: ["desktop:render"] })
    const { stdout } = await exec(process.execPath, [...cli, "daemon", "session-access", "issue", "--desktop-extensions", "--origin", webUrl], { env, cwd: repo })
    const grant = JSON.parse(stdout)
    assert.equal(grant.readDesktopExtensions, true)
    assert.deepEqual(grant.projectIds, [])
    run(process.execPath, [resolve("node_modules/vite/bin/vite.js"), "--config", "tests/browser-client/vite.config.ts", "--host", "127.0.0.1", "--port", "4311", "--strictPort"])
    await until(async () => (await fetch(webUrl)).ok, "Browser SDK fixture did not start")
    browser = await openChrome(webUrl)
    await until(() => browser.evaluate("typeof window.openDesktopExtensionCheck === 'function'"), "Browser SDK did not load")
    assert.equal(await browser.evaluate("typeof window.desktop"), "undefined")
    assert.equal(await browser.evaluate(`(async () => {
      window.extensionCheck = await window.openDesktopExtensionCheck(${JSON.stringify(daemonUrl)}, ${JSON.stringify(grant.token)});
      return window.extensionCheck.text;
    })()`), html)
    await manage(`/plugins/${pluginId}/disable`)
    assert.equal(await browser.evaluate("window.extensionCheck.afterChange()"), 2)
    console.log("web-extensions: Chrome read approved bytes, received revision 2 and rejected the old resource")
  } else if (web) {
    const projects = await exec(process.execPath, [...cli, "daemon", "session-access", "projects"], { env, cwd: repo })
    assert.ok(JSON.parse(projects.stdout).some(item => item.id === project))
    const { stdout } = await exec(process.execPath, [...cli, "daemon", "session-access", "issue", "--project", project, "--origin", webUrl], { env, cwd: repo })
    const grant = JSON.parse(stdout)
    run(process.execPath, [resolve("node_modules/vite/bin/vite.js"), "preview", "--config", "vite.web.config.ts"], desktop)
    await until(async () => (await fetch(webUrl)).ok, "Web server unavailable")
    browser = await openChrome(webUrl)
    await until(() => browser.evaluate("Boolean(document.querySelector('input[type=password]'))"), "Web form did not render")
    assert.equal(await browser.evaluate("typeof window.desktop"), "undefined")
    if (auxiliaryWeb) {
      await checkAuxiliaryWeb(browser, { project, webUrl, daemonUrl, registryPath, startDaemon })
    } else if (readImageWeb) {
      await checkReadImageWeb(browser, { project, webUrl, daemonUrl, startDaemon }, grant)
    } else if (attachmentWeb) {
      await checkAttachmentWeb(browser, { project, webUrl, daemonUrl, registryPath, startDaemon })
    } else if (writingWeb) {
      await checkOrdinaryWeb(browser, { project, webUrl, daemonUrl, registryPath, cwd: a, startDaemon })
    } else {
    await browser.evaluate(setInput("input[type=password]", grant.token))
    await browser.evaluate("document.querySelector('form').requestSubmit()")
    try {
      await until(() => browser.evaluate("document.body.innerText.includes('Alpha visible')"), "Browser scoped session missing", 20000)
    } catch (error) {
      console.error("Web status:", await browser.evaluate("document.querySelector('[role=status]')?.textContent"), browser.exceptions, browser.calls.filter(c => c.url.startsWith(daemonUrl)).map(c => c.method + " " + new URL(c.url).pathname))
      console.error("Web text:", await browser.evaluate("document.body.innerText"))
      const list = await fetch(daemonUrl + "/sessions?includeArchived=true", {
        headers: { origin: webUrl, authorization: "Bearer " + grant.token, "x-vykor-protocol-version": "8" },
      }).then(r => r.json())
      console.error("Fixture session rows:", list.sessions?.map(({ id, title, projectId }) => ({ id, title, projectId })))
      throw error
    }
    await clickText(browser, "Alpha visible")
    await until(() => browser.evaluate(`document.body.innerText.includes(${JSON.stringify(history)})`), "Web history missing", 15000)
    await checkGeneratedImage(browser, daemonUrl)
    await clickText(browser, "会话文件")
    await until(() => browser.evaluate("Boolean(document.querySelector('button[title=\"local-preview.txt\"]'))"), "Session file listing missing", 15000)
    await browser.evaluate("document.querySelector('button[title=\"local-preview.txt\"]').click()")
    await until(() => browser.evaluate("document.body.innerText.includes('offline-local-fixture')"), "Session file preview missing", 15000)
    await clickText(browser, "会话文件")
    const observerUrl = webUrl + "/?observer=2"
    await browser.call("Target.createTarget", { url: observerUrl })
    secondBrowser = await connect(9431, url => url === observerUrl)
    await until(() => secondBrowser.evaluate("Boolean(document.querySelector('input[type=password]'))"), "Second web form missing", 15000)
    await secondBrowser.evaluate(setInput("input[type=password]", grant.token))
    await secondBrowser.evaluate("document.querySelector('form').requestSubmit()")
    await until(() => secondBrowser.evaluate("document.body.innerText.includes('Alpha visible')"), "Second sidebar missing", 15000)
    await clickText(secondBrowser, "Alpha visible")
    await until(() => secondBrowser.evaluate(`document.body.innerText.includes(${JSON.stringify(history)})`), "Second tab history missing", 15000)
    for (const tab of [browser, secondBrowser]) {
      assert.equal(tab.calls.filter(c => c.method === "GET" && new URL(c.url).pathname === "/session-sidebar/activity").length, 1)
    }
    await checkLiveReply([browser, secondBrowser], daemonUrl, registryPath, a)
    assert.equal(browser.calls.filter(c => c.method === "GET" && c.url.includes("/events/stream")).every(c =>
      new URL(c.url).searchParams.get("sessionId") && !c.url.includes(grant.token)), true)
    assert.ok(await browser.evaluate("document.body.innerText.includes('Alpha archived')"))
    assert.equal(await browser.evaluate("/Beta hidden fixture|Alpha memory fixture/.test(document.body.innerText)"), false)
    assert.equal(browser.calls.filter(c => new URL(c.url).pathname === "/sessions" && c.method === "GET").length, 1)
    const preflight = browser.calls.find(c => new URL(c.url).pathname === "/sessions" && c.method === "OPTIONS")
    assert.match(preflight?.headerNames ?? "", /authorization/i)
    assert.match(preflight?.headerNames ?? "", /x-vykor-protocol-version/i)
    await browser.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='搜索聊天').click()")
    await until(() => browser.evaluate("Boolean(document.querySelector('[role=combobox]'))"), "Search dialog unavailable")
    await browser.evaluate(setInput("[role=combobox]", "commonkeyword"))
    await until(() => browser.evaluate("[...document.querySelectorAll('[role=option]')].some(o=>o.textContent.includes('sidebar commonkeyword'))"), "Search did not show scoped results")
    assert.equal(await browser.evaluate("document.body.innerText.includes('Beta hidden fixture')"), false)
    assert.equal(await browser.evaluate("document.body.innerText.includes('Alpha older match')"), false)
    await browser.evaluate(setInput("[role=combobox]", "outside-sidebar-needle"))
    const olderMatch = "[...document.querySelectorAll('[role=option]')].find(o=>o.textContent.includes('outside-sidebar-needle'))"
    await until(() => browser.evaluate("Boolean(" + olderMatch + ")"), "Search did not find the session beyond the 400-row sidebar")
    const olderLabel = await browser.evaluate(olderMatch + ".textContent")
    assert.match(olderLabel, /Alpha older match/)
    await browser.evaluate(olderMatch + ".click()")
    try {
      await until(() => browser.evaluate("document.querySelector('main section h2')?.textContent === 'Alpha older match'"), "Web did not show the selected search result", 8000)
    } catch (error) {
      console.error("Web selection:", await browser.evaluate("({summary: document.querySelector('main section h2')?.textContent, searchOpen: Boolean(document.querySelector('[role=combobox]'))})"), browser.exceptions)
      throw error
    }
    await exec(process.execPath, [...cli, "daemon", "session-access", "revoke", grant.id], { env, cwd: repo })
    await until(() => browser.evaluate("!document.querySelector('main section h2') && document.querySelector('[role=status]')?.textContent.includes('expired or revoked')"),
      "Web stream did not close after revocation", 10000)
    await browser.call("Page.reload")
    await until(() => browser.evaluate("Boolean(document.querySelector('input[type=password]')) && !document.querySelector('input[type=password]').value"), "Page did not clear the credential")
    assert.equal(await browser.evaluate("document.body.innerText.includes('Alpha visible')"), false)
    await browser.evaluate(setInput("input[type=password]", grant.token))
    await browser.evaluate("document.querySelector('form').requestSubmit()")
    await until(() => browser.evaluate("document.querySelector('[role=status]')?.textContent.includes('expired or revoked')"), "Revocation status did not reach the browser")
    console.log("web: scoped list, history, generated image, session files, CLI reply in two tabs, refresh and CLI revoke passed")
    }
  } else {
    const extra = { VYKOR_CONFIG_DIR: root, ...(!newProjectTest ? { VYKOR_DESKTOP_SESSION_PROJECTS: project } : {}) }
    const port = newProjectTest ? 9435 : handoffTest ? 9436 : mode === "dev" ? 9432 : mode === "offline" ? 9434 : 9433
    const chromium = `--user-data-dir=${join(profile, "electron")}`
    if (development) {
      run(process.execPath, [join(desktop, "node_modules/electron-vite/bin/electron-vite.js"), "dev",
        "--remoteDebuggingPort", String(port), "--", chromium], desktop, { ...extra, VYKOR_COMPUTER_USE: "0" })
    } else {
      const exe = process.env.VYKOR_SMOKE_ELECTRON ?? resolve("apps/desktop/dist/sidebar-direct-smoke/win-unpacked/Vykor.exe")
      if (mode === "packaged" || mode === "offline") {
        const items = [{ type: "text", text: "legacy-sidebar-draft" }]
        const recovery = JSON.stringify({ version: 1, drafts: {
          "new-conversation": { document: { version: 1, items }, attachments: [] },
        }, submissions: [{
          id: "legacy-pending-sidebar", sessionId: "alpha-active", items, attachments: [], createdAt: Date.now(), placement: "transcript",
        }] })
        const legacy = join(profile, "legacy.cjs")
        await writeFile(legacy, `
          const {app,BrowserWindow,protocol}=require("electron");
          protocol.registerSchemesAsPrivileged([{scheme:"vykor-desktop",privileges:{standard:true,secure:true}}]);
          app.setPath("userData",${JSON.stringify(join(profile,"electron"))});
          app.whenReady().then(async()=>{
            const window=new BrowserWindow({show:false});
            await window.loadFile(${JSON.stringify(join(desktop, "out/renderer/index.html"))},{hash:"/legacy-storage"});
            await window.webContents.executeJavaScript(${JSON.stringify("localStorage.setItem('vykor.desktop.composer-recovery.v1'," + JSON.stringify(recovery) + ")")});
            await window.webContents.executeJavaScript("localStorage.setItem('vykor.desktop.activity.v1', JSON.stringify({version:1,lastObservedCursor:1,lastNotifiedCursor:1,readSeqBySessionId:{'legacy-inactive':7}}));localStorage.setItem('vykor.desktop.sidebar-section-expansion', JSON.stringify({projects:true,im:true,recent:true}))");
            protocol.handle("vykor-desktop",()=>new Response("<!doctype html><title>Existing profile</title>"));
            await window.loadURL("vykor-desktop://app/index.html");
            await window.webContents.executeJavaScript("localStorage.setItem('vykor.desktop.file-storage-copied.v1','true');localStorage.setItem('vykor.desktop.sidebar-section-expansion',JSON.stringify({projects:true,im:false,recent:false}))");
            window.webContents.session.flushStorageData();
            app.quit();
          }).catch(error=>{console.error(error);app.exit(1)});
        `)
        await exec(join(desktop, "node_modules/electron/dist/electron.exe"), [legacy, chromium], { env, cwd: desktop })
      }
      run(exe, [`--remote-debugging-port=${port}`, chromium, "--data-root", root, "--disable-gpu"], desktop, extra)
    }
    browser = await connect(port, url => /#\/$/.test(url) && !url.startsWith("file:"))
    try {
      await until(() => browser.evaluate("Boolean(window.desktop?.sessions?.connect) && document.querySelector('#root')?.childElementCount"),
        "Desktop app did not render", handoffTest ? 150000 : 60000)
      if (development) assert.equal(await browser.evaluate("typeof window.desktop.sessions.bindHostSession"), "function")
      const desktopConnection = async () => {
        const connection = await browser.evaluate("window.desktop.sessions.connect()")
        assert.deepEqual(Object.keys(connection).sort(), ["baseUrl", "connectionId"])
        assert.equal(connection.baseUrl, daemonUrl)
        assert.equal(typeof connection.connectionId, "string")
        return connection
      }
      const daemonPosts = path => output.join("").split("\n").filter(line =>
        line.includes('"method":"POST"') && line.includes(`"path":"${path}"`) &&
        (line.includes('"status":200') || line.includes('"status":201'))).length
      const checkLegacyRecovery = async () => {
        const composer = await until(async () => {
          const saved = await readFile(composerPath, "utf8")
          return saved.includes("legacy-pending-sidebar") && saved
        }, "Legacy pending record did not import", 60000)
        assert.ok(composer.includes("legacy-sidebar-draft"))
        assert.doesNotMatch(output.join(""), /business-data composer (?:write REVISION_CONFLICT|import LEGACY_CONFLICT)/)
        assert.equal(await browser.evaluate("JSON.parse(localStorage.getItem('vykor.desktop.activity.v1')).readSeqBySessionId['legacy-inactive']"), 7)
        assert.equal(await browser.evaluate("JSON.parse(localStorage.getItem('vykor.desktop.activity.v1')).lastNotifiedCursor"), 1)
        assert.deepEqual(await browser.evaluate("JSON.parse(localStorage.getItem('vykor.desktop.sidebar-section-expansion'))"), { projects: true, im: false, recent: false })
      }
      if (handoffTest) {
        await desktopConnection()
        await until(() => browser.evaluate("document.body.innerText.includes('Alpha visible')"), "Desktop scoped session missing", 35000)
        await browser.evaluate("document.querySelector('button[aria-label=搜索]').click()")
        await until(() => browser.evaluate("Boolean(document.querySelector('[role=combobox]'))"), "Desktop search dialog unavailable", 10000)
        await browser.evaluate(setInput("[role=combobox]", "commonkeyword"))
        const sourceOption = "[...document.querySelectorAll('[role=option]')].find(option=>option.textContent.includes('Alpha visible'))"
        await until(() => browser.evaluate(`Boolean(${sourceOption})`), "Desktop search did not return the source", 10000)
        await browser.evaluate(`(${sourceOption}).click()`)
        await checkDesktopHandoff(browser, { project, cwd: a, daemonUrl, registryPath })
      } else if (newProjectTest) {
        await until(() => browser.evaluate("document.body.innerText.includes('Project Alpha')"), "Default Desktop list unavailable", 35000)
        const { stdout } = await exec(process.execPath,
          [...cli, "daemon", "session-access", "issue", "--project", project], { env, cwd: repo })
        const fixed = JSON.parse(stdout)
        const projectPath = join(root, "fixtures", "Project Newly Registered")
        await mkdir(projectPath)
        const { token: instanceToken } = JSON.parse(await readFile(registryPath, "utf8"))
        const inspected = await fetch(daemonUrl + "/projects/inspect", {
          method: "POST",
          headers: { authorization: "Bearer " + instanceToken, "x-vykor-protocol-version": "8", "content-type": "application/json" },
          body: JSON.stringify({ path: projectPath }),
        })
        assert.equal(inspected.ok, true)
        const { project: registered } = await inspected.json()
        const created = await fetch(daemonUrl + "/sessions", {
          method: "POST",
          headers: { authorization: "Bearer " + instanceToken, "x-vykor-protocol-version": "8", "content-type": "application/json" },
          body: JSON.stringify({ title: "New visible session", cwd: projectPath, projectId: registered.id, model: "fixture" }),
        })
        assert.equal(created.status, 201)
        const newGroup = "document.querySelector('button[aria-label=\"Project Newly Registered\"]')"
        await until(() => browser.evaluate("Boolean(" + newGroup + ")"), "Default Desktop never showed the new project", 15000)
        await browser.evaluate(`{ const group = ${newGroup}; if (group.getAttribute('aria-expanded') === 'false') group.click() }`)
        await until(() => browser.evaluate("document.body.innerText.includes('New visible session')"), "Default Desktop never showed the new session", 15000)
        const headers = { authorization: "Bearer " + fixed.token, "x-vykor-protocol-version": "8" }
        const readFixed = async path => {
          const result = await fetch(daemonUrl + path, { headers })
          assert.equal(result.status, 200)
          return await result.json()
        }
        const { sessions } = await readFixed("/sessions?includeArchived=true")
        assert.deepEqual(sessions.map(session => session.id).sort(), ["alpha-active", "alpha-archive"])
        assert.deepEqual((await readFixed("/session-sidebar/projects")).projects.map(item => item.id), [project])
        await desktopConnection()
        assert.equal(daemonPosts("/session-access/desktop"), 1)
        assert.equal(daemonPosts("/session-access"), 1)
      } else if (mode !== "offline") {
        await until(() => browser.evaluate("document.body.innerText.includes('Alpha visible')"), "Desktop scoped session missing", 35000)
        const firstConnection = await desktopConnection()
        assert.equal(daemonPosts("/session-access/desktop"), 1)
        assert.equal(daemonPosts("/session-access"), 0)
        assert.equal(await browser.evaluate("document.body.innerText.includes('Beta hidden fixture')"), false)
        assert.equal((output.join("").match(/"method":"GET","path":"\/sessions","status":200/g) ?? []).length, 1)
        await browser.evaluate("document.querySelector('button[aria-label=已归档]').click()")
        await until(() => browser.evaluate("document.body.innerText.includes('Alpha archived')"), "Desktop archive list did not include Alpha", 5000)
        await browser.evaluate("document.querySelector('button[aria-label=搜索]').click()")
        await until(() => browser.evaluate("Boolean(document.querySelector('[role=combobox]'))"), "Desktop search dialog unavailable", 10000)
        await browser.evaluate(setInput("[role=combobox]", "commonkeyword"))
        await until(() => browser.evaluate("[...document.querySelectorAll('[role=option]')].some(o=>o.textContent.includes('sidebar commonkeyword'))"), "Desktop search did not return Alpha", 10000)
        assert.equal(await browser.evaluate("document.body.innerText.includes('Beta hidden')"), false)
        if (mode === "dev") {
          assert.ok(browser.calls.some(c => c.method === "GET" && new URL(c.url).pathname === "/session-sidebar/activity"))
          await browser.evaluate("[...document.querySelectorAll('[role=option]')].find(option=>option.textContent.includes('Alpha visible')).click()")
          await until(async () => browser.calls.some(c => c.method === "GET" && c.url.includes("/sessions/alpha-active/state")) &&
            await browser.evaluate(`!document.querySelector('[role=combobox]') && document.body.innerText.includes(${JSON.stringify(history)})`),
          "Desktop direct history missing", 20000)
          await checkGeneratedImage(browser, daemonUrl)
          await browser.evaluate("document.activeElement?.blur()")
          await browser.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "E", code: "KeyE", modifiers: 10, windowsVirtualKeyCode: 69 })
          await browser.call("Input.dispatchKeyEvent", { type: "keyUp", key: "E", code: "KeyE", modifiers: 10, windowsVirtualKeyCode: 69 })
          await until(() => browser.evaluate("Boolean(document.querySelector('[aria-label=\"会话文件树\"] button[title=\"local-preview.txt\"]'))"),
            "Desktop session file listing missing", 15000)
          await browser.evaluate("document.querySelector('[aria-label=\"会话文件树\"] button[title=\"local-preview.txt\"]').click()")
          await until(() => browser.evaluate("document.body.innerText.includes('offline-local-fixture')"), "Desktop session file content missing", 15000)
          await checkLiveReply([browser], daemonUrl, registryPath, a)
          const daemonExited = once(daemonProcess, "exit")
          daemonProcess.kill()
          await daemonExited
          await startDaemon()
          await until(() => daemonPosts("/session-access/desktop") > 1, "Desktop did not reconnect on daemon restart", 25000)
          await until(() => browser.evaluate(`document.body.innerText.includes(${JSON.stringify(finalReply)})`), "Desktop did not recover history after reconnect", 25000)
          assert.notEqual((await desktopConnection()).connectionId, firstConnection.connectionId)
          assert.equal(daemonPosts("/session-access"), 0)
          await browser.evaluate("window.fixtureBeforeReload = true")
          await browser.call("Page.reload")
          await until(() => browser.evaluate(`!window.fixtureBeforeReload && document.body.innerText.includes(${JSON.stringify(finalReply)})`),
            "Desktop did not restore the primary conversation on reload", 25000)
          await until(() => browser.evaluate("Boolean(document.querySelector('#message-composer[contenteditable=true]'))"),
            "Desktop composer was unavailable", 15000)
          await browser.evaluate("document.getElementById('message-composer').focus()")
          await browser.call("Input.insertText", { text: "Send through the ordinary Desktop composer." })
          const send = "document.getElementById('message-composer')?.closest('form')?.querySelector('button[aria-label=发送]:not(:disabled)')"
          await until(() => browser.evaluate(`Boolean(${send})`), "Desktop composer did not enable sending", 15000)
          await browser.evaluate(`(${send}).click()`)
          try {
            await until(() => browser.calls.some(call => call.method === "POST" &&
              call.url === daemonUrl + "/sessions/alpha-active/prompts") && typeof finishReply === "function",
            "Desktop composer did not send through the scoped SDK", 25000)
          } catch (error) {
            console.error("Desktop send state:", await browser.evaluate("document.body.innerText.slice(-1400)"))
            throw error
          } finally { finishReply?.() }
          await until(() => browser.evaluate(`document.body.innerText.includes(${JSON.stringify(desktopReply)})`),
            "Desktop did not receive its ordinary SDK reply", 25000)
        }
        if (mode === "packaged") await checkLegacyRecovery()
      } else {
        const listing = await browser.evaluate(`window.desktop.sessions.readLocalProjectDirectory(${JSON.stringify(a)})`)
        assert.equal(listing.path, a)
        const files = await browser.evaluate(`window.desktop.workspace.listFiles({rootPath:${JSON.stringify(a)},path:"."})`)
        assert.match(JSON.stringify(files), /local-preview\.txt/)
        const preview = await browser.evaluate(`window.desktop.workspace.readFile({rootPath:${JSON.stringify(a)},path:"local-preview.txt"})`)
        assert.match(JSON.stringify(preview), /offline-local-fixture/)
        await until(() => browser.evaluate("window.desktop.sessions.daemonStatus().then(status=>status.phase==='error')"),
          "Offline classification did not settle", 65000)
        await delay(750)
        await assert.rejects(readFile(composerPath), { code: "ENOENT" })
        await rm(registryPath)
        await startDaemon()
        await until(() => browser.evaluate("document.body.innerText.includes('Alpha visible')"), "Desktop did not connect when the offline daemon became available", 35000)
        await desktopConnection()
        assert.equal(daemonPosts("/session-access"), 0)
        await checkLegacyRecovery()
      }
      const origin = await browser.evaluate("location.href")
      assert.ok(development ? origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:") : origin.startsWith("vykor-desktop://app/index.html"))
      const result = mode === "offline"
        ? " offline local files and legacy recovery after reconnect passed"
        : newProjectTest ? " new project appeared with the original Desktop connection"
          : handoffTest ? " Desktop session handoff passed"
          : mode === "dev" ? " scoped list, generated image, files, CLI reply, automatic reconnect, reload and ordinary Desktop send passed"
            : " scoped list and search passed, including legacy recovery"
      console.log(mode + ": " + origin + result)
    } catch (error) {
      console.error("Desktop status:", await browser.evaluate("document.body.innerText.slice(0, 1000)"), browser.exceptions.slice(0, 6), await browser.evaluate("location.href"))
      throw error
    }
  }
} catch (error) {
  if (attachmentWeb) console.error("Attachment page errors:", browser?.exceptions);
  console.error(output.slice(-35).join("").replace(/vks1_[a-f0-9]+/g, "[redacted]"))
  throw error
} finally {
  browser?.close()
  secondBrowser?.close()
  finishReply?.()
  terminal?.kill()
  modelServer?.closeAllConnections()
  modelServer?.close()
  const stopped = children.reverse().map(child => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    const exited = new Promise(resolve => child.once("exit", resolve))
    child.kill()
    return exited
  })
  await Promise.race([Promise.all(stopped), delay(3_000)])
  const [tempRoot, target] = await Promise.all([realpath(tmpdir()), realpath(profile)])
  if (dirname(target) === tempRoot && basename(target).startsWith("vykor-sidebar-smoke-")) {
    await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {
      console.warn("Fixture profile still in use: " + target)
    })
  }
}
