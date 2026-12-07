// @vitest-environment jsdom
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
import { transferableAbortController } from "node:util"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, SESSION_WRITE_OPERATIONS } from "@vykor/protocol"
import { $getRoot, getNearestEditorFromDOMNode, PASTE_COMMAND } from "lexical"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import WebSessionShell from "../web-session-shell"

let server: ChildProcess
let directory: string
let url: string
let root: Root
let container: HTMLDivElement
let token: string
let requests: { path: string; method: string; body?: Record<string, unknown>; status?: number }[]
let dropped: string | undefined
let holdResponse: ((path: string) => Promise<void> | undefined) | undefined
let projectId: string
let additionalServers: { process: ChildProcess; directory: string }[]
let daemonDiagnostics: () => string
let otherPages: { root: Root; container: HTMLDivElement }[]
let eventDiagnostics: unknown[]
const realFetch = globalThis.fetch

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("desktop", undefined)
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  HTMLElement.prototype.scrollTo = () => {}
  localStorage.clear()
  const recoveryLanes = new Map<string, Promise<unknown>>()
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request(name: string, callback: () => unknown) {
      const next = (recoveryLanes.get(name) ?? Promise.resolve()).then(callback)
      recoveryLanes.set(name, next.catch(() => {}))
      return next
    },
  } })
  directory = mkdtempSync(join(tmpdir(), "vykor-web-auxiliary-"))
  additionalServers = []
  otherPages = []
  // The real Node daemon keeps file: module URLs; jsdom transforms browser module URLs to http:.
  const fixture = await startFixture(directory)
  server = fixture.process
  daemonDiagnostics = fixture.diagnostics
  ;({ url, projectId } = fixture)
  requests = []
  eventDiagnostics = []
  dropped = undefined
  holdResponse = undefined
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const captured = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, status: undefined as number | undefined }
    requests.push(captured)
    let nativeSignal: AbortSignal | undefined
    if (init?.signal) {
      const controller = transferableAbortController()
      const original = init.signal
      if (original.aborted) controller.abort(original.reason)
      else original.addEventListener("abort", () => controller.abort(original.reason), { once: true })
      nativeSignal = controller.signal
    }
    const result = await realFetch(input, { ...init, ...(nativeSignal ? { signal: nativeSignal } : {}) })
    captured.status = result.status
    const held = holdResponse?.(path)
    if (held) await held
    if (process.env.VYKOR_AUXILIARY_EVENT_DIAGNOSTICS === "1") {
      if (path.endsWith("/state") && result.ok) {
        const snapshot = await result.clone().json()
        eventDiagnostics.push({ path, session: snapshot.session?.id, cursor: snapshot.cursor })
      }
      if (path === "/events/stream" && result.ok && result.body) {
        let buffer = ""
        const decoder = new TextDecoder()
        return new Response(result.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
          buffer += decoder.decode(chunk, { stream: true })
          const frames = buffer.split(/\r?\n\r?\n/)
          buffer = frames.pop() ?? ""
          for (const frame of frames) {
            const data = frame.split(/\r?\n/).find(line => line.startsWith("data:"))
            if (!data) continue
            const value = JSON.parse(data.slice(5))
            eventDiagnostics.push({ stream: new URL(String(input)).search, seq: value.seq, type: value.type, session: value.sessionId })
          }
          controller.enqueue(chunk)
        } })), { status: result.status, headers: result.headers })
      }
    }
    if (path === dropped && result.ok) { dropped = undefined; throw new TypeError("Fixture lost the response after admission") }
    return result
  })
  token = await issue()
  useDesktopSessionStore.setState({ projects: [], sessions: [], archivedSessions: [], activeSessionId: null, sessionReadAccess: undefined })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(() => root.render(<WebSessionShell />))
  await edit('input[type="url"]', url)
  await connect(token)
})

async function startFixture(directory: string): Promise<{ process: ChildProcess; url: string; projectId: string; diagnostics(): string }> {
  const desktopDirectory = existsSync(join(process.cwd(), "src/renderer")) ? process.cwd() : resolve(process.cwd(), "apps/desktop")
  const fixtureProcess = spawn(process.execPath, ["--import", pathToFileURL(resolve(desktopDirectory, "../cli/node_modules/tsx/dist/loader.mjs")).href,
    resolve(desktopDirectory, "src/renderer/src/components/desktop/shell/__test__/web-auxiliary-server.mjs"), directory], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  let errors = ""
  fixtureProcess.stderr!.on("data", chunk => { errors += String(chunk) })
  const lines = createInterface({ input: fixtureProcess.stdout! })
  const [line] = await Promise.race([once(lines, "line"), once(fixtureProcess, "exit").then(() => { throw new Error(errors || "Fixture daemon exited") })])
  lines.close()
  return { process: fixtureProcess, diagnostics: () => errors, ...JSON.parse(line) }
}

afterEach(async () => {
  await act(() => { root?.unmount(); for (const page of otherPages ?? []) page.root.unmount() })
  sidebarQuery.disconnect("cleanup")
  container?.remove()
  for (const page of otherPages ?? []) page.container.remove()
  if (server?.exitCode === null) { server.stdin!.end("close\n"); await once(server, "exit") }
  for (const item of additionalServers ?? []) {
    if (item.process.exitCode === null) { item.process.stdin!.end("close\n"); await once(item.process, "exit") }
    rmSync(item.directory, { recursive: true, force: true })
  }
  if (directory) rmSync(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, "locks")
  vi.unstubAllGlobals()
})

async function issue(baseUrl = url, project = projectId): Promise<string> {
  const response = await realFetch(baseUrl + "/session-access", { method: "POST", headers: {
    authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json",
  }, body: JSON.stringify({ projectIds: [project], operations: [...SESSION_WRITE_OPERATIONS] }) })
  expect(response.status).toBe(201)
  return (await response.json()).token
}

async function edit(selector: string, value: string, scope: ParentNode = container): Promise<void> {
  const element = scope.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
  expect(element).not.toBeNull()
  await act(() => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

async function click(text: string, scope: ParentNode = container): Promise<void> {
  const button = [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === text)
  expect(button, text).toBeDefined()
  await act(() => button!.click())
}

async function until(check: () => void | Promise<void>): Promise<void> {
  const deadline = Date.now() + 20_000
  let failure: unknown
  while (Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    try { await act(async () => { await check() }); return }
    catch (error) { failure = error }
  }
  console.error("Auxiliary UI:", container.textContent, "Requests:", requests.map(({ path, method, status }) => ({ path, method, status })))
  if (process.env.VYKOR_AUXILIARY_GATE_DIAGNOSTICS === "1") console.error(daemonDiagnostics())
  if (process.env.VYKOR_AUXILIARY_EVENT_DIAGNOSTICS === "1") console.error("Auxiliary events:", JSON.stringify(eventDiagnostics))
  throw failure
}

async function connect(value: string, page: HTMLDivElement = container): Promise<void> {
  await edit('input[type="password"]', value, page)
  await act(() => page.querySelector<HTMLInputElement>('input[type="password"]')!.form!.requestSubmit())
  await until(() => expect(page.textContent).toContain("已连接"))
}

async function openOtherPage(): Promise<HTMLDivElement> {
  const page = document.createElement("div")
  document.body.append(page)
  const pageRoot = createRoot(page)
  otherPages.push({ root: pageRoot, container: page })
  await act(() => pageRoot.render(<WebSessionShell />))
  await edit('input[type="url"]', url, page)
  await connect(token, page)
  await connect(token)
  return page
}

async function readGoal(page = container): Promise<void> {
  await click("查看目标", page)
  await until(() => expect(page.textContent).toContain("Initial goal"))
}

async function reopenPrimary(): Promise<void> {
  await act(() => root.unmount())
  root = createRoot(container)
  await act(() => root.render(<WebSessionShell />))
  await edit('input[type="url"]', url)
  await connect(token)
  await click("Parent conversation")
}

async function editLatest(text: string, page = container): Promise<void> {
  await until(() => expect(page.querySelector('[aria-label="重新编辑"]')).not.toBeNull())
  await act(() => page.querySelector<HTMLButtonElement>('[aria-label="重新编辑"]')!.click())
  const element = page.querySelector<HTMLElement>("#latest-message-editor")!
  const editor = getNearestEditorFromDOMNode(element)!
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", { value: { files: [], getData: (kind: string) => kind === "text/plain" ? text : "" } })
  await act(() => {
    editor.update(() => $getRoot().select(0, $getRoot().getChildrenSize()), { discrete: true })
    editor.dispatchCommand(PASTE_COMMAND, event as ClipboardEvent)
  })
  await act(() => element.closest("form")!.requestSubmit())
}


const temporaryPanel = () => container.querySelector<HTMLElement>('aside[aria-label="临时聊天"]')!

async function savedSession(id: string): Promise<{ id: string; parentId?: string; title?: string; status?: string; metadata: Record<string, unknown> } | undefined> {
  const response = await realFetch(url + `/sessions/${id}/state`, { headers: {
    authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
  } })
  if (response.status === 404) return undefined
  expect(response.status).toBe(200)
  return (await response.json()).session
}

it("creates and sends a temporary conversation through the real SDK without persisting its draft", async () => {
  await click("临时聊天")
  await until(() => expect(temporaryPanel()?.querySelector("textarea")).toBeInstanceOf(HTMLTextAreaElement))
  const created = requests.find(request => request.path === "/sessions/temporary" && request.method === "POST")!
  expect(created.body?.clientID).toMatch(/^[a-f0-9-]{36}$/)
  await edit('textarea[aria-label="消息"]', "temporary user input", temporaryPanel())
  await click("发送", temporaryPanel())
  await until(() => expect(temporaryPanel()?.textContent).toContain("消息已受理"))
  await until(() => expect(temporaryPanel()?.textContent).toContain("Fixture model reply"))
  expect(requests.filter(request => request.path === `/sessions/${created.body!.id}/prompts`)).toHaveLength(1)
  expect(Object.values(localStorage).join(" ")).not.toContain("temporary user input")
  await click("关闭临时聊天")
  await until(() => expect(temporaryPanel()).toBeNull())
  await until(async () => expect(await savedSession(String(created.body!.id))).toBeUndefined())
  expect(await savedSession("parent")).toBeDefined()
})

it("reconciles lost creation and close replies before repeating an effect", async () => {
  dropped = "/sessions/temporary"
  await click("临时聊天")
  await until(() => expect(container.textContent).toContain("创建结果待核对"))
  const created = requests.find(request => request.path === "/sessions/temporary" && request.method === "POST")!
  await click("核对临时创建")
  await until(() => expect(temporaryPanel()).not.toBeNull())
  expect(requests.filter(request => request.path === "/sessions/temporary" && request.method === "POST")).toHaveLength(1)
  dropped = `/sessions/${created.body!.id}/temporary/destroy`
  await click("关闭临时聊天")
  await until(() => expect(container.textContent).toContain("关闭结果待核对"))
  await click("核对临时关闭")
  await until(() => expect(container.querySelector('[aria-label="本页临时聊天"]')).toBeNull())
  expect(requests.filter(request => request.path === `/sessions/${created.body!.id}/temporary/destroy`)).toHaveLength(1)
})

it("keeps a lost creation with its old owner after changing credentials", async () => {
  dropped = "/sessions/temporary"
  await click("临时聊天")
  await until(() => expect(container.textContent).toContain("创建结果待核对"))
  const original = requests.find(request => request.path === "/sessions/temporary" && request.method === "POST")!.body!
  await connect(await issue())
  await click("核对临时创建")
  await until(() => expect(container.textContent).toContain("客户端身份已变化"))
  expect(requests.filter(request => request.path === "/sessions/temporary" && request.method === "POST")).toHaveLength(1)
  expect(await savedSession(String(original.id))).toBeDefined()
  await click("关闭临时聊天")
  await until(() => expect(container.textContent).toContain("关闭结果待核对"))
  expect(await savedSession(String(original.id))).toBeDefined()
})

it("does not recreate a lost request after switching to another daemon library", async () => {
  dropped = "/sessions/temporary"
  await click("临时聊天")
  await until(() => expect(container.textContent).toContain("创建结果待核对"))
  const original = requests.find(request => request.path === "/sessions/temporary" && request.method === "POST")!.body!
  const otherDirectory = mkdtempSync(join(tmpdir(), "vykor-web-other-library-"))
  const other = await startFixture(otherDirectory)
  additionalServers.push({ process: other.process, directory: otherDirectory })
  await edit('input[type="url"]', other.url)
  await connect(await issue(other.url, other.projectId))
  await click("核对临时创建")
  await until(() => expect(container.textContent).toMatch(/创建结果待核对。会话库.*变化/))
  expect(requests.filter(request => request.path === "/sessions/temporary" && request.method === "POST")).toHaveLength(1)
  expect(await savedSession(String(original.id))).toBeDefined()
})

it("submits an edit made while another session control is waiting for a response", async () => {
  await click("Parent conversation")
  await until(() => expect(container.querySelector('textarea[aria-label="消息"]')).not.toBeNull())
  await edit('textarea[aria-label="消息"]', "Original waiting edit")
  await click("发送")
  await until(() => expect(container.querySelector('[aria-label="重新编辑"]')).not.toBeNull())
  const goalReply = Promise.withResolvers<void>()
  let arrived = false
  holdResponse = path => {
    if (path !== "/sessions/parent/goal") return
    holdResponse = undefined
    arrived = true
    return goalReply.promise
  }
  try {
    await click("查看目标")
    await until(() => expect(arrived).toBe(true))
    await editLatest("Replacement after the busy control")
    expect(requests.filter(request => request.path.endsWith("/prompts/latest/edit"))).toHaveLength(0)
  } finally {
    goalReply.resolve()
  }
  await until(() => expect(requests.filter(request => request.path.endsWith("/prompts/latest/edit"))).toEqual([
    expect.objectContaining({ status: 202, body: expect.objectContaining({ items: [
      { type: "text", text: "Replacement after the busy control" },
    ] }) }),
  ]))
})

it("opens a real side chat and Agent child and cancels their views when selecting another source", async () => {
  await click("Parent conversation")
  await until(() => expect(container.textContent).toContain("查看 Agent · Review child"))
  await click("查看 Agent · Review child")
  await until(() => expect(container.querySelector('[aria-label="Agent 详情"] h2')?.textContent).toBe("Agent child view"))
  await click("关闭 Agent 详情")
  await click("侧边聊天")
  await until(() => expect(container.querySelector('[aria-label="侧边聊天"] textarea')).not.toBeNull())
  const fork = requests.find(request => request.path === "/sessions/parent/side-chat")!
  expect((await savedSession(String(fork.body!.id)))?.parentId).toBe("parent")
  await click("Other conversation")
  expect(container.querySelector('aside[aria-label="侧边聊天"]')).toBeNull()
  expect(container.querySelector('aside[aria-label="Agent 详情"]')).toBeNull()
  expect(window.desktop).toBeUndefined()
})

it("renames, pins, forks, archives and deletes through the same ordinary Web view", async () => {
  await click("Parent conversation")
  await until(() => expect(container.querySelector('input[aria-label="会话名称"]')).not.toBeNull())
  await edit('input[aria-label="会话名称"]', "Renamed parent")
  await click("重命名")
  await until(async () => expect((await savedSession("parent"))?.title).toBe("Renamed parent"))
  await click("置顶会话")
  await until(async () => expect((await savedSession("parent"))?.metadata.desktop).toMatchObject({ pinnedAt: expect.any(Number) }))
  await click("分支会话")
  await until(() => expect(requests.some(request => request.path === "/sessions/parent/fork-persistent")).toBe(true))
  const fork = requests.find(request => request.path === "/sessions/parent/fork-persistent")!
  const id = String(fork.body!.forkID)
  await until(async () => expect(await savedSession(id)).toBeDefined())
  await until(() => expect(container.querySelector(`section[data-session-id="${id}"] input[aria-label="会话名称"]`)).not.toBeNull())
  await click("归档会话")
  await until(async () => expect((await savedSession(id))?.status).toBe("archived"))
  await click("删除会话")
  await until(async () => expect(await savedSession(id)).toBeUndefined())
  expect((await savedSession("parent"))?.title).toBe("Renamed parent")
})

it("restores execution only for an old ordinary plan session and preserves its approval mode", async () => {
  const resumeButtons = () => [...container.querySelectorAll("button")]
    .filter(button => button.textContent?.trim() === "恢复执行")
  const open = async (id: string, title: string) => {
    await click(title)
    await act(async () => { await import("../web-conversation") })
    const selector = `section[data-session-id="${id}"] select[aria-label="审批模式"]`
    await until(() => expect(container.querySelector(selector)).not.toBeNull())
    expect(container.querySelector('select[aria-label="工作模式"]')).toBeNull()
    const settings = container.querySelector(selector)!.closest("details")!
    await act(() => {
      settings.parentElement!.closest("details")!.open = true
      settings.open = true
    })
    await until(() => expect(container.querySelector<HTMLSelectElement>(selector)?.disabled).toBe(false))
  }

  await open("parent", "Parent conversation")
  expect(resumeButtons()).toHaveLength(0)
  await open("scheduled-plan", "Scheduled read-only")
  expect(resumeButtons()).toHaveLength(0)

  await open("legacy-plan", "Legacy plan")
  await until(() => expect(resumeButtons().map(button => button.disabled)).toEqual([false]))
  expect((await savedSession("legacy-plan"))?.metadata.runtime).toMatchObject({ approvalMode: "auto_review", workMode: "plan" })
  await click("恢复执行")
  await until(async () => expect((await savedSession("legacy-plan"))?.metadata.runtime).toMatchObject({ approvalMode: "auto_review", workMode: "execute" }))
  await until(() => expect(requests.filter(request => request.path.endsWith("/configuration"))).toEqual([
    expect.objectContaining({ path: "/sessions/legacy-plan/configuration", status: 200,
      body: { libraryID: expect.any(String), workMode: "execute" } }),
  ]))
  await until(() => expect(resumeButtons()).toHaveLength(0))
})

it("offers the original pending edit even when its source message is no longer visible", async () => {
  const access = await sidebarQuery.connection!.writeAccess()
  const id = "33333333-3333-4333-8333-333333333333"
  const original = { id, sessionID: "parent", libraryID: access.libraryID, sourceMessageId: "old-source",
    items: [{ type: "text", text: "Original edited content" }], attachments: [] }
  localStorage.setItem(`vykor.web.operations.v1:${encodeURIComponent(access.libraryID!)}:parent:edit:${id}`, JSON.stringify({ kind: "edit", input: original }))
  await click("Parent conversation")
  await until(() => expect([...container.querySelectorAll("button")].some(button => button.textContent === "核对原编辑")).toBe(true))
  await click("核对原编辑")
  await until(() => expect(requests.find(request => request.path === "/sessions/parent/prompts/latest/edit")?.body).toMatchObject({
    id, sourceMessageId: "old-source", items: [{ type: "text", text: "Original edited content" }],
  }))
})

it("allows a fresh goal request after a stale revision is confirmed failed", async () => {
  const other = await openOtherPage()
  await click("Parent conversation")
  await click("Parent conversation", other)
  await until(() => expect(container.querySelector('input[aria-label="目标 token 预算"]')).not.toBeNull())
  await readGoal()
  await readGoal(other)
  await edit('input[aria-label="目标 token 预算"]', "100", other)
  await click("更新目标预算", other)
  await until(() => expect(other.textContent).toContain("目标请求已核实"))
  await edit('input[aria-label="目标 token 预算"]', "200")
  await click("更新目标预算")
  await until(() => expect(container.textContent).toContain("目标已变化"))
  const previous = requests.filter(request => request.path.endsWith("/goals/fixture-goal/actions")).at(-1)!.body!
  await click("核对原目标请求")
  await until(() => expect([...container.querySelectorAll("button")].find(button => button.textContent === "更新目标预算")?.disabled).toBe(false))
  await click("更新目标预算")
  await until(() => expect(container.textContent).toContain("目标请求已核实"))
  const latest = requests.filter(request => request.path.endsWith("/goals/fixture-goal/actions")).at(-1)!.body!
  expect(latest.requestId).not.toBe(previous.requestId)
  expect(Number(latest.expectedRevision)).toBeGreaterThan(Number(previous.expectedRevision))
})

it("keeps page A's lost goal request after page B confirms its own request and A reopens", async () => {
  const other = await openOtherPage()
  await click("Parent conversation")
  await click("Parent conversation", other)
  await until(() => expect(container.querySelector('input[aria-label="目标 token 预算"]')).not.toBeNull())
  await readGoal()
  await readGoal(other)
  dropped = "/sessions/parent/goals/fixture-goal/actions"
  await edit('input[aria-label="目标 token 预算"]', "100")
  await click("更新目标预算")
  await until(() => expect(container.textContent).toContain("Fixture lost the response"))
  const original = requests.filter(request => request.path.endsWith("/goals/fixture-goal/actions")).at(-1)!.body!
  await readGoal(other)
  await edit('input[aria-label="目标 token 预算"]', "200", other)
  await click("更新目标预算", other)
  await until(() => expect(other.textContent).toContain("目标请求已核实"))
  await act(() => root.unmount())
  root = createRoot(container)
  await act(() => root.render(<WebSessionShell />))
  await edit('input[type="url"]', url)
  await connect(token)
  await click("Parent conversation")
  await until(() => expect([...container.querySelectorAll("button")].some(button => button.textContent === "核对原目标请求")).toBe(true))
  const posts = requests.filter(request => request.path.endsWith("/goals/fixture-goal/actions")).length
  await click("核对原目标请求")
  await until(() => expect(container.textContent).toContain("目标请求已核实"))
  expect(requests.filter(request => request.path.endsWith("/goals/fixture-goal/actions"))).toHaveLength(posts)
  expect(requests.some(request => request.path.endsWith("/goal-requests/" + original.requestId))).toBe(true)
})

it("keeps page A's original fork ID after page B confirms a different fork", async () => {
  const other = await openOtherPage()
  await click("Parent conversation")
  await click("Parent conversation", other)
  await until(() => expect(other.querySelector('input[aria-label="复制历史消息"]')).not.toBeNull())
  dropped = "/sessions/parent/fork-persistent"
  await click("分支会话")
  await until(() => expect(container.textContent).toContain("Fixture lost the response"))
  const original = requests.filter(request => request.path.endsWith("/fork-persistent")).at(-1)!.body!
  await act(() => other.querySelector<HTMLInputElement>('input[aria-label="复制历史消息"]')!.click())
  await click("分支会话", other)
  await until(() => expect(requests.filter(request => request.path.endsWith("/fork-persistent"))).toHaveLength(2))
  const second = requests.filter(request => request.path.endsWith("/fork-persistent")).at(-1)!.body!
  await until(() => expect(other.querySelector(`section[data-session-id="${second.forkID}"]`)).not.toBeNull())
  expect(second.forkID).not.toBe(original.forkID)
  await reopenPrimary()
  await until(() => expect(container.querySelector(`[data-operation-id="${original.forkID}"]`)).not.toBeNull())
  await click("核对原分支")
  await until(() => expect(container.querySelector(`section[data-session-id="${original.forkID}"]`)).not.toBeNull())
  expect(requests.filter(request => request.path.endsWith("/fork-persistent")).at(-1)!.body!.forkID).toBe(original.forkID)
  await until(async () => expect(await savedSession(String(second.forkID))).toBeDefined())
})

it("keeps page A's original edit ID and source after page B edits the replacement", async () => {
  await click("Parent conversation")
  await until(() => expect(container.querySelector('textarea[aria-label="消息"]')).not.toBeNull())
  await edit('textarea[aria-label="消息"]', "First parent input")
  await click("发送")
  await until(() => expect(container.querySelector('[aria-label="重新编辑"]')).not.toBeNull())
  const other = await openOtherPage()
  await click("Parent conversation", other)
  await click("Parent conversation")
  dropped = "/sessions/parent/prompts/latest/edit"
  await editLatest("Page A original edit")
  await until(() => expect(container.textContent).toContain("Fixture lost the response"))
  const original = requests.filter(request => request.path.endsWith("/prompts/latest/edit")).at(-1)!.body!
  await until(() => expect(other.textContent).toContain("Page A original edit"))
  await editLatest("Page B replacement edit", other)
  await until(() => expect(other.textContent).toContain("编辑已受理"))
  const second = requests.filter(request => request.path.endsWith("/prompts/latest/edit")).at(-1)!.body!
  expect(second.id).not.toBe(original.id)
  await reopenPrimary()
  await until(() => expect(container.querySelector(`[data-operation-id="${original.id}"]`)).not.toBeNull())
  expect(container.querySelector(`[data-operation-id="${second.id}"]`)).toBeNull()
  await click("核对原编辑")
  await until(() => expect(requests.filter(request => request.path.endsWith("/prompts/latest/edit"))).toHaveLength(3))
  expect(requests.filter(request => request.path.endsWith("/prompts/latest/edit")).at(-1)!.body).toMatchObject(original)
})
