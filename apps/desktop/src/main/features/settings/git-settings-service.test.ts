import { getDesktopDataDir } from "@vykor/host-config/paths"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
const host = vi.hoisted(() => ({
  userData: "",
  projectPath: "",
  agentClient: vi.fn(),

}))
vi.mock("electron", () => ({
  app: { getPath: () => host.userData },
  dialog: { showOpenDialog: vi.fn() },
}))
vi.mock("../session/session-service", () => ({
  desktopSessionService: {
    assertLocalDaemon: () => {},
    agentClient: host.agentClient.mockImplementation(async () => ({
      system: { runtimeEnvironment: async () => ({ effective: { kind: "native" }, source: "用户默认" }) },
      projects: {
        list: async () => [{ id: "project", name: "Project", path: host.projectPath, available: true }],
      },
    })),
  },
}))
import { GitSettingsService } from "./git-settings-service"
import { defaultGitPreferences } from "../../../shared/git-settings-types"
import { readGitSettingsAt, writeGitSettingsAt } from "./git-settings-storage"
const command = promisify(execFile)
const service = new GitSettingsService()
let base: string
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "vykor-git-settings-"))
  vi.stubEnv("VYKOR_CONFIG_DIR", join(base, "root"))
  host.userData = join(base, "settings")
  host.projectPath = join(base, "project")
  await mkdir(host.projectPath)
  await mkdir(host.userData)
  await command("git", ["init", "-b", "main"], { cwd: host.projectPath })
  await command("git", ["config", "user.name", "Initial"], { cwd: host.projectPath })
  await command("git", ["config", "user.email", "initial@example.com"], { cwd: host.projectPath })
  await writeFile(join(host.projectPath, "file.txt"), "initial\n")
  await command("git", ["add", "."], { cwd: host.projectPath })
  await command("git", ["commit", "-m", "initial"], { cwd: host.projectPath })
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})
describe("Git settings", () => {
  it("persists a versioned preference file and rejects stale saves", async () => {
    const initial = readGitSettingsAt(getDesktopDataDir())
    expect(initial.preferences).toEqual(defaultGitPreferences)
    const preferences = { ...initial.preferences, branchPrefix: "test/", ignoreWhitespace: true }
    await service.updatePreferences({ preferences, expected: initial.preferences })
    expect(readGitSettingsAt(getDesktopDataDir()).preferences).toEqual(preferences)
    await expect(
      service.updatePreferences({ preferences: initial.preferences, expected: initial.preferences })
    ).rejects.toThrow("已被修改")
  })
  it("keeps legacy worktree records intact when saving the local cleanup preference", async () => {
    const directory = getDesktopDataDir()
    const expected = readGitSettingsAt(directory).preferences
    const worktrees = [{
      id: "legacy", projectId: "project", projectPath: host.projectPath, path: join(base, "legacy"),
      branch: "task/legacy", slug: "legacy", configDir: base, baseCommit: "abc", disposable: true,
      directoryRemovedAt: 100,
    }]
    writeGitSettingsAt(directory, { version: 1, preferences: expected, worktrees })
    host.agentClient.mockClear()
    const preferences = { ...expected, autoCleanup: true }
    await service.updatePreferences({ preferences, expected })
    expect(host.agentClient).not.toHaveBeenCalled()
    expect(readGitSettingsAt(directory)).toEqual({ version: 1, preferences, worktrees })
  })
  it("saves the global identity atomically without changing the project identity or other config", async () => {
    const previous = process.env.GIT_CONFIG_GLOBAL
    const globalPath = join(base, "global.gitconfig")
    process.env.GIT_CONFIG_GLOBAL = globalPath
    try {
      await writeFile(
        globalPath,
        "[core]\n\tautocrlf = false\n[user]\n\tname = Global Name\n\temail = global@example.com\n"
      )
      const result = await service.updateLocalIdentity({
        name: "Updated Global",
        email: "updated@example.com",
        expectedName: "Global Name",
        expectedEmail: "global@example.com",
      })
      expect(result.globalIdentity?.configuredName).toBe("Updated Global")
      expect(
        (
          await command("git", ["config", "--global", "core.autocrlf"], { cwd: host.projectPath })
        ).stdout.trim()
      ).toBe("false")
      expect(
        (
          await command("git", ["config", "--local", "user.name"], { cwd: host.projectPath })
        ).stdout.trim()
      ).toBe("Initial")
      await writeFile(`${globalPath}.lock`, "held by another Git writer")
      await expect(
        service.updateLocalIdentity({
          name: "Must not save",
          email: "mustnot@example.com",
          expectedName: "Updated Global",
          expectedEmail: "updated@example.com",
        })
      ).rejects.toThrow("其他程序修改")
      expect(
        (
          await command("git", ["config", "--global", "user.name"], { cwd: host.projectPath })
        ).stdout.trim()
      ).toBe("Updated Global")
      expect(
        (
          await command("git", ["config", "--global", "user.email"], { cwd: host.projectPath })
        ).stdout.trim()
      ).toBe("updated@example.com")
      await rm(`${globalPath}.lock`)
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previous
    }
  })
  it("rejects malformed saved formats instead of guessing a migration", () => {
    writeGitSettingsAt(getDesktopDataDir(), {
      version: 1,
      preferences: { ...defaultGitPreferences, branchPrefix: "../bad" },
      worktrees: [],
    })
    expect(() => readGitSettingsAt(getDesktopDataDir())).toThrow("格式无效")
  })
})
