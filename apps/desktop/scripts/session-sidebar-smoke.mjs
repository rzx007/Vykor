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
assert.ok(["web", "web-write", "web-extensions", "dev", "dev-projects", "packaged", "offline"].includes(mode), "Unknown smoke mode")
const writingWeb = mode === "web-write"
const extensionWeb = mode === "web-extensions"
const web = mode === "web" || writingWeb || extensionWeb
const newProjectTest = mode === "dev-projects"
const development = mode === "dev" || newProjectTest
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
let restartOfflineDaemon = false
const setInput = (selector, value) => `{const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));}`
const setMessage = value => `{const input=document.querySelector('textarea[aria-label="消息"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));}`
const liveReply = "sidebar-fixture-live-prefix"
const finalReply = "sidebar-fixture-final"
const remainingReply = "sidebar-fixture-after-tab-close"
const desktopReply = "sidebar-fixture-desktop-composer"
const model = "sidebar-fixture-model"
const provider = "sidebar-fixture-provider"
const history = "sidebar commonkeyword Alpha visible"
const imageFixture = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII="

async function checkGeneratedImage(page, daemonUrl) {
  await until(() => page.evaluate(`document.querySelector('img[alt="生成的图片"]')?.naturalWidth === 2`),
    "The conversation did not render the generated image", 15000)
  assert.ok(page.calls.some(call => call.method === "GET" &&
    call.url === daemonUrl + "/sessions/alpha-active/messages/alpha-image-message/parts/alpha-image"))
}

function clickText(page, label) {
  return page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})?.click()`)
}

async function startFixtureModel(projectPath) {
  let replyCount = 0
  modelServer = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) if (writingWeb) body += chunk
    if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    response.writeHead(200, { "content-type": "text/event-stream" })
    const frame = (delta, finish = null) => "data: " + JSON.stringify({
      id: "chatcmpl-sidebar-fixture", object: "chat.completion.chunk", created: 0, model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + "\n\n"
    if (writingWeb) {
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
    permission: { mode: writingWeb ? "ask" : "default" }, plugins: { enabled: false },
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
      headers: { authorization: "Bearer " + token, "x-vykor-protocol-version": "7" },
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
      if (response.ok && options?.method==='POST' && new URL(String(url)).pathname === window.fixtureDropPath) {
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
  await see("创建结果待核对")
  const createdID = await page.evaluate(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('vykor.web.creation.v1:')))).sessionID`)
  const previous = daemonProcess
  previous.kill()
  if (previous.exitCode === null && previous.signalCode === null) await once(previous, "exit")
  await startDaemon()
  await reload()
  await page.evaluate(drop)
  await connectGrant(await credential())
  await page.evaluate("document.querySelector('summary').click()")
  await clickText(page, "核对原创建请求")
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
  await see("发送结果待核对")
  await see("浏览器发送后的回复")
  await reload()
  await connectGrant(await credential())
  await clickText(page, "web-first")
  await see("核对并重试")
  await page.evaluate(setMessage("edited-draft"))
  await clickText(page, "核对并重试")
  await see("消息已受理")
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
  const headers = { authorization: "Bearer " + token, "x-vykor-protocol-version": "7", "content-type": "application/json" }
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
      process.env.SIDEBAR_SMOKE_MODE==='dev-projects' ? 1 : 401;
    for(let i=0;i<betaCount;i++) make('beta-'+i,'Beta hidden fixture',b);
    store.close();
    process.stdout.write(JSON.stringify({project:alpha.projectId,a}));
  `], { cwd: repo, env: { ...env, SIDEBAR_SMOKE_ROOT: root, SIDEBAR_SMOKE_MODE: mode } })
  const { project, a } = JSON.parse(seed.stdout)
  if ((web && !extensionWeb) || mode === "dev") await startFixtureModel(a)
  const daemonPort = web ? "4310" : newProjectTest ? "4315" : mode === "dev" ? "4312" : mode === "offline" ? "4314" : "4313"
  const daemonUrl = "http://127.0.0.1:" + daemonPort
  const webUrl = "http://127.0.0.1:4311"
  const registryPath = join(root, "data/daemon/registry.json")
  const composerPath = join(root, "data/desktop/composer-recovery.json")
  const startDaemon = async () => {
    daemonProcess = run(process.execPath, [...cli, "serve", "--register", "--port", daemonPort, "--allow-origin", webUrl])
    await until(async () => {
      await readFile(registryPath)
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
    if (writingWeb) {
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
        headers: { origin: webUrl, authorization: "Bearer " + grant.token, "x-vykor-protocol-version": "7" },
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
    const port = newProjectTest ? 9435 : mode === "dev" ? 9432 : mode === "offline" ? 9434 : 9433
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
      await until(() => browser.evaluate("Boolean(window.desktop?.sessions?.readAccess) && document.querySelector('#root')?.childElementCount"), "Desktop app did not render", 60000)
      if (development) assert.equal(await browser.evaluate("typeof window.desktop.sessions.bindHostSession"), "function")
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
      if (newProjectTest) {
        await until(() => browser.evaluate("document.body.innerText.includes('Project Alpha')"), "Default Desktop list unavailable", 35000)
        const { stdout } = await exec(process.execPath,
          [...cli, "daemon", "session-access", "issue", "--project", project], { env, cwd: repo })
        const fixed = JSON.parse(stdout)
        const projectPath = join(root, "fixtures", "Project Newly Registered")
        await mkdir(projectPath)
        const { project: registered } = await browser.evaluate(`window.desktop.sessions.inspectProject(${JSON.stringify(projectPath)})`)
        const { token: instanceToken } = JSON.parse(await readFile(registryPath, "utf8"))
        const created = await fetch(daemonUrl + "/sessions", {
          method: "POST",
          headers: { authorization: "Bearer " + instanceToken, "x-vykor-protocol-version": "7", "content-type": "application/json" },
          body: JSON.stringify({ title: "New visible session", cwd: projectPath, projectId: registered.id, model: "fixture" }),
        })
        assert.equal(created.status, 201)
        const newGroup = "document.querySelector('button[aria-label=\"Project Newly Registered\"]')"
        await until(() => browser.evaluate("Boolean(" + newGroup + ")"), "Default Desktop never showed the new project", 15000)
        await browser.evaluate(`{ const group = ${newGroup}; if (group.getAttribute('aria-expanded') === 'false') group.click() }`)
        await until(() => browser.evaluate("document.body.innerText.includes('New visible session')"), "Default Desktop never showed the new session", 15000)
        const headers = { authorization: "Bearer " + fixed.token, "x-vykor-protocol-version": "7" }
        const readFixed = async path => {
          const result = await fetch(daemonUrl + path, { headers })
          assert.equal(result.status, 200)
          return await result.json()
        }
        const { sessions } = await readFixed("/sessions?includeArchived=true")
        assert.deepEqual(sessions.map(session => session.id).sort(), ["alpha-active", "alpha-archive"])
        assert.deepEqual((await readFixed("/session-sidebar/projects")).projects.map(item => item.id), [project])
        assert.equal((output.join("").match(/"method":"POST","path":"\/session-access","status":201/g) ?? []).length, 2)
      } else if (mode !== "offline") {
        await until(() => browser.evaluate("document.body.innerText.includes('Alpha visible')"), "Desktop scoped session missing", 35000)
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
          await until(() => browser.evaluate("document.body.innerText.includes('会话读取暂不可用')"), "Old Desktop credential survived a daemon restart", 15000)
          await clickText(browser, "重新授权会话列表")
          await until(() => browser.evaluate(`document.body.innerText.includes(${JSON.stringify(finalReply)})`), "Desktop did not recover history after reauthorization", 25000)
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
        restartOfflineDaemon = true
        await browser.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='重新授权会话列表').click()")
        await checkLegacyRecovery()
      }
      const origin = await browser.evaluate("location.href")
      assert.ok(development ? origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:") : origin.startsWith("vykor-desktop://app/index.html"))
      const result = mode === "offline"
        ? " offline local files and legacy recovery after reconnect passed"
        : newProjectTest ? " new project appeared with the original Desktop grant"
          : mode === "dev" ? " scoped list, generated image, files, CLI reply, reauthorization, reload and ordinary Desktop send passed"
            : " scoped list and search passed, including legacy recovery"
      console.log(mode + ": " + origin + result)
    } catch (error) {
      console.error("Desktop status:", await browser.evaluate("document.body.innerText.slice(0, 1000)"), browser.exceptions.slice(0, 6), await browser.evaluate("location.href"))
      throw error
    }
  }
} catch (error) {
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
  if (restartOfflineDaemon) {
    await exec(process.execPath, [...args, "--input-type=module", "-e", `
      import {join} from 'node:path';
      import {stopRegisteredDaemon} from '@vykor/server/daemon-host';
      import {verifyDaemonProcess} from './apps/cli/src/daemon-lifecycle.ts';
      const root=process.env.SIDEBAR_SMOKE_ROOT;
      const store=join(root,'data','session-runtime','sessions.db');
      await stopRegisteredDaemon(async daemon=>daemon.storePath===store && verifyDaemonProcess(daemon),
        join(root,'data','daemon','registry.json'));
    `], { cwd: repo, env: { ...env, SIDEBAR_SMOKE_ROOT: root }, timeout: 30000 }).catch(() => {
      console.warn("Could not stop the daemon registered in the temporary fixture profile.")
    })
  }
  const [tempRoot, target] = await Promise.all([realpath(tmpdir()), realpath(profile)])
  if (dirname(target) === tempRoot && basename(target).startsWith("vykor-sidebar-smoke-")) {
    await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {
      console.warn("Fixture profile still in use: " + target)
    })
  }
}
