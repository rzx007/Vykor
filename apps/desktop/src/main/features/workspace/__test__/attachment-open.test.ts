import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import type { AttachmentAssetRecord } from "@rzx/client"
import { IpcChannels } from "../../../../shared/ipc-channels"

const f = vi.hoisted(() => ({
  claim: vi.fn(),
  primary: vi.fn(),
  token: vi.fn(),
}))
vi.mock("electron", () => ({ app: {}, shell: {}, BrowserWindow: {}, webContents: {} }))
vi.mock("../../session/renderer-session-access", () => ({ desktopRendererSessionAccess: () => f.claim }))
vi.mock("../../session/session-service", () => ({
  desktopSessionService: { bindings: { primarySession: f.primary, getOwnerSessionToken: f.token } },
}))

import { WorkspaceAttachmentOpener } from "../attachment-open"
import { workspaceIpcContribution } from "../ipc"

const directories: string[] = []
afterEach(async () => {
  vi.resetAllMocks()
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "vykor-workspace-attachment-"))
  directories.push(root)
  return root
}

function readyAsset(displayName = "report.txt"): AttachmentAssetRecord {
  return { id: "asset", displayName, sizeBytes: 4, status: "ready", createdAt: 1, updatedAt: 1 }
}
const verify = async () => {}

it.each([
  ["report.txt", "report.txt"],
  ["中文附件 #1%20.pdf", "中文附件 #1%20.pdf"],
  ["中文附件 #1%20.docx", "中文附件 #1%20.docx"],
  ["..", "attachment"],
])("opens and cleans an authorized %s with the system application", async (name, expected) => {
  const root = await temporaryRoot()
  const openPath = vi.fn(async (_path: string) => "")
  const opener = new WorkspaceAttachmentOpener(root, openPath)
  await opener.open({
    asset: readyAsset(name),
    signal: new AbortController().signal,
    maxBytesPerFile: 100,
    download: async () => new Response("data"),
    verify,
  })
  expect(openPath).toHaveBeenCalledOnce()
  const path = openPath.mock.calls[0]![0]
  expect(path.startsWith(root)).toBe(true)
  expect(basename(path)).toBe(expected)
  expect(await readFile(path, "utf8")).toBe("data")
  await opener.cleanupTemporaryFiles()
  await expect(access(path)).rejects.toBeDefined()
})

it("stops before the OS open when the original access closes during download", async () => {
  const controller = new AbortController()
  const openPath = vi.fn(async () => "")
  const opener = new WorkspaceAttachmentOpener(await temporaryRoot(), openPath)
  await expect(opener.open({
    asset: readyAsset(),
    signal: controller.signal,
    maxBytesPerFile: 100,
    download: async () => {
      controller.abort()
      return new Response("data")
    },
    verify,
  })).rejects.toThrow()
  expect(openPath).not.toHaveBeenCalled()
})

it("cleans the temporary file without opening it if the original attachment was removed", async () => {
  const root = await temporaryRoot()
  const openPath = vi.fn(async () => "")
  const opener = new WorkspaceAttachmentOpener(root, openPath)
  const revoked = new Error("附件所属会话已失效。")
  const access = {
    asset: readyAsset(),
    signal: new AbortController().signal,
    maxBytesPerFile: 100,
    download: async () => new Response("data"),
    verify: vi.fn().mockRejectedValue(revoked),
  }
  await expect(opener.open(access)).rejects.toThrow()
  expect(access.verify).toHaveBeenCalledOnce()
  expect(openPath).not.toHaveBeenCalled()
  expect(await readdir(root)).toEqual([])
})

it("uses the original connection limit and verifies the actual file length", async () => {
  const openPath = vi.fn(async () => "")
  const opener = new WorkspaceAttachmentOpener(await temporaryRoot(), openPath)
  const download = vi.fn(async () => new Response("data"))
  const base = { asset: readyAsset(), signal: new AbortController().signal, download, verify }
  await expect(opener.open({ ...base, maxBytesPerFile: 3 })).rejects.toThrow("大小限制")
  expect(download).not.toHaveBeenCalled()
  download.mockResolvedValueOnce(new Response("different length"))
  await expect(opener.open({ ...base, maxBytesPerFile: 4 })).rejects.toThrow("内容与记录不符")
  expect(openPath).not.toHaveBeenCalled()
})

it("opens a ready zero-byte attachment", async () => {
  const openPath = vi.fn(async (_path: string) => "")
  const opener = new WorkspaceAttachmentOpener(await temporaryRoot(), openPath)
  await opener.open({
    asset: { ...readyAsset(), sizeBytes: 0 },
    signal: new AbortController().signal,
    maxBytesPerFile: 100,
    download: async () => new Response(null, { headers: { "content-length": "0" } }),
    verify,
  })
  expect(openPath).toHaveBeenCalledOnce()
  expect(await readFile(openPath.mock.calls[0]![0])).toHaveLength(0)
})

it("only registers the workspace system-open entry and rejects an unrelated session or revoked window", async () => {
  const ctx = {} as never
  const registrations = workspaceIpcContribution.register(ctx)
  const entry = registrations.find(({ channel }) => channel === IpcChannels.workspaceOpenAttachment)!
  expect(registrations.filter(({ channel }) => channel.includes("attachment")).map(({ channel }) => channel))
    .toEqual(["workspace:open-attachment"])
  const event = { sender: { id: 9 } } as never
  const input = { assetId: "asset", sessionId: "other" }
  await expect(entry.handler(event, input)).rejects.toThrow("附件所属会话已失效")
  expect(f.claim).not.toHaveBeenCalled()

  const original = new AbortController().signal
  f.primary.mockReturnValue({ sessionId: "original", signal: original })
  f.token.mockReturnValue(original)
  f.claim.mockRejectedValueOnce(new Error("原窗口授权已撤销"))
  await expect(entry.handler(event, { ...input, sessionId: "original" })).rejects.toThrow("授权已撤销")
  expect(f.claim).toHaveBeenCalledOnce()
})

it("checks only the attachment source selected by the caller", async () => {
  const entry = workspaceIpcContribution.register({} as never).find(({ channel }) => channel === IpcChannels.workspaceOpenAttachment)!
  const event = { sender: { id: 9 } } as never
  const signal = new AbortController().signal
  const missing = Object.assign(new Error("附件不存在"), { status: 404 })
  const getScoped = vi.fn().mockRejectedValue(missing)
  f.primary.mockReturnValue({ sessionId: "active", signal })
  f.token.mockReturnValue(signal)
  f.claim.mockResolvedValue({ signal, scopedClient: { attachments: { getScoped } } })

  await expect(entry.handler(event, { assetId: "draft" })).rejects.toBe(missing)
  await expect(entry.handler(event, { assetId: "asset", sessionId: "active" })).rejects.toBe(missing)
  expect(getScoped.mock.calls.map(([target]) => target)).toEqual([
    { assetID: "draft", sessionID: undefined, agent: undefined },
    { assetID: "asset", sessionID: "active", agent: undefined },
  ])
})
