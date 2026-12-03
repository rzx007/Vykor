import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { PersonalizationManagementChannels } from "../../../../shared/personalization-management-types"

const { claim, openPath, management } = vi.hoisted(() => ({
  claim: vi.fn(), openPath: vi.fn(async () => ""), management: vi.fn(),
}))
vi.mock("electron", () => ({ shell: { openPath } }))
vi.mock("../../session/renderer-session-access", () => ({ desktopRendererSessionAccess: () => claim }))
vi.mock("../../session/session-service", () => ({
  desktopSessionService: { assertLocalDaemon: () => {}, agentClient: management },
}))
import { personalizationManagementIpcContribution } from "../personalization-management-ipc"

it("opens only project paths confirmed through the current window's active credential", async () => {
  const folder = await mkdtemp(join(tmpdir(), "vykor-personalization-host-"))
  try {
    const rule = join(folder, "AGENTS.md")
    const directory = join(folder, "memory")
    await writeFile(rule, "Use the project rules.\n")
    management.mockResolvedValue({ system: { personalization: async () => ({ rules: [rule], directory }) } })
    const controller = new AbortController()
    const personalization = vi.fn(async ({ projectId }: { projectId: string }) => {
      if (projectId === "foreign") throw new Error("Project is outside the credential scope")
      if (projectId === "revoked") controller.abort()
      return { rules: [rule], directory }
    })
    claim.mockResolvedValue({ client: {}, signal: controller.signal, scopedClient: { system: { personalization } } })
    const handlers = personalizationManagementIpcContribution.register(undefined as never)
    const openRule = handlers.find(({ channel }) => channel === PersonalizationManagementChannels.openRule)!.handler
    const openDirectory = handlers.find(({ channel }) => channel === PersonalizationManagementChannels.openDirectory)!.handler
    const event = { sender: { id: 7 } } as never
    await expect(openRule(event, { projectId: "foreign", path: rule })).rejects.toThrow("outside the credential scope")
    await expect(openDirectory(event, { projectId: "foreign" })).rejects.toThrow("outside the credential scope")
    await openRule(event, { projectId: "allowed", path: rule })
    await expect(openDirectory(event, { projectId: "revoked" })).rejects.toMatchObject({ name: "AbortError" })
    expect(personalization).toHaveBeenCalledWith({ projectId: "allowed" }, { signal: controller.signal })
    expect(openPath).toHaveBeenCalledExactlyOnceWith(rule)
    expect(management).not.toHaveBeenCalled()
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
