// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DesktopGitChangesInput } from "@shared/git-types"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { queryGitChanges, resetGitChangesQueryCacheForTests } from "./git-changes-query"

const emptyResult = (rootPath: string) => ({
  rootPath,
  files: [],
  totalAdditions: 0,
  totalDeletions: 0,
})

describe("queryGitChanges", () => {
  it("reads a session repository through its pinned SDK connection", async () => {
    const local = vi.fn(async () => emptyResult("local"))
    const changes = vi.fn(async () => emptyResult("daemon"))
    const controller = new AbortController()
    vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue({
      signal: controller.signal, platform: { development: { changes } },
    } as unknown as SidebarConnection)
    Object.defineProperty(window, "desktop", { configurable: true, value: { git: { changes: local } } })

    await expect(queryGitChanges({ rootPath: "local", sessionId: "session" })).resolves.toEqual(emptyResult("daemon"))
    expect(changes).toHaveBeenCalledWith({ sessionId: "session", scope: "uncommitted" }, { signal: controller.signal })
    expect(local).not.toHaveBeenCalled()
  })

  it("keeps whitespace preferences in separate cache entries", async () => {
    const changes = vi.fn(({ rootPath }: DesktopGitChangesInput) =>
      Promise.resolve(emptyResult(rootPath))
    )
    Object.defineProperty(window, "desktop", { configurable: true, value: { git: { changes } } })
    await queryGitChanges({ rootPath: "D:/repo", ignoreWhitespace: false })
    await queryGitChanges({ rootPath: "D:/repo", ignoreWhitespace: true })
    expect(changes).toHaveBeenCalledTimes(2)
    expect(changes.mock.calls[1]?.[0].ignoreWhitespace).toBe(true)
  })
  afterEach(() => {
    resetGitChangesQueryCacheForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    ["D:\\Repo\\", "d:/repo"],
    ["\\\\Server\\Share\\Repo\\", "\\\\server\\share\\repo"],
  ])("shares an in-flight request for Windows paths %s and %s", async (firstPath, secondPath) => {
    let resolveRequest!: (value: ReturnType<typeof emptyResult>) => void
    const changes = vi.fn(
      () =>
        new Promise<ReturnType<typeof emptyResult>>((resolve) => {
          resolveRequest = resolve
        })
    )
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })

    const first = queryGitChanges({ rootPath: firstPath, scope: "uncommitted" })
    const second = queryGitChanges({ rootPath: secondPath, scope: undefined })
    expect(second).toBe(first)
    expect(changes).toHaveBeenCalledTimes(1)
    resolveRequest(emptyResult("D:/repo"))
    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
  })

  it("keeps differently cased POSIX projects separate in flight and in cache", async () => {
    const changes = vi.fn(({ rootPath }: DesktopGitChangesInput) =>
      Promise.resolve(emptyResult(rootPath))
    )
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })

    const upper = queryGitChanges({ rootPath: "/work/Foo" })
    const lower = queryGitChanges({ rootPath: "/work/foo" })
    await expect(upper).resolves.toEqual(emptyResult("/work/Foo"))
    await expect(lower).resolves.toEqual(emptyResult("/work/foo"))
    await expect(queryGitChanges({ rootPath: "/work/Foo" })).resolves.toEqual(
      emptyResult("/work/Foo")
    )
    await expect(queryGitChanges({ rootPath: "/work/foo" })).resolves.toEqual(
      emptyResult("/work/foo")
    )
    expect(changes).toHaveBeenCalledTimes(2)
  })

  it("isolates different roots and scopes", async () => {
    const changes = vi.fn(({ rootPath }: DesktopGitChangesInput) =>
      Promise.resolve(emptyResult(rootPath))
    )
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })
    await Promise.all([
      queryGitChanges({ rootPath: "D:/one", scope: "uncommitted" }),
      queryGitChanges({ rootPath: "D:/two", scope: "uncommitted" }),
      queryGitChanges({ rootPath: "D:/one", scope: "staged" }),
    ])
    expect(changes).toHaveBeenCalledTimes(3)
  })

  it("reuses a fresh result, expires it, and lets force bypass it", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-09-17T00:00:00Z"))
    const changes = vi.fn(({ rootPath }: DesktopGitChangesInput) =>
      Promise.resolve(emptyResult(rootPath))
    )
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })
    const input = { rootPath: "D:/repo", scope: "uncommitted" as const }
    await queryGitChanges(input)
    await queryGitChanges(input)
    expect(changes).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1001)
    await queryGitChanges(input)
    await queryGitChanges(input, { force: true })
    expect(changes).toHaveBeenCalledTimes(3)
  })

  it("shares concurrent forced refreshes and does not cache failures", async () => {
    const failure = new Error("git failed")
    const changes = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(emptyResult("D:/repo"))
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })
    const input = { rootPath: "D:/repo", scope: "unstaged" as const }
    await expect(queryGitChanges(input)).rejects.toThrow("git failed")
    await expect(queryGitChanges(input)).resolves.toEqual(emptyResult("D:/repo"))

    resetGitChangesQueryCacheForTests()
    let resolveRequest!: (value: ReturnType<typeof emptyResult>) => void
    changes.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve
        })
    )
    const first = queryGitChanges(input, { force: true })
    const second = queryGitChanges(input, { force: true })
    expect(changes).toHaveBeenCalledTimes(3)
    resolveRequest(emptyResult("D:/repo"))
    await Promise.all([first, second])
  })

  it("caps the cache so switching projects and scopes cannot grow without bound", async () => {
    vi.useFakeTimers()
    const changes = vi.fn(({ rootPath }: DesktopGitChangesInput) =>
      Promise.resolve(emptyResult(rootPath))
    )
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: { git: { changes } },
    })

    for (let index = 0; index < 30; index += 1)
      await queryGitChanges({ rootPath: `D:/repo-${index}` })
    expect(changes).toHaveBeenCalledTimes(30)

    // 最早查询过的 root 已被淘汰，需要重新请求。
    await queryGitChanges({ rootPath: "D:/repo-0" })
    expect(changes).toHaveBeenCalledTimes(31)

    // 最近查询过的 root 仍在缓存里，不应再发请求。
    await queryGitChanges({ rootPath: "D:/repo-29" })
    expect(changes).toHaveBeenCalledTimes(31)
  })
})
