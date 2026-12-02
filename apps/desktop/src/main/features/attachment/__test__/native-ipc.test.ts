import { expect, it, vi } from "vitest"

vi.mock("electron", () => ({ app: { getPath: vi.fn(), once: vi.fn() }, BrowserWindow: {}, dialog: {}, shell: {}, webContents: {} }))
vi.mock("../../session/session-service", () => ({ desktopSessionService: {} }))
import { createAttachmentIpcContribution } from "../ipc"

it("exposes only native file effects and storage management, never ordinary upload or preview proxies", async () => {
  const access = { signal: new AbortController().signal, get: vi.fn(), download: vi.fn() }
  const service = { openAttachment: vi.fn(), saveAs: vi.fn(), scanStorage: vi.fn(), repairStorage: vi.fn(), gcStorage: vi.fn() }
  const readAccess = vi.fn(async () => access)
  const getService = vi.fn(async () => service)
  const contribution = createAttachmentIpcContribution({ getService, readAccess } as never)
  const registrations = contribution.register({} as never)
  expect(registrations.map(item => item.channel).sort()).toEqual([
    "attachment:open", "attachment:save-as", "attachment:storage-gc", "attachment:storage-repair", "attachment:storage-scan",
  ].sort())
  const event = { sender: { id: 9 } }
  const target = { assetId: "original", sessionId: "session", agent: { parentSessionID: "parent", taskID: "task" } }
  await registrations.find(item => item.channel === "attachment:open")!.handler(event as never, target)
  expect(readAccess).toHaveBeenCalledWith({}, event, target)
  expect(service.openAttachment).toHaveBeenCalledWith("original", access)
  readAccess.mockRejectedValueOnce(new Error("original authorization revoked"))
  await expect(registrations.find(item => item.channel === "attachment:save-as")!.handler(event as never, target)).rejects.toThrow("revoked")
  expect(service.saveAs).not.toHaveBeenCalled()
})
