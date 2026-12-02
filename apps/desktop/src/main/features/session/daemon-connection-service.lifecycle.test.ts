import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ServiceEndpoint } from "@rzx/client/service"

const state = vi.hoisted(() => ({
  endpoint: undefined as ServiceEndpoint | undefined,
  supervised: false,
  prepare: vi.fn(async () => ({ prepared: true })),
  health: vi.fn(async () => ({ restartPrepared: false })),
  readiness: vi.fn(async () => ({ phase: "closed" })),
  identity: vi.fn(async () => ({ pid: 42 })),
  stop: vi.fn(),
}))
vi.mock("electron", () => ({
  app: { getPath: () => "D:/test" },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("@rzx/client/service", () => ({ Service: {
  discover: async () => state.endpoint,
  clientOptions: (endpoint: ServiceEndpoint) => ({ baseUrl: endpoint.url, token: endpoint.token }),
} }))
vi.mock("@vykor/server/daemon-host", () => ({
  readDaemonRegistry: () => ({ ...state.endpoint, supervised: state.supervised }),
  readRegisteredDataLocation: async () => undefined,
  getDaemonRegistryPath: () => "registry.json",
  stopDaemonProcess: state.stop,
  withDaemonControlLock: (action: (signal: AbortSignal) => Promise<unknown>) => action(new AbortController().signal),
  shouldStartManagedDaemon: async () => false,
}))
vi.mock("../daemon-autostart/daemon-autostart-service", () => ({ createDesktopDaemonSystemService: vi.fn() }))
vi.mock("@rzx/client", async (importOriginal) => ({
  VykorApiError: (await importOriginal<typeof import("@rzx/client")>()).VykorApiError,
  VykorClient: class {
  protocol = { capabilities: async () => ({ features: { browserBridge: 1 } }), health: state.health }
  maintenance = { prepareRestart: state.prepare, readiness: state.readiness, processIdentity: state.identity }
}, HttpTransport: class {} }))

import { DaemonConnectionService } from "./daemon-connection-service"

let folder: string
let original: ServiceEndpoint
beforeEach(() => {
  vi.clearAllMocks()
  folder = mkdtempSync(join(tmpdir(), "vykor-desktop-switch-"))
  original = {
    file: "registry.json", pid: 42, url: "http://127.0.0.1:4000", token: "original",
    version: "1.0.0", startedAt: 1, storePath: join(folder, "original.db"),
  }
  state.endpoint = original
  state.supervised = false
})
afterEach(() => rmSync(folder, { force: true, recursive: true }))

describe("independent daemon maintenance", () => {
  it("keeps a temporarily disconnected registration and invalidates a replacement in the same library", async () => {
    const onDaemonRestarted = vi.fn(async () => {})
    const service = new DaemonConnectionService({ onDaemonRestarted })
    const invalidated = vi.fn()
    service.onInvalidated(invalidated)
    const old = await service.getClient()
    service.invalidateIfDaemonReplaced(old)
    expect(await service.getClient()).toBe(old)
    expect(invalidated).not.toHaveBeenCalled()
    state.endpoint = { ...original, pid: 43, token: "replacement", startedAt: 2 }
    service.invalidateIfDaemonReplaced(old)
    expect(invalidated).toHaveBeenCalledTimes(1)
    const current = await service.getClient()
    expect(current).not.toBe(old)
    expect(onDaemonRestarted).toHaveBeenCalledExactlyOnceWith(current)
    service.invalidateIfDaemonReplaced(old)
    expect(await service.getClient()).toBe(current)
  })

  it("waits for daemon approval before stopping and reattaches to a new endpoint", async () => {
    const service = new DaemonConnectionService()
    await service.getClient()
    state.stop.mockImplementationOnce(async () => {
      state.endpoint = { ...original, pid: 43, token: "replacement", startedAt: 2 }
    })
    await expect(service.restart()).resolves.toBeDefined()
    expect(state.prepare.mock.invocationCallOrder[0]).toBeLessThan(state.stop.mock.invocationCallOrder[0]!)
    expect(state.stop).toHaveBeenCalledWith(original.pid)
  })

  it("keeps the running daemon if safe preparation is rejected", async () => {
    const service = new DaemonConnectionService()
    const client = await service.getClient()
    state.prepare.mockRejectedValueOnce(new Error("仍有活动任务"))
    await expect(service.restart()).rejects.toThrow(/活动任务/)
    expect(state.stop).not.toHaveBeenCalled()
    await expect(service.getClient()).resolves.toBe(client)
  })

  it("verifies the original daemon after a lost preparation reply without submitting again", async () => {
    const service = new DaemonConnectionService()
    await service.getClient()
    state.prepare.mockRejectedValueOnce(new TypeError("lost response"))
    state.health.mockResolvedValueOnce({ restartPrepared: true })
    state.stop.mockImplementationOnce(async () => {
      state.endpoint = { ...original, pid: 43, token: "replacement", startedAt: 2 }
    })
    await expect(service.restart()).resolves.toBeDefined()
    expect(state.prepare).toHaveBeenCalledOnce()
    expect(state.identity).toHaveBeenCalledOnce()
    expect(state.stop).toHaveBeenCalledExactlyOnceWith(original.pid)
  })

  it("refuses to stop a registration that changed during preparation", async () => {
    const service = new DaemonConnectionService()
    await service.getClient()
    state.prepare.mockImplementationOnce(async () => {
      state.endpoint = { ...original, pid: 43, startedAt: 2 }
      return { prepared: true }
    })
    await expect(service.restart()).rejects.toThrow(/变化/)
    expect(state.stop).not.toHaveBeenCalled()
  })

  it("rejects a restart confirmed for an expired window or a replaced daemon before preparing it", async () => {
    original = { ...original, pid: process.pid }
    state.endpoint = original
    const service = new DaemonConnectionService()
    const client = await service.getClient()
    const oldWindow = new AbortController()
    oldWindow.abort()
    await expect(service.restart({ expected: { client, signal: oldWindow.signal } })).rejects.toThrow()

    state.endpoint = { ...original, token: "replacement", startedAt: 2 }
    await expect(service.restart({ expected: { client, signal: new AbortController().signal } })).rejects.toThrow(/变化/)
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.stop).not.toHaveBeenCalled()
  })
})
