import type { PermissionDecision, PermissionSettingsSnapshot } from "@vykor/protocol"
import { describe, expect, it, vi } from "vitest"

import { DesktopPermissionSettingsService } from "./permission-settings-service"

vi.mock("../session/session-service", () => ({ desktopSessionService: {} }))
vi.mock("../browser/browser-agent-service", () => ({ browserAgentService: {} }))

const snapshot: PermissionSettingsSnapshot = {
  permission: { mode: "ask", deniedTools: ["Write"] },
  sandbox: {
    enabled: false, failIfUnavailable: false, enabledPlatforms: [],
    filesystem: { allowRead: ["."], denyRead: [], allowWrite: ["."], denyWrite: [], extraAllowedRoots: [] },
    network: { mode: "none", allowedDomains: [], deniedDomains: [], strictDomainPolicy: false },
    srt: { runtimeCommand: "srt" },
  },
  isolationAvailable: false,
  isolationReason: "后台隔离不可用",
  environment: "native",
}

function setup() {
  const system = {
    permissionSettings: vi.fn(async () => snapshot),
    checkPermissionSettings: vi.fn(async (): Promise<PermissionDecision> => ({ action: "deny" })),
    patchSettings: vi.fn(async () => ({})),
  }
  return {
    system,
    service: new DesktopPermissionSettingsService({
      daemonClient: async () => ({ system, permissions: { listApprovals: async () => [], revokeApproval: vi.fn() } }),
      browser: { listOriginApprovals: () => [], revokeOriginApproval: () => {} },
      getDeveloperMode: () => false,
    }),
  }
}

describe("DesktopPermissionSettingsService", () => {
  it("passes the draft and original settings to the daemon, then reads its resulting state", async () => {
    const { service, system } = setup()
    const permission = { ...snapshot.permission, mode: "auto_review" as const }
    system.permissionSettings.mockResolvedValueOnce({ ...snapshot, permission })
    expect(await service.update({ expectedPermission: snapshot.permission, permission })).toMatchObject({ permission })
    expect(system.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedPermission: snapshot.permission, permission })
    expect(system.permissionSettings).toHaveBeenCalledTimes(1)
  })

  it("returns a daemon isolation rejection without resending or making up a snapshot", async () => {
    const { service, system } = setup()
    system.patchSettings.mockRejectedValueOnce(new Error("后台隔离不可用"))
    const sandbox = { ...snapshot.sandbox, enabled: true }
    await expect(service.updateIsolation({ expectedSandbox: snapshot.sandbox, sandbox })).rejects.toThrow("后台隔离不可用")
    expect(system.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedSandbox: snapshot.sandbox, sandbox })
    expect(system.permissionSettings).not.toHaveBeenCalled()
  })

  it("forwards the project draft for a check without persisting it", async () => {
    const { service, system } = setup()
    const draft = { permission: snapshot.permission, toolName: "Read", path: "readme.md", cwd: "/daemon/workspace" }
    expect(await service.check(draft)).toEqual({ action: "deny" })
    expect(system.checkPermissionSettings).toHaveBeenCalledExactlyOnceWith(draft)
    expect(system.patchSettings).not.toHaveBeenCalled()
  })

  it("reports a failed daemon snapshot", async () => {
    const { service, system } = setup()
    system.permissionSettings.mockRejectedValueOnce(new Error("offline"))
    await expect(service.snapshot()).rejects.toThrow("offline")
  })
})
