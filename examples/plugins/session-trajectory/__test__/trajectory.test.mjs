import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { installPluginBridge } from "../../../../apps/desktop/src/main/features/desktop-extensions/plugin-bridge.ts"
import { buildDesktopPage } from "../../build-desktop-page.mjs"

const desktop = createRequire(new URL("../../../../apps/desktop/package.json", import.meta.url))
const { JSDOM } = desktop("jsdom")

async function waitFor(check) {
  for (let retry = 0; retry < 100; retry++) {
    if (check()) return
    await delay(10)
  }
  assert.fail("轨迹页面没有更新到预期状态")
}

async function startTrajectory(handleRequest) {
  const { html } = await buildDesktopPage(new URL("../build.mjs", import.meta.url), "trajectory")
  const dom = new JSDOM(html, { runScripts: "outside-only" })
  const { window } = dom
  const find = (selector) => window.document.querySelector(selector)
  const context = { theme: "dark", reducedMotion: true, page: "conversation", session: { active: true } }
  const port = Object.assign(new window.EventTarget(), {
    postMessage(request) {
      const { id, method } = request
      const reply = (result) => {
        const data = { version: 2, id, result: structuredClone(result) }
        queueMicrotask(() => port.onmessage?.({ data }))
      }
      if (method === "host.describe") return reply({ capabilities: ["desktop:session.readContent", "desktop:navigation.revealMessage"] })
      if (method === "context.subscribe") return reply(context)
      if (method === "session.subscribe") return reply({ cursor: 12 })
      handleRequest(method, request.params, reply)
    },
    close() {},
  })
  const parent = { postMessage(message) {
    if (message.type !== "vykor.plugin-view.ready") return
    const event = new window.MessageEvent("message", {
      data: { type: "vykor.plugin-view.connect", version: 2 },
    })
    Object.defineProperties(event, { source: { value: parent }, ports: { value: [port] } })
    queueMicrotask(() => {
      window.dispatchEvent(event)
      port.onmessage({ data: { version: 2, event: "connected", desktop: true } })
    })
  } }
  Object.defineProperty(window, "parent", { value: parent })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.eval(`(${installPluginBridge.toString()})()`)
  window.eval(find("script").textContent)
  return {
    window, find, context,
    notify: (event, value) => port.onmessage({ data: { version: 2, event, value } }),
    close: async () => {
      window.dispatchEvent(new window.Event("pagehide"))
      await delay(0)
      window.close()
    },
  }
}

test("opens tool details from a folded round and drops stale results and disconnected records", async () => {
  const pending = []
  const messages = [
    { id: "m1", seq: 1, role: "user", text: "读取项目", tools: [], truncated: false },
    { id: "m2", seq: 2, role: "assistant", text: "开始检查", truncated: false, tools: [
      { partId: "p1", name: "Shell", status: "failed" },
      { partId: "p2", name: "Read", status: "completed" },
    ] },
  ]
  const sessionReads = []
  const revealed = []
  const { window, find, notify, close } = await startTrajectory((method, params, reply) => {
    if (method === "session.readMessages") {
      sessionReads.push(params)
      reply(params.cursor ? { messages: messages.slice(1), nextCursor: null }
        : { messages: messages.slice(0, 1), nextCursor: "first" })
    }
    if (method === "session.readTool") pending.push({ ...params, reply })
    if (method === "navigation.revealMessage") {
      revealed.push(params.messageId)
      reply(null)
    }
  })

  try {
    await waitFor(() => find(".trace-more"))
    find(".trace-more").click()
    await waitFor(() => window.document.querySelectorAll(".trace-row[data-kind=tool]").length === 2)
    assert.equal(sessionReads[1].cursor, "first")
    assert.equal(window.document.documentElement.dataset.theme, "dark")
    find("#trace-collapse").click()
    assert.equal(find(".trace-row[data-kind=tool]"), null)
    find(".trace-mark[data-kind=tool]").click()
    await waitFor(() => pending.length === 1)
    assert.equal(pending[0].partId, "p1")
    assert.equal(find(".trace-round-toggle").getAttribute("aria-expanded"), "true")
    const search = find("#trace-search")
    search.value = "Read"
    search.dispatchEvent(new window.Event("input"))
    assert.equal(window.document.querySelectorAll(".trace-row").length, 1)
    find(".trace-row").click()
    await waitFor(() => pending.length === 2)
    assert.equal(pending[1].partId, "p2")
    pending[1].reply({ messageId: "m2", partId: "p2", name: "Read", status: "completed", output: "当前结果", truncated: false })
    pending[0].reply({ messageId: "m2", partId: "p1", name: "Shell", status: "failed", output: "过期结果", truncated: false })
    await waitFor(() => find("#trace-detail-content").textContent.includes("当前结果"))
    assert.doesNotMatch(find("#trace-detail-content").textContent, /过期结果/)
    find(".trace-action").click()
    assert.deepEqual(revealed, ["m2"])
    messages[1].tools[1].status = "failed"
    notify("session", { cursor: 13 })
    await waitFor(() => pending.length === 3)
    assert.equal(find(".trace-row-status").dataset.state, "failed")
    notify("session", { cursor: null })
    pending[2].reply({ messageId: "m2", partId: "p2", name: "Read", status: "failed", output: "断线前结果", truncated: true })
    await delay(10)
    assert.equal(find(".trace-row"), null)
    assert.equal(find("#trace-workspace").dataset.inspecting, "false")
    assert.doesNotMatch(find("#trace-detail-content").textContent, /当前结果|断线前结果/)
  } finally {
    await close()
  }
})

test("reopening the tab replaces pending paging and detail reads without waiting for dropped replies", async () => {
  const first = { id: "m1", seq: 1, role: "assistant", text: "检查文件", truncated: false, tools: [
    { partId: "p1", name: "Read", status: "completed" },
  ] }
  const current = { id: "m2", seq: 2, role: "user", text: "恢复后的记录", tools: [], truncated: false }
  const stale = { ...current, id: "stale", text: "过期分页" }
  const pageReads = []
  const toolReads = []
  const { find, context, notify, close } = await startTrajectory((method, params, reply) => {
    if (method === "session.readMessages") pageReads.push({ cursor: params.cursor, reply })
    if (method === "session.readTool") toolReads.push(reply)
  })

  try {
    await waitFor(() => pageReads.length === 1)
    pageReads[0].reply({ messages: [first], nextCursor: "old-page" })
    await waitFor(() => find(".trace-more"))
    find(".trace-row[data-kind=tool]").click()
    find(".trace-more").click()
    await waitFor(() => pageReads.length === 2 && toolReads.length === 1)
    assert.equal(pageReads[1].cursor, "old-page")

    // Reopening can deliver a newer session cursor and the same host context.
    notify("session", { cursor: 20 })
    notify("context", context)
    await waitFor(() => pageReads.length === 3 && toolReads.length === 2)
    assert.equal(pageReads[2].cursor, undefined)
    pageReads[2].reply({ messages: [first], nextCursor: "new-page" })
    await waitFor(() => pageReads.length === 4)
    assert.equal(pageReads[3].cursor, "new-page")

    pageReads[1].reply({ messages: [stale], nextCursor: null })
    toolReads[0]({ messageId: "m1", partId: "p1", output: "过期详情", truncated: false })
    await delay(10)
    assert.equal(find(".trace-more").disabled, true)
    assert.doesNotMatch(find("#trace-ledger").textContent, /过期分页/)
    assert.doesNotMatch(find("#trace-detail-content").textContent, /过期详情/)

    pageReads[3].reply({ messages: [current], nextCursor: null })
    toolReads[1]({ messageId: "m1", partId: "p1", name: "Read", status: "completed", output: "最新详情", truncated: false })
    await waitFor(() => find("#trace-ledger").textContent.includes("恢复后的记录") &&
      find("#trace-detail-content").textContent.includes("最新详情"))
  } finally {
    await close()
  }
})
