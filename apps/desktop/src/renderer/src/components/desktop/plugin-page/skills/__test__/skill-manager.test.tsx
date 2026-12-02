// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopSkillMarketplaceCatalog } from "@shared/skill-types"
import { SkillManager, type SkillManagerProps } from "../skill-manager"

vi.mock("streamdown", () => ({
  Streamdown: ({ children }: { children: string }) => <div>{children}</div>,
}))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  sidebarQuery: { revision: () => 0 },
  useSidebarConnection: () => connection,
}))

const snapshot = {
  projects: [
    { name: "Vykor", path: "D:/Vykor" },
    { name: "Client", path: "D:/Client" },
    { name: "x10", path: "D:/Documents/Vykor/2026-09-09/x10" },
  ],
  warnings: [],
  skills: [
    {
      id: "builtin",
      name: "review",
      description: "Bundled review",
      content: "# Review",
      path: "",
      source: "bundled",
      readOnly: true,
    },
    {
      id: "agent",
      name: "agent-browser",
      description: "Agent folder",
      content: "# Agent",
      path: "D:/Vykor/.agents/skills/agent-browser/SKILL.md",
      source: "agent",
      readOnly: true,
      projectPath: "D:/Vykor",
      projectName: "Vykor",
    },
    {
      id: "project",
      name: "release",
      description: "Project release",
      content: "---\nname: release\ndescription: Project release\n---\n\n# Release",
      path: "D:/Client/.vykor/skills/release/SKILL.md",
      source: "project",
      readOnly: false,
      projectPath: "D:/Client",
      projectName: "Client",
    },
    {
      id: "standard",
      name: "archify",
      description: "Standard global skill",
      content: "# Archify",
      path: "C:/Users/dev/.agents/skills/archify/SKILL.md",
      source: "standard",
      readOnly: true,
    },
    {
      id: "personal",
      name: "docs",
      description: "Global docs",
      content: "---\nname: docs\ndescription: Global docs\n---\n\n# Docs",
      path: "C:/vk/skills/docs/SKILL.md",
      source: "personal",
      readOnly: false,
    },
    {
      id: "outside",
      name: "outside-work",
      description: "Temporary outside-project skill",
      content: "# Outside",
      path: "D:/Documents/Vykor/2026-09-09/x10/.vykor/skills/outside/SKILL.md",
      source: "project",
      readOnly: false,
      projectPath: "D:/Documents/Vykor/2026-09-09/x10",
      projectName: "x10",
    },
  ],
}

let root: Root
let host: HTMLDivElement
let props: SkillManagerProps
const api = {
  snapshot: vi.fn(async () => filteredSnapshot()),
  remove: vi.fn(async () => filteredSnapshot()),
  marketplace: vi.fn<() => Promise<DesktopSkillMarketplaceCatalog>>(async () => [
    {
      id: "market-sample",
      name: "market-sample",
      displayName: "市场示例",
      description: "测试技能",
      version: "1.0.0",
      license: "MIT",
      artifact: { sha256: "a".repeat(64), size: 100, url: "https://example.com/sample.zip" },
      source: {
        repository: "https://github.com/example/skills",
        commit: "a".repeat(40),
        path: ".",
      },
    },
  ]),
  installMarketplace: vi.fn(async () => filteredSnapshot()),
}
const signal = new AbortController().signal
const connection = {
  signal,
  platform: {
    runtime: { listSkills: api.snapshot },
    skills: { removeSkill: api.remove, listSkillMarketplace: api.marketplace, installMarketplaceSkill: api.installMarketplace },
  },
}
const openExternal = vi.fn(async () => {})
const revealPath = vi.fn(async () => {})
const trySkill = vi.fn(async () => {})
const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }

async function render(): Promise<void> {
  await act(async () => {
    root.render(<SkillManager {...props} />)
  })
  await act(async () => {
    await Promise.resolve()
  })
}
async function click(node: Element | null | undefined): Promise<void> {
  expect(node).toBeTruthy()
  await act(async () => {
    node!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
}

it("passes the selected personal or current project scope to the skill installer", async () => {
  await render()
  await click(host.querySelector('[role="tab"][aria-label="浏览市场"]'))
  const section = host.querySelector('[aria-label="技能市场"]')!
  const install = () => section.querySelector('[aria-label="安装 市场示例"]')
  await click(install())
  expect(api.installMarketplace).toHaveBeenLastCalledWith({
    id: "market-sample",
    version: "1.0.0",
    sha256: "a".repeat(64),
    scope: "personal",
  }, { signal })
  await click(section.querySelector('[aria-label="当前项目 · Vykor"]'))
  expect(section.textContent).toContain(props.projectPath)
  await click(install())
  expect(api.installMarketplace).toHaveBeenLastCalledWith({
    id: "market-sample",
    version: "1.0.0",
    sha256: "a".repeat(64),
    scope: "project",
    projectPath: props.projectPath,
  }, { signal })
})

it("shows the current marketplace error and lets the user read the catalog again", async () => {
  api.marketplace.mockRejectedValueOnce(new Error("无法读取市场目录"))
  await render()
  await click(host.querySelector('[role="tab"][aria-label="浏览市场"]'))
  expect(host.textContent).toContain("无法读取市场目录")
  expect(host.querySelector('[aria-label="安装范围"]')).toBeNull()

  await click(
    Array.from(host.querySelectorAll("button")).find(
      (node) => node.textContent?.trim() === "重试"
    )
  )
  expect(api.marketplace).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain("市场示例")
})

beforeEach(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
  )
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: {
      window: { openExternal },
      workspace: { revealPath },
    },
  })
  vi.clearAllMocks()
  api.snapshot.mockReset().mockImplementation(async () => filteredSnapshot())
  api.remove.mockReset().mockImplementation(async () => filteredSnapshot())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  props = {
    query: "",
    refreshRequest: 0,
    projectPath: "D:/Vykor",
    notify: vi.fn(),
    onTry: trySkill,
  }
})
afterEach(() => {
  if (root) act(() => root.unmount())
  host?.remove()
  vi.unstubAllGlobals()
  delete actEnvironment.IS_REACT_ACT_ENVIRONMENT
})

describe("SkillManager filesystem management", () => {
  it("opens the installed entry, reveals its location and starts a trial from the detail", async () => {
    await render()
    await click(host.querySelector('[aria-label*="release"]'))
    const detail = document.querySelector('[role="dialog"]')!
    expect(detail.querySelector('[aria-label="release 技能说明"]')?.textContent).toContain(
      "# Release"
    )
    const more = detail.querySelector('[aria-label="release 更多操作"]')
    await click(more)
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent === "打开"
      )
    )
    expect(openExternal).toHaveBeenCalledWith("file:///D:/Client/.vykor/skills/release/SKILL.md")
    await click(more)
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent === "在文件资源管理器中显示"
      )
    )
    expect(revealPath).toHaveBeenCalledWith({
      rootPath: "D:/Client/.vykor/skills/release/",
      path: "SKILL.md",
    })
    await click(
      [...detail.querySelectorAll("button")].find((item) => item.textContent === "立即试用")
    )
    expect(trySkill).toHaveBeenCalledWith(snapshot.skills[2])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it("loads all real sources and offers standard separately from personal", async () => {
    await render()
    expect(api.snapshot).toHaveBeenCalledWith({ signal })
    expect(host.querySelector('[aria-label="已安装技能"]')?.textContent).toContain("agent-browser")
    expect(host.querySelector('[aria-label="已安装技能"]')?.textContent).toContain("docs")
    expect(host.querySelector('[aria-label="已安装技能"]')?.textContent).toContain("archify")
    expect(
      [...host.querySelectorAll('[aria-label="技能来源"] [role="tab"]')].map((node) =>
        node.getAttribute("title")
      )
    ).toEqual(["Vykor", "通用", "个人", "Client"])
    expect(host.textContent).not.toContain("系统")
    expect(host.textContent).not.toContain("推荐")
    expect(host.textContent).not.toContain("创建技能")
    expect(host.textContent).not.toContain("x10")
    expect(host.textContent).not.toContain("outside-work")
  })

  it("filters project and VK global skills into their real categories", async () => {
    await render()
    const sourcePanel = () => host.querySelector('[role="tabpanel"] [role="tabpanel"]')
    await click(
      [...host.querySelectorAll('[role="tab"]')].find(
        (node) => node.getAttribute("title") === "Client"
      )
    )
    expect(sourcePanel()?.textContent).toContain("release")
    expect(sourcePanel()?.textContent).not.toContain("docs")
    await click(
      [...host.querySelectorAll('[role="tab"]')].find(
        (node) => node.getAttribute("title") === "个人"
      )
    )
    expect(sourcePanel()?.textContent).toContain("docs")
    expect(sourcePanel()?.textContent).not.toContain("archify")
    await click(
      [...host.querySelectorAll('[role="tab"]')].find(
        (node) => node.getAttribute("title") === "通用"
      )
    )
    expect(sourcePanel()?.textContent).toContain("archify")
    expect(sourcePanel()?.textContent).not.toContain("docs")
  })

  it("shows standard skills as read-only in details", async () => {
    await render()
    await click(host.querySelector('[aria-label*="archify"]'))
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("通用 · 只读")
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("删除")
  })

  it("keeps bundled and agent-folder skills read-only in details", async () => {
    await render()
    await click(host.querySelector('[aria-label*="review"]'))
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("内置 · 只读")
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("编辑技能")
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("卸载")
  })

  it("removes writable skills without offering editing", async () => {
    props = { ...props, projectPath: "D:/Client" }
    await render()
    await click(host.querySelector('[aria-label*="release"]'))
    expect(document.body.textContent).not.toContain("编辑技能")
    await click(
      [...document.querySelectorAll("button")].find((node) => node.textContent === "删除")
    )
    await click(
      [...document.querySelectorAll("button")].find((node) => node.textContent === "确认删除")
    )
    expect(api.remove).toHaveBeenCalledWith("project", {
      expectedContent: snapshot.skills[2].content,
    }, { signal })
  })

  it.each([true, false])("rereads after an unknown removal and preserves the original error (reread %s)", async (readSucceeds) => {
    const before = filteredSnapshot()
    const failure = "技能删除回执未收到"
    api.snapshot.mockResolvedValueOnce(before)
    if (readSucceeds) {
      api.snapshot.mockResolvedValueOnce({ ...before, skills: before.skills.filter((skill) => skill.id !== "project") })
    } else {
      api.snapshot.mockRejectedValueOnce(new Error("暂时无法读取安装列表"))
    }
    api.remove.mockRejectedValueOnce(new Error(failure))
    props = { ...props, projectPath: "D:/Client" }
    await render()
    await click(host.querySelector('[aria-label*="release"]'))
    await click([...document.querySelectorAll("button")].find((node) => node.textContent === "删除"))
    await click([...document.querySelectorAll("button")].find((node) => node.textContent === "确认删除"))

    expect(api.remove).toHaveBeenCalledOnce()
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(api.snapshot).toHaveBeenLastCalledWith({ signal })
    expect(host.textContent).toContain(failure)
    expect(host.textContent).not.toContain("暂时无法读取安装列表")
    expect(host.querySelector('[aria-label*="release"]') === null).toBe(readSucceeds)
    expect([...document.querySelectorAll("button")].some((node) => node.textContent === "确认删除")).toBe(false)
    expect(props.notify).not.toHaveBeenCalled()
  })

  it("does not let an in-flight refresh restore a removed skill", async () => {
    let resolveRefresh!: (value: typeof snapshot) => void
    let resolveRemove!: (value: typeof snapshot) => void
    api.snapshot
      .mockImplementationOnce(async () => filteredSnapshot())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve
          })
      )
    api.remove.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemove = resolve
        })
    )
    props = { ...props, projectPath: "D:/Client" }
    await render()
    await click(host.querySelector('[aria-label*="release"]'))
    await click(
      [...document.querySelectorAll("button")].find((node) => node.textContent === "删除")
    )
    await click(
      [...document.querySelectorAll("button")].find((node) => node.textContent === "确认删除")
    )
    props = { ...props, refreshRequest: 1 }
    await render()
    await act(async () =>
      resolveRemove({
        ...snapshot,
        skills: snapshot.skills.filter((skill) => skill.id !== "project"),
      })
    )
    await act(async () => resolveRefresh(snapshot))
    expect(host.querySelector('[aria-label="已安装技能"]')?.textContent).not.toContain("release")
  })

  it("hides source tabs and keeps a short empty prompt when nothing is installed", async () => {
    api.snapshot.mockResolvedValueOnce({ projects: [], warnings: [], skills: [] })
    await render()

    expect(host.textContent).toContain("已安装")
    expect(host.textContent).toContain("还没有技能")
    expect(host.textContent).not.toContain("没有发现技能")
    expect(host.querySelector('[aria-label="技能来源"]')).toBeNull()
  })

  it("keeps source tabs when installed skills are filtered to an empty list", async () => {
    await render()
    props = { ...props, query: "does-not-exist" }
    await render()

    expect(host.querySelector('[aria-label="技能来源"]')).not.toBeNull()
    expect(host.textContent).toContain("没有匹配的技能")
    expect(host.textContent).not.toContain("还没有技能")
  })
})

function filteredSnapshot(): typeof snapshot {
  return {
    ...snapshot,
    projects: snapshot.projects.filter((item) => item.name !== "x10"),
    skills: snapshot.skills.filter((skill) => {
      if (skill.source === "bundled" || skill.source === "personal") return true
      return pathKey(skill.projectPath ?? "") !== pathKey("D:/Documents/Vykor/2026-09-09/x10")
    }),
  }
}

function pathKey(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase()
}
