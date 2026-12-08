import type { ActivityReminder, SessionActivityUpdate } from "@vykor/protocol"
import type { DesktopAPI } from "@shared/desktop-api-contract"
import type { TrayNotificationOptions } from "@shared/ipc-channels"
import { normalizeNotificationSounds } from "@shared/settings-types"
import { playNotificationSound } from "@renderer/lib/notification-sound"

type ActivitySource = "scoped-session" | "scheduled"

export function activityTrayNotification(
  libraryID: string,
  source: ActivitySource,
  reminder: ActivityReminder,
): TrayNotificationOptions {
  return {
    source,
    libraryID,
    eventId: `${libraryID}:${reminder.id}`,
    eventStatus: reminder.status,
    sessionId: reminder.sessionId,
    permissionId: reminder.permissionId,
    attentionId: reminder.attentionId,
    title: source === "scheduled" ? "Vykor 定时任务" : reminder.status === "needs_input" ? "Vykor 需要处理" : "Vykor",
    body: "",
    silent: true,
  }
}

export async function deliverActivityReminders(
  update: Pick<SessionActivityUpdate, "libraryID" | "delivery" | "reminders">,
  source: ActivitySource,
  signal: AbortSignal,
): Promise<void> {
  const desktop = (window as typeof window & { desktop: DesktopAPI }).desktop
  for (const reminder of update.reminders ?? []) {
    signal.throwIfAborted()
    const result = await desktop?.tray?.notify(activityTrayNotification(update.libraryID, source, reminder))
    if (result === "failed") throw new Error("桌面提醒发送失败。")
    if (result === "shown" || (update.delivery === "live" && (result === "suppressed" || result === "unconfirmed"))) {
      void desktop.settings.snapshot()
        .then(settings => playNotificationSound(normalizeNotificationSounds(settings.notificationSounds)[reminder.status]))
        .catch(() => undefined)
    }
  }
}
