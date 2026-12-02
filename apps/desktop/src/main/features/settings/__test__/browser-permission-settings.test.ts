import { expect, it, vi } from "vitest"
import { readBrowserPermissionSettings, revokeBrowserApproval } from "../permission-settings-service"

const browser = vi.hoisted(() => ({
  listOriginApprovals: vi.fn(() => [{ sessionId: "session", origin: "https://example.test" }]),
  revokeOriginApproval: vi.fn(),
}))
vi.mock("../../browser/browser-agent-service", () => ({ browserAgentService: browser }))
vi.mock("../desktop-preferences", () => ({ getDesktopPreferences: () => ({ browserDeveloperMode: true }) }))

it("reads and revokes the browser approval owned by this Desktop host", () => {
  const target = { sessionId: "session", origin: "https://example.test" }
  expect(readBrowserPermissionSettings()).toEqual({
    browserDeveloperMode: true,
    browserApprovals: [target],
  })
  revokeBrowserApproval(target)
  expect(browser.revokeOriginApproval).toHaveBeenCalledExactlyOnceWith(target.sessionId, target.origin)
})
