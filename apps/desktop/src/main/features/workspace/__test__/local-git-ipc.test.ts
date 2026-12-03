import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it, vi } from "vitest"
import { IpcChannels } from "@shared/ipc-channels"
import { IpcRegistry } from "../../../core/ipc/registry"
import type { IpcHandler } from "../../../core/ipc/types"
import { workspaceIpcContribution } from "../ipc"

const handlers = vi.hoisted(() => new Map<string, IpcHandler>())
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  clipboard: {},
  shell: {},
}))

it("registers local Git reads for the trusted main window without a daemon connection", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "vykor-workspace-git-"))
  const mainFrame = { url: "vykor-desktop://app/index.html#/" }
  const webContents = { mainFrame }
  const registry = new IpcRegistry({
    paths: {},
    windowManager: { getMain: () => ({ webContents }), get: () => undefined },
  } as never)
  const event = { sender: webContents, senderFrame: mainFrame } as never

  try {
    await promisify(execFile)("git", ["init"], { cwd: rootPath })
    await writeFile(join(rootPath, "draft.txt"), "offline draft\n")
    registry.register(workspaceIpcContribution)

    await expect(
      handlers.get(IpcChannels.gitIsRepository)?.(event, { path: rootPath })
    ).resolves.toMatchObject({
      isRepository: true,
    })
    await expect(
      handlers.get(IpcChannels.gitChanges)?.(event, { rootPath, scope: "unstaged" })
    ).resolves.toMatchObject({
      files: [{ path: "draft.txt", status: "untracked" }],
    })
    await expect(
      handlers.get(IpcChannels.gitFileDiff)?.(event, { rootPath, path: "draft.txt" })
    ).resolves.toMatchObject({
      patch: expect.stringContaining("+offline draft"),
    })
  } finally {
    registry.dispose()
    await rm(rootPath, { recursive: true, force: true })
  }
})
