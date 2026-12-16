import { afterEach, expect, it, vi } from "vitest"
import type { ActivityReminder } from "@vykor/protocol"
import { playNotificationSound } from "@renderer/lib/notification-sound"
import { deliverActivityReminders } from "./notification-observer"

vi.mock("@renderer/lib/notification-sound", () => ({ playNotificationSound: vi.fn() }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const reminder: ActivityReminder = {
  id: "permission:request", sessionId: "origin", permissionId: "request", status: "needs_input",
}

it("delivers the scoped reminder and plays the selected sound when the native toast is suppressed", async () => {
  const notify = vi.fn(async () => "suppressed")
  vi.stubGlobal("window", { desktop: {
    tray: { notify },
    settings: { snapshot: async () => ({ notificationSounds: { needs_input: "bip-bop-08" } }) },
  } })
  await deliverActivityReminders({ libraryID: "library", delivery: "live", reminders: [reminder] }, "scoped-session", new AbortController().signal)
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    eventId: "library:permission:request", eventStatus: "needs_input", sessionId: "origin", permissionId: "request",
  }))
  expect(playNotificationSound).toHaveBeenCalledExactlyOnceWith("bip-bop-08")
})

it("leaves an undelivered page for retry when the native notification fails", async () => {
  const notify = vi.fn(async () => "failed")
  vi.stubGlobal("window", { desktop: { tray: { notify } } })
  await expect(deliverActivityReminders({
    libraryID: "library", delivery: "catchup", reminders: [reminder, { ...reminder, id: "second" }],
  }, "scoped-session", new AbortController().signal)).rejects.toThrow("桌面提醒发送失败")
  expect(notify).toHaveBeenCalledTimes(1)
})
