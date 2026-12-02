// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ProjectResource } from "@rzx/client"
import {
  defaultGitPreferences,
  type GitSettingsAPI,
  type GitSettingsSnapshot,
} from "@shared/git-settings-types"
vi.mock("@renderer/stores/desktop-session", () => ({
  useDesktopSessionStore: (select: (state: unknown) => unknown) =>
    select({ projects: [{ id: "sample", name: "示例项目" }] }),
}))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  useSidebarConnection: () => connection,
  sidebarQuery: { get connection() { return connection } },
}))
import { GitSettings } from "../git-settings"
let container: HTMLDivElement, root: Root, saved: GitSettingsSnapshot
const worktree = {
  id: "tree-1", projectId: "sample", projectPath: "D:/project", path: "D:/worktree",
  branch: "task/tree-1", task: "原任务", bytes: 0, dirty: false, active: false,
  preserved: true, disposable: false, cleanupAllowed: true,
}
const listWorktrees = vi.fn(async () => [worktree])
const cleanupWorktree = vi.fn(async () => {})
const setWorktreeDisposable = vi.fn(async () => {})
const readProject = vi.fn<ProjectResource["gitSettings"]>()
const updateGitIdentity = vi.fn<ProjectResource["updateGitIdentity"]>()
const daemonProjects = { listWorktrees, cleanupWorktree, setWorktreeDisposable, gitSettings: readProject, updateGitIdentity }
let access: AbortController
let connection: { signal: AbortSignal; platform: { projects: typeof daemonProjects } } | undefined
const readLocal = vi.fn<GitSettingsAPI["readLocal"]>()
const updateLocalIdentity = vi.fn<GitSettingsAPI["updateLocalIdentity"]>()
const updatePreferences = vi.fn(
  async (input: { preferences: typeof defaultGitPreferences }) => input.preferences
)
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  access = new AbortController()
  connection = { signal: access.signal, platform: { projects: daemonProjects } }
  listWorktrees.mockReset().mockResolvedValue([worktree])
  cleanupWorktree.mockReset()
  setWorktreeDisposable.mockReset()
  saved = {
    preferences: { ...defaultGitPreferences },
    desktopGit: {
      environment: "native",
      available: true,
      version: "2.52",
      executable: "D:/git.exe",
    },
    agentGit: { environment: "wsl", available: true, version: "2.43", executable: "/usr/bin/git" },
    agentEnvironmentSource: "用户默认",
    repository: false,
    identityEnvironment: "native",
    globalIdentity: {
      name: { value: "User", source: "用户全局 · file:D:/private/config" },
      email: { value: "user@example.com", source: "用户全局 · file:D:/private/config" },
      configuredName: "User",
      configuredEmail: "user@example.com",
    },
    projectIdentity: null,
    errors: [],
  }
  readLocal.mockReset().mockImplementation(async () => saved)
  readProject.mockReset().mockImplementation(async () => ({ ...saved, target: "original-git-target" }))
  updateGitIdentity.mockReset()
  updateLocalIdentity.mockReset()
  updatePreferences.mockClear()
  Object.defineProperty(window, "desktop", {
    configurable: true,
    value: {
      gitSettings: {
        readLocal,
        updatePreferences,
        updateLocalIdentity,
      },
    },
  })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<GitSettings />))
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
it.each([
  {
    label: "Git 设置范围",
    option: "示例项目",
    scope: { projectId: "sample", environment: "native" },
  },
  {
    label: "身份所在环境",
    option: "WSL Git",
    scope: { projectId: undefined, environment: "wsl" },
  },
] as const)("replaces the old snapshot when changing $label", async ({ label, option, scope }) => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ProjectResource["gitSettings"]>>>()
  readProject.mockReturnValueOnce(pending.promise)
  const displayMode = () => container.querySelector('[aria-label="显示方式"]')
  expect(displayMode()?.textContent).toContain("单栏视图")

  await act(async () =>
    container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()
  )
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent === option)!
      .click()
  )
  expect(readProject).toHaveBeenLastCalledWith(scope, { signal: expect.any(AbortSignal) })
  expect(container.querySelector('[role="status"]')?.textContent).toContain("正在检测 Git")
  expect(displayMode()).toBeNull()

  await act(async () =>
    pending.resolve({ ...saved, target: "target-after-switch", identityEnvironment: scope.environment })
  )
  expect(displayMode()?.textContent).toContain("单栏视图")
})

it("changes display preferences without overwriting an unsaved branch prefix", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  const prefix = container.querySelector<HTMLInputElement>('input[placeholder="例如 task/"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      prefix,
      "my-task/"
    )
    prefix.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const selector = container.querySelector<HTMLButtonElement>('[aria-label="显示方式"]')
  expect(selector).not.toBeNull()
  await act(async () => selector!.click())
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent === "左右对照")!
      .click()
  )
  expect(updatePreferences).toHaveBeenCalledWith({
    preferences: { ...defaultGitPreferences, viewMode: "split" },
    expected: defaultGitPreferences,
  })
  expect(prefix.value).toBe("my-task/")
  expect(selector!.textContent).toContain("左右对照")
})
it("shows the historical worktree directory as read-only", async () => {
  saved.preferences = { ...saved.preferences, worktreeRoot: "D:/worktrees" }
  await act(async () => {
    const detect = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("重新检测"))
    detect!.click()
  })
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  expect(container.textContent).toContain("新任务使用后台管理的任务目录")
  expect(container.textContent).toContain("D:/worktrees")
  expect([...container.querySelectorAll("button")].some(button => button.textContent === "选择目录")).toBe(false)
  expect(updatePreferences).not.toHaveBeenCalled()
})
it("reads the original project after a Git identity response is lost without issuing a second write", async () => {
  saved.repository = true
  saved.projectIdentity = {
    configuredName: "Project", configuredEmail: "project@example.com",
    name: { value: "Project", source: "当前项目" },
    email: { value: "project@example.com", source: "当前项目" },
  }
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Git 设置范围"]')!.click())
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((item) => item.textContent === "示例项目")!.click())
  await act(async () => [...container.querySelectorAll("button")].filter(button => button.textContent === "编辑").at(-1)!.click())
  updateGitIdentity.mockRejectedValueOnce(new TypeError("连接中断"))
  const reads = readProject.mock.calls.length
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "保存身份")!.click())
  expect(updateGitIdentity).toHaveBeenCalledTimes(1)
  expect(updateGitIdentity).toHaveBeenCalledWith(expect.objectContaining({
    projectId: "sample", target: "original-git-target", scope: "project",
    expectedName: "Project", expectedEmail: "project@example.com",
  }), { signal: expect.any(AbortSignal) })
  expect(readProject).toHaveBeenCalledTimes(reads + 1)
  expect(readProject).toHaveBeenLastCalledWith({ projectId: "sample", environment: "native" }, { signal: expect.any(AbortSignal) })
})

it("discards the project identity draft when the replacement library has the same project ID", async () => {
  const projectIdentity = (name: string) => ({
    configuredName: name, configuredEmail: "project@example.com",
    name: { value: name, source: "当前项目" },
    email: { value: "project@example.com", source: "当前项目" },
  })
  saved.repository = true
  saved.projectIdentity = projectIdentity("旧库身份")
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Git 设置范围"]')!.click())
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((item) => item.textContent === "示例项目")!.click())
  await act(async () => [...container.querySelectorAll("button")].filter(button => button.textContent === "编辑").at(-1)!.click())
  await writeIdentityName("旧库草稿")

  const replacement = Promise.withResolvers<Awaited<ReturnType<ProjectResource["gitSettings"]>>>()
  const readReplacement = vi.fn<ProjectResource["gitSettings"]>(() => replacement.promise)
  const updateReplacement = vi.fn<ProjectResource["updateGitIdentity"]>()
  access.abort()
  connection = {
    signal: new AbortController().signal,
    platform: { projects: { ...daemonProjects, gitSettings: readReplacement, updateGitIdentity: updateReplacement } },
  }
  await act(async () => root.render(<GitSettings />))
  expect(container.textContent).not.toContain("旧库身份")
  expect(container.querySelector('input[placeholder="提交时显示的姓名"]')).toBeNull()

  const newSnapshot = { ...saved, target: "new-library-target", projectIdentity: projectIdentity("新库身份") }
  await act(async () => replacement.resolve(newSnapshot))
  expect(container.textContent).toContain("新库身份")
  expect([...container.querySelectorAll("button")].some(button => button.textContent === "保存身份")).toBe(false)
  expect(updateReplacement).not.toHaveBeenCalled()
  await act(async () => [...container.querySelectorAll("button")].filter(button => button.textContent === "编辑").at(-1)!.click())
  expect(container.querySelector<HTMLInputElement>('input[placeholder="提交时显示的姓名"]')?.value).toBe("新库身份")
  await writeIdentityName("新库草稿")
  updateReplacement.mockResolvedValueOnce({ ...newSnapshot, projectIdentity: projectIdentity("新库草稿") })
  await clickWorktreeAction("保存身份")
  expect(updateGitIdentity).not.toHaveBeenCalled()
  expect(updateReplacement).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    projectId: "sample", target: "new-library-target", expectedName: "新库身份", name: "新库草稿",
  }), { signal: expect.any(AbortSignal) })
  expect(container.textContent).toContain("新库草稿")
})

it("drops an identity edit when readback finds that the same connection has a different Git target", async () => {
  saved.repository = true
  saved.projectIdentity = saved.globalIdentity
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Git 设置范围"]')!.click())
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((item) => item.textContent === "示例项目")!.click())
  await act(async () => [...container.querySelectorAll("button")].filter(button => button.textContent === "编辑").at(-1)!.click())
  await writeIdentityName("旧目录草稿")
  updateGitIdentity.mockRejectedValueOnce(new TypeError("连接中断"))
  readProject.mockResolvedValue({ ...saved, target: "relocated-git-target" })
  await clickWorktreeAction("保存身份")
  expect(container.textContent).toContain("提交身份结果待核对")
  expect(container.querySelector('input[placeholder="提交时显示的姓名"]')).toBeNull()
  await clickWorktreeAction("重新检测")
  await act(async () => [...container.querySelectorAll("button")].filter(button => button.textContent === "编辑").at(-1)!.click())
  expect(container.querySelector<HTMLInputElement>('input[placeholder="提交时显示的姓名"]')?.value).toBe("User")
  expect(updateGitIdentity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    projectId: "sample", target: "original-git-target", name: "旧目录草稿",
  }), { signal: expect.any(AbortSignal) })
})

it("keeps the native global identity draft available for saving after disconnect", async () => {
  await clickWorktreeAction("编辑")
  await writeIdentityName("本机草稿")
  access.abort()
  connection = undefined
  await act(async () => root.render(<GitSettings />))
  expect(container.querySelector<HTMLInputElement>('input[placeholder="提交时显示的姓名"]')?.value).toBe("本机草稿")
  updateLocalIdentity.mockResolvedValueOnce(saved)
  await clickWorktreeAction("保存身份")
  expect(updateLocalIdentity).toHaveBeenCalledExactlyOnceWith({
    name: "本机草稿", email: "user@example.com", expectedName: "User", expectedEmail: "user@example.com",
  })
  expect(updateGitIdentity).not.toHaveBeenCalled()
})

it("confirms automatic cleanup and tries each eligible directory once even if one fails", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="自动清理已结束目录"]')!.click()
  )
  expect(updatePreferences).not.toHaveBeenCalled()
  expect(cleanupWorktree).not.toHaveBeenCalled()
  const second = { ...worktree, id: "tree-2" }
  listWorktrees.mockResolvedValueOnce([worktree, second, { ...worktree, id: "protected", cleanupAllowed: false }])
  cleanupWorktree.mockRejectedValueOnce(new TypeError("网络连接中断"))
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "确认")!
      .click()
  )
  expect(updatePreferences).toHaveBeenCalledWith({
    preferences: { ...defaultGitPreferences, autoCleanup: true },
    expected: defaultGitPreferences,
  })
  expect(cleanupWorktree).toHaveBeenCalledTimes(2)
  expect(cleanupWorktree).toHaveBeenNthCalledWith(1, { id: worktree.id }, { signal: expect.any(AbortSignal) })
  expect(cleanupWorktree).toHaveBeenNthCalledWith(2, { id: second.id }, { signal: expect.any(AbortSignal) })
  expect(listWorktrees).toHaveBeenCalledTimes(3)
})

async function clickWorktreeAction(label: string) {
  const button = [...document.querySelectorAll("button")].find(item => item.textContent === label)
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}

async function writeIdentityName(value: string) {
  const name = container.querySelector<HTMLInputElement>('input[placeholder="提交时显示的姓名"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value)
    name.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(name.value).toBe(value)
}

it("cleans a worktree through the session SDK and shows the new daemon list", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  expect(listWorktrees).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) })
  await clickWorktreeAction("清理目录")
  expect(cleanupWorktree).not.toHaveBeenCalled()
  listWorktrees.mockResolvedValueOnce([])
  await clickWorktreeAction("确认")
  expect(cleanupWorktree).toHaveBeenCalledExactlyOnceWith({ id: worktree.id }, { signal: expect.any(AbortSignal) })
  expect(container.textContent).toContain("没有 Vykor 管理的独立工作目录。")
  expect(readProject).toHaveBeenCalledTimes(1)
})

it("reads the original connection after a lost reply without automatically resending cleanup", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  cleanupWorktree.mockRejectedValueOnce(new TypeError("网络连接中断"))
  const bindingPending = { ...worktree, directoryRemoved: true }
  listWorktrees.mockResolvedValueOnce([bindingPending])
  await clickWorktreeAction("清理目录")
  await clickWorktreeAction("确认")
  expect(cleanupWorktree).toHaveBeenCalledTimes(1)
  expect(listWorktrees).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain("刷新绑定")
})

it("never sends an open worktree confirmation after its original connection is revoked", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  await clickWorktreeAction("清理目录")
  access.abort()
  connection = { signal: new AbortController().signal, platform: { projects: daemonProjects } }
  await clickWorktreeAction("确认")
  expect(cleanupWorktree).not.toHaveBeenCalled()
})

it("sets permission to clean the selected worktree through the SDK", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  const unpreserved = { ...worktree, preserved: false, cleanupAllowed: false }
  listWorktrees.mockResolvedValueOnce([unpreserved])
  await clickWorktreeAction("重新检测")
  await clickWorktreeAction("明确允许清理")
  expect(setWorktreeDisposable).not.toHaveBeenCalled()
  listWorktrees.mockResolvedValueOnce([{ ...unpreserved, disposable: true, cleanupAllowed: true }])
  await clickWorktreeAction("确认")
  expect(setWorktreeDisposable).toHaveBeenCalledExactlyOnceWith(
    { id: worktree.id, disposable: true }, { signal: expect.any(AbortSignal) }
  )
  expect(container.textContent).not.toContain("明确允许清理")
})

it("does not display a worktree list returned after switching the connection", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  const oldRead = Promise.withResolvers<typeof worktree[]>()
  listWorktrees.mockReturnValueOnce(oldRead.promise)
  await clickWorktreeAction("重新检测")
  access.abort()
  connection = {
    platform: { projects: daemonProjects },
    signal: new AbortController().signal,
  }
  listWorktrees.mockResolvedValueOnce([{ ...worktree, task: "新连接的任务" }])
  await act(async () => root.render(<GitSettings />))
  await act(async () => oldRead.resolve([{ ...worktree, task: "过期任务" }]))
  expect(container.textContent).toContain("新连接的任务")
  expect(container.textContent).not.toContain("过期任务")
})

it("cannot start automatic cleanup against a replacement connection after saving preferences", async () => {
  container.querySelector<HTMLDetailsElement>("#git-advanced")!.open = true
  const saving = Promise.withResolvers<typeof defaultGitPreferences>()
  updatePreferences.mockReturnValueOnce(saving.promise)
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="自动清理已结束目录"]')!.click()
  )
  await clickWorktreeAction("确认")
  expect(updatePreferences).toHaveBeenCalledTimes(1)
  access.abort()
  connection = { signal: new AbortController().signal, platform: { projects: daemonProjects } }
  await act(async () => root.render(<GitSettings />))
  await act(async () => saving.resolve({ ...defaultGitPreferences, autoCleanup: true }))
  expect(cleanupWorktree).not.toHaveBeenCalled()
})
