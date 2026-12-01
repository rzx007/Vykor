import { execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { createDesktopGitWorktree } from "@vykor/server"
import { ChannelRuntimeService } from "../../../../../../../packages/server/src/daemon/channel-runtime-service"
import { ScheduledTaskExecutor } from "../../../../../../../packages/server/src/application/schedule/scheduled-task-executor"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, relative, win32, posix } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { getDataRoot, isManagedWorkspacePath } from "@vykor/host-config/paths"

vi.mock("electron", () => ({
  app: { getPath: () => join(process.env.VYKOR_CONFIG_DIR!, "old-documents") },
}))
import { DesktopSessionService } from "../session-service"
import { DaemonConnectionService } from "../daemon-connection-service"
import { classifyWorkspacePath } from "../../workspace/workspace-path"
import { workspaceService } from "../../workspace/workspace-service"

async function writeMapFixture() {
  const root = getDataRoot()
  const legacy = join(root, "legacy-documents", "Vykor")
  const excluded = join(root, "retained-migration")
  await mkdir(join(root, "data", "migrations"), { recursive: true })
  await writeFile(
    join(root, "data", "migrations", "path-map.json"),
    JSON.stringify({
      version: 1,
      moves: [
        { kind: "workspace", from: legacy, to: join(root, "workspaces") },
        { kind: "user-root", from: join(root, "old-user"), to: root },
      ],
      excludedRoots: [excluded],
    })
  )
  return { root, legacy, excluded }
}

describe("managed workspace data root", () => {
  it("classifies canonical and explicitly mapped workspaces without granting the entire old root", async () => {
    const { root, legacy, excluded } = await writeMapFixture()
    for (const cwd of [
      join(root, "workspaces", "2026-11-12", "x1"),
      join(root, "channels", "feishu", "chat"),
      join(legacy, "2026-11-12", "x1"),
    ]) {
      expect(isManagedWorkspacePath(cwd)).toBe(true)
      const classification = classifyWorkspacePath(
        cwd,
        workspaceService.allowedRootsFor(join(root, "project")),
        { win32, posix }
      )
      if (!cwd.startsWith(legacy)) expect(classification?.rootLabel).toBe("项目外工作区")
      else expect(classification).toBeNull()
    }
    expect(
      classifyWorkspacePath(
        join(root, "old-user", "credentials.json"),
        workspaceService.allowedRootsFor(join(root, "project")),
        { win32, posix }
      )
    ).toBeNull()
    expect(
      classifyWorkspacePath(
        join(excluded, "file.txt"),
        workspaceService.allowedRootsFor(join(root, "project")),
        { win32, posix }
      )
    ).toBeNull()
    expect(
      isManagedWorkspacePath(join(root, "Documents", "Vykor", "x1"))
    ).toBe(false)
  })

  it("initializes local project paths without claiming a daemon connection", async () => {
    const { root, legacy } = await writeMapFixture()
    const connection = new DaemonConnectionService()
    const getClient = vi.spyOn(connection, "getClient")
    const host = new DesktopSessionService(connection).sessionHostInfo()
    expect(host.outsideProjectWorkspaceRoot).toBe(join(root, "workspaces"))
    expect(host.managedWorkspaceRoots).toContain(legacy)
    expect(host.documentsDir).toBe(join(root, "old-documents"))
    expect(getClient).not.toHaveBeenCalled()
  })

  it("keeps channel, scheduled and worktree execution directories in one root and the real project in place", async () => {
    const root = getDataRoot()
    const projectPath = await mkdtemp(join(tmpdir(), "vykor-t4-real-project-"))
    const command = promisify(execFile)
    const git = (args: string[], cwd = projectPath) =>
      command("git", args, { cwd, windowsHide: true })
    let channelInput: any
    const channels = new ChannelRuntimeService({
      application: {} as any,
      config: {
        getFeishu: async () => ({
          enabled: true,
          appId: "fixture",
          appSecret: "fixture",
          domain: "feishu",
          allowFrom: { tester: "sender" },
        }),
      },
      getSettings: () => ({ model: "model" }) as any,
      verify: async () => ({ name: "fixture" }),
      createRuntime: async (input) => {
        channelInput = input
        return {
          start: async () => {},
          stopInbound: async () => {},
          stopBridge: async () => {},
          stop: async () => {},
        }
      },
    })
    try {
      await git(["init", "-b", "main"])
      await git(["config", "user.name", "Fixture"])
      await git(["config", "user.email", "fixture@example.invalid"])
      await writeFile(join(projectPath, "file.txt"), "project stays here")
      await git(["add", "."])
      await git(["commit", "-m", "fixture"])
      await channels.startEnabled()
      const channelCwd = await channelInput.resolveCwd({
        channel: "feishu",
        accountId: "fixture",
        chatId: "chat",
        senderId: "sender",
        metadata: {},
      })
      let scheduledCwd = ""
      const executor = new ScheduledTaskExecutor({
        settings: { model: "model" } as any,
        sessionQueries: { getSession: () => undefined },
        sessionCommands: {
          createSession: (input: any) => {
            scheduledCwd = input.cwd
            return { id: "scheduled-fixture", ...input }
          },
        } as any,
        sessionInteractions: { admitPrompt: async () => ({ run: { id: "run" } }) as any },
        runControl: { awaitRun: async () => ({ status: "completed", output: "done" }) as any },
      })
      await executor.execute(
        {
          id: "task-fixture",
          name: "Fixture",
          prompt: "work",
          destination: "standalone",
          executionMode: "direct",
          projectPaths: [],
          skillNames: [],
          pluginNames: [],
          permissionProfile: { mode: "workspace_write" },
        } as any,
        { id: "acceptance-fixture", scheduledFor: 1 } as any,
        () => {}
      )
      const tree = await createDesktopGitWorktree({
        cwd: projectPath,
        configDir: root,
        slug: "acceptance-fixture",
        branch: "fixture/managed-task",
        runGit: async (args, cwd) => {
          try {
            return { code: 0, stdout: (await git(args, cwd)).stdout, stderr: "" }
          } catch (error: any) {
            return { code: 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error) }
          }
        },
      })
      const paths = [channelCwd, scheduledCwd, tree.path]
      expect(new Set(paths).size).toBe(3)
      expect(paths.map((path) => relative(root, path).replace(/\\/g, "/"))).toEqual([
        expect.stringMatching(/^channels\/feishu\//),
        expect.stringMatching(/^workspaces\/\d{4}-\d{2}-\d{2}\/scheduled-acceptance-fixture$/),
        expect.stringMatching(/^worktrees\/[^/]+\/acceptance-fixture$/),
      ])
      expect((await git(["status", "--porcelain"])).stdout).toBe("")
      expect(paths.every((path) => existsSync(path))).toBe(true)
    } finally {
      await channels.shutdown()
      await rm(projectPath, { recursive: true, force: true })
    }
  })
})
