import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "@rzx/client"
import { afterEach, expect, it, vi } from "vitest"
import { MaintenanceSettingsChannels } from "../../../../shared/maintenance-settings-types"

const { claim, assertLocalDaemon, getRoot, flushDesktop, backupNotes, registry } = vi.hoisted(() => ({
  claim: vi.fn(), assertLocalDaemon: vi.fn(), getRoot: vi.fn(), flushDesktop: vi.fn(), backupNotes: vi.fn(), registry: vi.fn(),
}))
vi.mock("electron", () => ({ app: {}, dialog: {}, shell: {}, Notification: {} }))
vi.mock("@vykor/server/daemon-host", () => ({ readDaemonRegistry: registry }))
vi.mock("@vykor/host-config/paths", async (original) => ({
  ...await original<typeof import("@vykor/host-config/paths")>(),
  getDataRoot: getRoot,
  getDataDir: getRoot,
}))
vi.mock("../data-root-settings-ipc", () => ({ dataRootSettingsIpcContribution: { register: () => [] } }))
vi.mock("../../session/renderer-session-access", () => ({ desktopRendererSessionAccess: () => claim }))
vi.mock("../../session/session-service", () => ({ desktopSessionService: { assertLocalDaemon } }))
vi.mock("../../daemon-autostart/daemon-autostart-service", () => ({ createDesktopDaemonAutoStartController: vi.fn() }))
vi.mock("../desktop-preferences", () => ({ getDesktopPreferences: vi.fn() }))
vi.mock("../../business-data/window-flush", () => ({ flushDesktopBusinessData: flushDesktop }))
vi.mock("../../notes/note-service", () => ({ desktopNoteService: { backupTo: backupNotes } }))
vi.mock("@vykor/services/notes", () => ({ validateDesktopNotes: vi.fn() }))

import { maintenanceSettingsIpcContribution } from "../maintenance-settings-ipc"

const handlers = maintenanceSettingsIpcContribution.register(undefined as never)
const event = { sender: { id: 7 } } as never
const invoke = (channel: keyof Pick<typeof MaintenanceSettingsChannels, "backup" | "verifyBackup" | "restore">, input: unknown, connectionId: string) =>
  handlers.find((item) => item.channel === MaintenanceSettingsChannels[channel])!.handler(event, input, connectionId)

afterEach(() => vi.resetAllMocks())

it("rejects restricted, replaced, or expired desktop backup authorizations before reading paths", async () => {
  const expired = AbortSignal.abort()
  const live = new AbortController().signal
  for (const [connectionId, projectRestricted, signal] of [
    ["original", true, live], ["replacement", false, live], ["original", false, expired],
  ] as const) {
    claim.mockResolvedValue({ connection: { connectionId }, projectRestricted, signal })
    await expect(invoke("backup", {}, "original")).rejects.toThrow(/授权|连接|abort/i)
    await expect(invoke("verifyBackup", "", "original")).rejects.toThrow(/授权|连接|abort/i)
    await expect(invoke("restore", {}, "original")).rejects.toThrow(/授权|连接|abort/i)
  }
  expect(registry).not.toHaveBeenCalled()
  expect(getRoot).not.toHaveBeenCalled()
  expect(flushDesktop).not.toHaveBeenCalled()
})

it("does not verify or publish a backup when its document closes after the original daemon writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-desktop-backup-access-"))
  const live = join(directory, "live")
  const destination = join(directory, "backup")
  const document = new AbortController()
  await mkdir(live)
  await mkdir(destination)
  getRoot.mockReturnValue(live)
  backupNotes.mockImplementation((target: string) => mkdir(target))
  const createBackup = vi.fn(async ({ destination }: { destination: string }) => {
    await mkdir(destination)
    await writeFile(join(destination, "checksums.json"), "{}")
    document.abort(new Error("原连接已撤销"))
  })
  const verifyBackup = vi.fn()
  claim.mockResolvedValue({
    connection: { connectionId: "original" }, projectRestricted: false, signal: document.signal,
    client: { maintenance: { createBackup, verifyBackup } },
  })
  try {
    await expect(invoke("backup", { destination, includeMemory: false, includeOutput: false }, "original"))
      .rejects.toThrow("原连接已撤销")
    expect(createBackup).toHaveBeenCalledExactlyOnceWith(
      { destination: expect.any(String), includeMemory: false, includeOutput: false, recordAudit: false },
      { signal: expect.any(AbortSignal) },
    )
    expect(verifyBackup).not.toHaveBeenCalled()
    expect(registry).not.toHaveBeenCalled()
    expect(await readdir(destination)).toEqual([])
    expect((await readdir(directory)).sort()).toEqual(["backup", "live"])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("keeps a restore unpublished when its original connection is replaced after daemon verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-desktop-restore-access-"))
  const live = join(directory, "live")
  const source = join(directory, "source")
  const target = join(directory, "restored")
  try {
    await Promise.all([mkdir(live), mkdir(source), mkdir(target)])
    getRoot.mockReturnValue(live)
    const verifyBackup = vi.fn(async () => {
      assertLocalDaemon.mockImplementation(() => { throw new Error("登记后台已替换") })
    })
    const restoreBackup = vi.fn()
    claim.mockResolvedValue({
      connection: { connectionId: "original" }, projectRestricted: false, signal: new AbortController().signal,
      client: { maintenance: { verifyBackup, restoreBackup } },
    })
    await expect(invoke("restore", { source, target }, "original")).rejects.toThrow("登记后台已替换")
    expect(verifyBackup).toHaveBeenCalledExactlyOnceWith({ source }, { signal: expect.any(AbortSignal) })
    expect(restoreBackup).not.toHaveBeenCalled()
    expect(registry).not.toHaveBeenCalled()
    expect(await readdir(target)).toEqual([])
    expect((await readdir(directory)).sort()).toEqual(["live", "restored", "source"])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("does not replay an SDK HTTP write whose response socket closes after staging", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-backup-response-loss-"))
  const live = join(directory, "live")
  const destination = join(directory, "backup")
  const staged: string[] = []
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`)
    if (request.url === "/capabilities") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        serverVersion: "1.0", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
      }))
      return
    }
    if (request.url !== "/maintenance/backup") {
      response.writeHead(404).end()
      return
    }
    try {
      request.setEncoding("utf8")
      let body = ""
      for await (const chunk of request) body += chunk
      const { destination: stage } = JSON.parse(body) as { destination: string }
      await mkdir(stage)
      await writeFile(join(stage, "checksums.json"), "{}")
      staged.push(stage)
    } catch (error) {
      response.writeHead(500).end(String(error))
      return
    }
    request.socket.destroy()
  })
  try {
    await Promise.all([mkdir(live), mkdir(destination)])
    getRoot.mockReturnValue(live)
    backupNotes.mockImplementation((target: string) => mkdir(target))
    await once(server.listen(0, "127.0.0.1"), "listening")
    const { port } = server.address() as { port: number }
    claim.mockResolvedValue({
      connection: { connectionId: "original" }, projectRestricted: false, signal: new AbortController().signal,
      client: new VykorClient({ baseUrl: `http://127.0.0.1:${port}`, token: "original" }),
    })
    await expect(invoke("backup", { destination, includeMemory: false, includeOutput: false }, "original"))
      .rejects.toThrow(/fetch failed/i)
    expect(requests).toEqual(["GET /capabilities", "POST /maintenance/backup"])
    expect(staged).toHaveLength(1)
    expect(await readdir(destination)).toEqual([])
    expect((await readdir(directory)).sort()).toEqual(["backup", "live"])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})
