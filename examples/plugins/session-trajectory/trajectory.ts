import {
  connectDesktopHost,
  type DesktopJson,
  type DesktopSessionMessage,
  type DesktopSessionTool,
} from "@vykor/plugins/desktop-sdk"

const pageSize = 60
const timelineSize = 36
const roles = { user: "用户", assistant: "助手", tool: "工具" } as const
const states: Record<string, string> = {
  pending: "待处理", running: "运行中", completed: "已完成", failed: "失败", interrupted: "已中断",
}

type Tool = DesktopSessionMessage["tools"][number]
type Entry = {
  key: string
  message: DesktopSessionMessage
  kind: keyof typeof roles
  label: string
  tool?: Tool
}
type Round = { key: string; title: string; entries: Entry[] }

function groupRounds(messages: readonly DesktopSessionMessage[]): Round[] {
  const rounds: Round[] = []
  let round: Round | undefined
  let userMessages = 0
  for (const message of messages) {
    if (!round || message.role === "user") {
      round = {
        key: message.id,
        title: message.role === "user" ? `第 ${++userMessages} 轮` : "会话开头",
        entries: [],
      }
      rounds.push(round)
    }
    if (message.role === "user" || message.text || !message.tools.length) {
      round.entries.push({
        key: JSON.stringify([message.id]), message, kind: message.role,
        label: message.text.trim() || `${roles[message.role]}消息`,
      })
    }
    for (const tool of message.tools) {
      round.entries.push({
        key: JSON.stringify([message.id, tool.partId]), message, kind: "tool",
        label: tool.name || "工具调用", tool,
      })
    }
  }
  return rounds
}

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const item = document.createElement(tag)
  if (className) item.className = className
  if (text) item.textContent = text
  return item
}

function button(className: string, label = "") {
  const item = node("button", className, label)
  item.type = "button"
  return item
}

function detailSection(title: string, value: DesktopJson | undefined, code = true) {
  const section = node("section", "trace-detail-section")
  const content = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  section.append(node("h3", "", title), node(code ? "pre" : "p", "", content ?? "暂无记录"))
  return section
}

async function openTrajectory() {
  const host = await connectDesktopHost()
  const { capabilities } = await host.host.describe()
  const grants = new Set(Array.isArray(capabilities) ? capabilities : [])
  const search = element<HTMLInputElement>("trace-search")
  const collapse = element<HTMLButtonElement>("trace-collapse")
  const ledger = element("trace-ledger")
  const timeline = element("trace-timeline")
  const detail = element("trace-detail-content")
  const close = element<HTMLButtonElement>("trace-detail-close")
  const status = element("trace-status")

  let messages: DesktopSessionMessage[] = []
  let rounds: Round[] = []
  let entries = new Map<string, Entry>()
  let projection = ""
  let next: string | null = null
  let pageCount = 1
  let scope = 0
  let connected = false
  let pageRead: { targetPages: number } | undefined
  let queuedRefresh = false
  let loaded = false
  let selected: string | null = null
  let detailKey: string | null = null
  let detailRequest = 0
  let result: DesktopSessionTool | undefined
  let detailFailed = false
  let inspectorSignature = ""
  let renderedResult: DesktopSessionTool | undefined
  const collapsed = new Set<string>()
  const controls = new Map<string, HTMLButtonElement>()

  function register(item: HTMLButtonElement, key: string) {
    item.dataset.traceFocus = key
    controls.set(key, item)
    return item
  }

  function updateMoreButton() {
    const more = controls.get("more")
    if (!more) return
    const loading = pageRead !== undefined && pageRead.targetPages > pageCount
    more.disabled = loading
    more.textContent = loading ? "正在加载…" : "加载下一页"
  }

  function renderInspector() {
    const entry = selected === null ? undefined : entries.get(selected)
    const key = entry?.tool ? JSON.stringify([entry.key, entry.tool.status]) : null
    if (detailKey !== key) {
      detailKey = key
      result = undefined
      detailFailed = false
      const request = ++detailRequest
      if (entry?.tool) {
        const { message, tool } = entry
        const complete = (value?: DesktopSessionTool) => {
          if (request !== detailRequest) return
          result = value?.messageId === message.id && value.partId === tool.partId ? value : undefined
          detailFailed = result === undefined
          renderInspector()
        }
        void host.session.readTool({ messageId: message.id, partId: tool.partId })
          .then(complete, () => complete())
      }
    }
    const signature = JSON.stringify([entry?.key, entry?.tool ? entry.label : entry?.message.text, entry?.message.truncated, key, detailFailed])
    if (signature === inspectorSignature && result === renderedResult) return
    inspectorSignature = signature
    renderedResult = result
    element("trace-workspace").dataset.inspecting = String(Boolean(entry))
    element("trace-detail-type").textContent = entry ? roles[entry.kind] : ""
    element("trace-detail-title").textContent = entry ? (entry.tool ? entry.label : `${roles[entry.kind]}消息`) : "记录详情"
    if (!entry) {
      detail.replaceChildren(node("p", "trace-empty", "选择一条记录以查看详情。"))
      return
    }
    const sections: HTMLElement[] = []
    const actions = node("div", "trace-detail-actions")
    if (entry.tool) {
      const state = result?.status ?? entry.tool.status
      const badge = node("span", "trace-row-status", states[state] ?? "状态未知")
      badge.dataset.state = state
      const meta = node("div", "trace-detail-meta")
      meta.append(badge)
      sections.push(meta)
      if (result) {
        sections.push(detailSection("参数", result.input), detailSection("结果", result.output))
        if (result.truncated) sections.push(node("p", "trace-empty", "部分工具内容已截断。"))
      } else {
        sections.push(node("p", "trace-empty", detailFailed ? "暂时无法读取工具详情。" : "正在读取工具详情…"))
        if (detailFailed) {
          const retry = button("trace-action", "重新读取")
          retry.onclick = () => {
            detailKey = null
            renderInspector()
            close.focus()
          }
          actions.append(retry)
        }
      }
    } else {
      sections.push(detailSection("正文", entry.message.text || "暂无正文", false))
      if (entry.message.truncated) sections.push(node("p", "trace-empty", "部分消息记录已截断。"))
    }
    if (grants.has("desktop:navigation.revealMessage")) {
      const reveal = button("trace-action", "定位原消息")
      reveal.onclick = async () => {
        const current = scope
        reveal.disabled = true
        try {
          await host.navigation.revealMessage({ messageId: entry.message.id })
        } catch {
          if (current === scope && selected === entry.key) status.textContent = "原消息暂时无法定位。"
        } finally {
          reveal.disabled = false
        }
      }
      actions.append(reveal)
    }
    if (actions.childElementCount) sections.push(actions)
    const scrollTop = detail.scrollTop
    const focused = document.activeElement === detail.querySelector(".trace-action:last-child")
    detail.replaceChildren(...sections)
    detail.scrollTop = scrollTop
    if (focused) (actions.lastElementChild as HTMLButtonElement | null)?.focus({ preventScroll: true })
  }

  function select(entry: Entry, round: Round, fromTimeline: boolean) {
    collapsed.delete(round.key)
    selected = entry.key
    render()
    if (fromTimeline) controls.get(`row:${entry.key}`)?.scrollIntoView({ block: "nearest" })
    detail.scrollTop = 0
    close.focus({ preventScroll: true })
  }

  function render() {
    const focusKey = (document.activeElement as HTMLElement | null)?.dataset.traceFocus
    const scrollTop = ledger.scrollTop
    const active = new Map<string, Round>()
    controls.clear()
    const terms = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    const allCollapsed = rounds.length > 0 && rounds.every((round) => collapsed.has(round.key))
    collapse.disabled = !rounds.length || terms.length > 0
    collapse.setAttribute("aria-pressed", String(allCollapsed && !terms.length))
    element("trace-collapse-label").textContent = allCollapsed && !terms.length ? "展开轮次" : "折叠轮次"
    const lines: HTMLElement[] = []
    for (const round of rounds) {
      const matching = round.entries.filter((entry) => {
        const text = `${entry.label} ${roles[entry.kind]} ${states[entry.tool?.status ?? ""] ?? ""}`.toLocaleLowerCase()
        return terms.every((term) => text.includes(term))
      })
      if (!matching.length) continue
      const group = node("section", "trace-round")
      const expanded = terms.length > 0 || !collapsed.has(round.key)
      const toggle = register(button("trace-round-toggle", round.title), `round:${round.key}`)
      toggle.append(node("span", "trace-round-count", `${matching.length} 条`))
      toggle.setAttribute("aria-expanded", String(expanded))
      toggle.disabled = terms.length > 0
      toggle.onclick = () => {
        if (!collapsed.delete(round.key)) collapsed.add(round.key)
        render()
      }
      group.append(toggle)
      for (const entry of matching) {
        active.set(entry.key, round)
        if (!expanded) continue
        const row = register(button("trace-row"), `row:${entry.key}`)
        row.dataset.kind = entry.kind
        const state = entry.tool ? states[entry.tool.status] ?? "状态未知" : ""
        row.setAttribute("aria-label", [roles[entry.kind], entry.label.slice(0, 160), state].filter(Boolean).join(" · "))
        row.setAttribute("aria-pressed", String(entry.key === selected))
        const icon = node("span", "trace-row-icon")
        icon.setAttribute("aria-hidden", "true")
        const description = node("span", "trace-row-text", entry.label)
        description.title = entry.label.slice(0, 512)
        row.append(icon, description, node("span", "trace-row-meta", roles[entry.kind]))
        if (entry.tool) {
          const badge = node("span", "trace-row-status", state)
          badge.dataset.state = entry.tool.status
          row.append(badge)
        }
        row.onclick = () => select(entry, round, false)
        group.append(row)
      }
      lines.push(group)
    }
    if (!lines.length) lines.push(node("p", "trace-empty", terms.length ? "已加载的记录中没有匹配项。" :
      !connected ? "正在等待会话连接…" : !loaded ? "正在读取会话记录…" : "当前会话暂无轨迹。"))
    if (next) {
      const more = register(button("trace-more", "加载下一页"), "more")
      more.onclick = () => void readPages(true)
      lines.push(more)
    }
    ledger.replaceChildren(...lines)
    ledger.scrollTop = scrollTop
    updateMoreButton()

    const visible = Array.from(active.keys()).slice(-timelineSize)
    const lanes: HTMLElement[] = []
    for (const kind of ["user", "assistant", "tool"] as const) {
      const lane = node("div", "trace-lane")
      const track = node("div", "trace-lane-track")
      track.style.setProperty("--columns", String(Math.max(1, visible.length)))
      lane.append(node("span", "trace-lane-label", { user: "输入", assistant: "助手", tool: "工具" }[kind]), track)
      for (const [index, key] of visible.entries()) {
        const entry = entries.get(key)!
        if (entry.kind !== kind) continue
        const mark = register(button("trace-mark"), `mark:${key}`)
        mark.style.gridColumn = String(index + 1)
        mark.dataset.kind = kind
        if (entry.tool) mark.dataset.state = entry.tool.status
        mark.title = `${roles[kind]} · ${entry.label.slice(0, 96)}`
        mark.setAttribute("aria-label", mark.title)
        mark.setAttribute("aria-pressed", String(key === selected))
        mark.onclick = () => select(entry, active.get(key)!, true)
        track.append(mark)
      }
      lanes.push(lane)
    }
    timeline.replaceChildren(...lanes)
    element("trace-timeline-count").textContent = active.size > timelineSize
      ? `最近 ${timelineSize} / ${active.size} 条` : `${active.size} 条`
    if (focusKey) controls.get(focusKey)?.focus({ preventScroll: true })
    renderInspector()
  }

  async function readPages(append: boolean, targetPages = append ? pageCount + 1 : pageCount) {
    if (!connected || pageRead || (append && !next)) return
    const request = { targetPages }
    pageRead = request
    queuedRefresh = false
    const collected = new Map((append ? messages : []).map((message) => [message.id, message]))
    let cursor = append ? next : null
    updateMoreButton()
    try {
      for (let page = 0; page < (append ? 1 : targetPages); page++) {
        const response = await host.session.readMessages(cursor ? { cursor, limit: pageSize } : { limit: pageSize })
        if (pageRead !== request) return
        for (const message of response.messages) collected.set(message.id, message)
        cursor = response.nextCursor
        if (!cursor) break
      }
      pageCount = targetPages
      const updated = Array.from(collected.values()).sort((a, b) => a.seq - b.seq)
      const signature = JSON.stringify([cursor, updated])
      status.textContent = ""
      loaded = true
      if (signature === projection) return
      projection = signature
      messages = updated
      next = cursor
      rounds = groupRounds(messages)
      entries = new Map(rounds.flatMap((round) => round.entries.map((entry) => [entry.key, entry])))
      if (selected !== null && !entries.has(selected)) selected = null
      render()
    } catch {
      if (pageRead === request) {
        status.textContent = targetPages > pageCount ? "下一页暂时无法读取，请重试。" : "会话记录暂时无法读取。"
        if (!loaded) {
          const retry = button("trace-more", "重新读取")
          retry.onclick = () => void readPages(false)
          ledger.replaceChildren(retry)
        }
      }
    } finally {
      if (pageRead === request) {
        pageRead = undefined
        updateMoreButton()
        if (queuedRefresh) void readPages(false)
      }
    }
  }

  search.oninput = render
  collapse.onclick = () => {
    if (rounds.every((round) => collapsed.has(round.key))) collapsed.clear()
    else for (const round of rounds) collapsed.add(round.key)
    render()
  }
  close.onclick = () => {
    const key = selected
    selected = null
    render()
    const trigger = controls.get(`row:${key}`) ?? controls.get(`mark:${key}`) ?? search
    trigger.focus()
  }

  let contextReceived = false
  void host.context.subscribe(({ theme, reducedMotion, session }) => {
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.reducedMotion = String(reducedMotion)
    // The host sends context again when showing the tab, after discarding replies from its old visibility scope.
    if (contextReceived && connected && session?.active) {
      if (pageRead) {
        const { targetPages } = pageRead
        pageRead = undefined
        void readPages(false, targetPages)
      }
      if (detailKey && !result) {
        detailKey = null
        renderInspector()
      }
    }
    contextReceived = true
  }).catch(() => {})

  if (!grants.has("desktop:session.readContent")) {
    ledger.replaceChildren(node("p", "trace-empty", "请在插件权限中允许读取会话内容。"))
    search.disabled = true
    return
  }

  await host.session.subscribe(({ cursor }) => {
    connected = cursor !== null
    if (connected) {
      queuedRefresh = true
      void readPages(false)
      return
    }
    scope++
    pageRead = undefined
    queuedRefresh = false
    loaded = false
    pageCount = 1
    selected = null
    next = null
    projection = ""
    messages = []
    rounds = []
    entries.clear()
    collapsed.clear()
    status.textContent = ""
    search.value = ""
    render()
  })
}

void openTrajectory().catch(() => {
  element("trace-ledger").replaceChildren(node("p", "trace-empty", "轨迹视图暂时无法连接。"))
})
