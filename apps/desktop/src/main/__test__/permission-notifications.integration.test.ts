import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import type { ActivityReminder } from "@vykor/protocol"
import { WindowManager } from "../core/services/window-manager"
import { activityTrayNotification } from "../../renderer/src/stores/desktop-session/notification-observer"
import { trayIpcContribution } from "../features/tray/ipc"
import { initializeNotificationActions } from "../features/tray/notification-actions"
import type { DesktopNotificationTarget } from "../features/settings/desktop-preferences-storage"
import { IpcChannels, IpcEvents, type TrayNotificationOptions } from "../../shared/ipc-channels"

const runtime = vi.hoisted(() => ({
  focusedWindow: null as unknown,
  shown: [] as Electron.NotificationConstructorOptions[],
  activate: undefined as ((details: Electron.ActivationArguments) => void) | undefined,
  nativeNotifications: [] as Array<{ emit(event: string): boolean }>,
  scopedClient: undefined as import("@rzx/client").VykorClient | undefined,
  preferences: {
    notificationMode: "when_unfocused" as "when_unfocused" | "always" | "never",
    notificationEvents: { completed: true, failed: true, needs_input: true },
    notifiedEventIds: [] as string[],
    notificationTargets: [] as DesktopNotificationTarget[],
  },
}))

vi.mock("../features/session/renderer-session-access", () => ({
  desktopRendererSessionAccess: () => async () => ({
    scopedClient: runtime.scopedClient, signal: new AbortController().signal,
  }),
}))

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    app: { getName: () => "Vykor", setBadgeCount: () => true },
    BrowserWindow: class {
      static getFocusedWindow = () => runtime.focusedWindow
    },
    Menu: {},
    nativeImage: { createFromBitmap: (bitmap: Buffer) => bitmap },
    Notification: class extends EventEmitter {
      static isSupported = () => true
      static handleActivation(callback: typeof runtime.activate) { runtime.activate = callback }
      constructor(private readonly options: { title: string; body: string; silent?: boolean }) {
        super()
        runtime.nativeNotifications.push(this)
      }
      show() {
        runtime.shown.push(this.options)
        this.emit("show")
      }
    },
    Tray: class {},
  }
})
vi.mock("../features/settings/desktop-preferences", () => ({
  getDesktopPreferences: () => runtime.preferences,
  initializeDesktopInstallIdentity: vi.fn(),
  patchDesktopPreferences: (patch: Partial<typeof runtime.preferences>) =>
    Object.assign(runtime.preferences, patch),
}))

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux")
  runtime.scopedClient = undefined
  runtime.focusedWindow = null
  runtime.shown = []
  runtime.nativeNotifications = []
  runtime.preferences.notificationMode = "when_unfocused"
  runtime.preferences.notificationEvents = { completed: true, failed: true, needs_input: true }
  runtime.preferences.notifiedEventIds = []
  runtime.preferences.notificationTargets = []
  const navigationClient = { session: { library: async () => "library-A" } } as never
  initializeNotificationActions(async () => navigationClient, () => undefined)
})

type Focus = "external" | "pet" | "hidden" | "minimized" | "main"
type NoticeKind = "completed" | "failed" | "permission" | "AskUser"

function permissionFlow(focus: Focus) {
  const windowManager = new WindowManager()
  const mainState = {
    visible: focus !== "hidden",
    minimized: focus === "minimized",
    focused: focus === "main",
  }
  const windowActions: string[] = []
  const rendererMessages: Array<{ channel: string; sessionId: string; libraryID: string }> = []
  const main = {
    isDestroyed: () => false,
    isVisible: () => mainState.visible,
    isMinimized: () => mainState.minimized,
    isFocused: () => mainState.focused,
    setOverlayIcon: () => {},
    restore() {
      windowActions.push("restore")
      mainState.minimized = false
    },
    show() {
      windowActions.push("show")
      mainState.visible = true
    },
    focus() {
      windowActions.push("focus")
      mainState.focused = true
      runtime.focusedWindow = main
    },
    webContents: {
      send(channel: string, sessionId: string, libraryID: string) {
        windowActions.push("send")
        rendererMessages.push({ channel, sessionId, libraryID })
      },
    },
  } as unknown as BrowserWindow
  const pet = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
  } as BrowserWindow
  windowManager.set("main", main)
  windowManager.set("pet", pet)
  runtime.focusedWindow = focus === "pet" ? pet : focus === "main" ? main : null
  const notify = trayIpcContribution
    .register({ windowManager } as never)
    .find((item) => item.channel === IpcChannels.trayNotify)!.handler
  const delivered: TrayNotificationOptions[] = []
  function deliver(reminder: ActivityReminder, source: "scoped-session" | "scheduled") {
    const payload = activityTrayNotification("library-A", source, reminder)
    delivered.push(payload)
    // Focus and navigation tests exercise delivery without a scoped IPC mock.
    void notify({} as never, runtime.scopedClient ? payload : { ...payload, source: "scheduled" })
  }
  function ask() {
    deliver({ id: "permission:approval", sessionId: "session", status: "needs_input", permissionId: "approval" }, "scoped-session")
  }
  function finish(status: "completed" | "failed") {
    deliver({ id: `run:run:${status}`, sessionId: "session", status }, "scoped-session")
  }
  return {
    delivered, mainState, windowActions, rendererMessages, ask, finish,
    scheduled(status: "succeeded" | "failed" | "needs_attention") {
      const result = status === "succeeded" ? "completed" : status === "needs_attention" ? "needs_input" : "failed"
      deliver({ id: `scheduled:scheduled-run:${result}`, sessionId: "session", status: result }, "scheduled")
    },
    trigger(kind: NoticeKind) {
      if (kind === "AskUser" || kind === "permission") ask()
      else finish(kind)
    },
  }
}

describe("permission events reach native notification delivery", () => {
  it.each(["external", "pet"] as const)(
    "notifies once for the current chat while focus is on %s",
    (focus) => {
      const flow = permissionFlow(focus)
      flow.ask()
      flow.ask()
      expect(runtime.shown).toEqual([
        { title: "Vykor 需要处理", body: "任务正在等待你处理。", silent: true },
      ])
      expect(runtime.preferences.notifiedEventIds).toEqual([
        "library-A:permission:approval",
      ])
    }
  )

  it("respects the foreground-only suppression when the conversation window is focused", () => {
    permissionFlow("main").ask()
    expect(runtime.shown).toEqual([])
    expect(runtime.preferences.notifiedEventIds).toEqual([])
  })

  it.each(["never", "event_disabled"] as const)(
    "honors %s notification preferences after an actual permission event",
    (preference) => {
      if (preference === "never") runtime.preferences.notificationMode = "never"
      else runtime.preferences.notificationEvents.needs_input = false
      permissionFlow("pet").ask()
      expect(runtime.shown).toEqual([])
    }
  )

})

const sessionNotices = [
  {
    kind: "completed",
    status: "completed",
    body: "任务已完成。",
    eventId: "library-A:run:run:completed",
  },
  {
    kind: "failed",
    status: "failed",
    body: "任务运行失败。",
    eventId: "library-A:run:run:failed",
  },
  {
    kind: "permission",
    status: "needs_input",
    body: "任务正在等待你处理。",
    eventId: "library-A:permission:approval",
  },
  {
    kind: "AskUser",
    status: "needs_input",
    body: "任务正在等待你处理。",
    eventId: "library-A:permission:approval",
  },
] as const

describe.each(["external", "pet", "hidden", "minimized", "main"] as const)(
  "session notifications while focus is %s",
  (focus) => {
    it.each(sessionNotices)(
      "delivers $kind with its real event status and a private native body",
      ({ kind, status, body, eventId }) => {
        const flow = permissionFlow(focus)
        flow.trigger(kind)

        expect(flow.delivered).toMatchObject([
          { eventStatus: status, eventId, sessionId: "session" },
        ])
        expect(flow.delivered).toHaveLength(1)
        if (focus === "main") {
          expect(runtime.shown).toEqual([])
          expect(runtime.preferences.notifiedEventIds).toEqual([])
        } else {
          expect(runtime.shown).toEqual([
            { title: status === "needs_input" ? "Vykor 需要处理" : "Vykor", body, silent: true },
          ])
          expect(JSON.stringify(runtime.shown)).not.toContain("SECRET")
          expect(runtime.preferences.notifiedEventIds).toEqual([eventId])
        }
        expect(flow.windowActions).toEqual([])
        expect(flow.rendererMessages).toEqual([])
      }
    )
  }
)

describe("notification clicks return to the originating conversation", () => {
  it.each(sessionNotices)(
    "restores a minimized window for $kind for its original session",
    async ({ kind }) => {
      const flow = permissionFlow("minimized")
      flow.trigger(kind)

      expect(runtime.nativeNotifications).toHaveLength(1)
      runtime.nativeNotifications[0]!.emit("click")
      await vi.waitFor(() => expect(flow.rendererMessages).toHaveLength(1))

      expect(flow.mainState).toEqual({ visible: true, minimized: false, focused: true })
      expect(flow.windowActions).toEqual(["restore", "show", "focus", "send"])
      expect(flow.rendererMessages).toEqual([
        { channel: IpcEvents.trayNotificationClicked, sessionId: "session", libraryID: "library-A" },
      ])
    }
  )

  it("shows a hidden conversation window before asking the renderer to select its chat", async () => {
    const flow = permissionFlow("hidden")
    flow.ask()

    runtime.nativeNotifications[0]!.emit("click")
    await vi.waitFor(() => expect(flow.rendererMessages).toHaveLength(1))

    expect(flow.mainState).toEqual({ visible: true, minimized: false, focused: true })
    expect(flow.windowActions).toEqual(["show", "focus", "send"])
    expect(flow.rendererMessages).toEqual([
      { channel: IpcEvents.trayNotificationClicked, sessionId: "session", libraryID: "library-A" },
    ])
  })
})

describe.each(["external", "pet", "hidden", "minimized", "main"] as const)(
  "scheduled notifications while focus is %s",
  (focus) => {
    it.each([
      { status: "succeeded", eventStatus: "completed", body: "任务已完成。" },
      { status: "failed", eventStatus: "failed", body: "任务运行失败。" },
      { status: "needs_attention", eventStatus: "needs_input", body: "任务正在等待你处理。" },
    ] as const)(
      "delivers $status with its original chat and respects the window focus",
      async ({ status, eventStatus, body }) => {
        const flow = permissionFlow(focus)
        flow.scheduled(status)

        expect(flow.delivered).toMatchObject([
          { sessionId: "session", eventStatus, eventId: `library-A:scheduled:scheduled-run:${eventStatus}` },
        ])
        expect(flow.delivered).toHaveLength(1)
        if (focus === "main") {
          expect(runtime.shown).toEqual([])
          expect(runtime.preferences.notifiedEventIds).toEqual([])
        } else {
          expect(runtime.shown).toEqual([{ title: "Vykor 定时任务", body, silent: true }])
          expect(JSON.stringify(runtime.shown)).not.toContain("SECRET")
          runtime.nativeNotifications[0]!.emit("click")
          await vi.waitFor(() => expect(flow.rendererMessages).toHaveLength(1))
          expect(flow.mainState).toEqual({ visible: true, minimized: false, focused: true })
          expect(flow.windowActions).toEqual(
            focus === "minimized" ? ["restore", "show", "focus", "send"] : ["show", "focus", "send"]
          )
          expect(flow.rendererMessages).toEqual([
            { channel: IpcEvents.trayNotificationClicked, sessionId: "session", libraryID: "library-A" },
          ])
        }
      }
    )
  }
)

describe("notification preferences apply to every session result", () => {
  it.each(sessionNotices)(
    "honors the disabled $status preference for $kind",
    ({ kind, status }) => {
      runtime.preferences.notificationEvents[status] = false
      permissionFlow("pet").trigger(kind)
      expect(runtime.shown).toEqual([])
      expect(runtime.preferences.notifiedEventIds).toEqual([])
    }
  )

  it.each(sessionNotices)(
    "permits $kind in the main window when notifications are always enabled",
    ({ kind, body }) => {
      runtime.preferences.notificationMode = "always"
      permissionFlow("main").trigger(kind)
      expect(runtime.shown).toHaveLength(1)
      expect(runtime.shown[0]?.body).toBe(body)
    }
  )

})

describe("Windows notification activation reaches the original backend request", () => {
  it("routes a native approval button from a real permission activity through the original scoped client", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    const replies: unknown[] = []
    const library = vi.fn(async () => "library-A")
    runtime.scopedClient = {
      sessions: { getState: async () => ({ session: { id: "session", status: "idle" },
        permissions: [{ id: "approval", sessionId: "session", runId: "run", status: "pending", toolName: "Shell", payload: {} }],
        runs: [{ id: "run", sessionId: "session", status: "running", metadata: {} }] }) },
      session: {
        library,
        replyPermission: async ({ requestID, ...input }: Record<string, unknown>) => {
          replies.push({ id: requestID, input }); return { status: "approved" }
        },
      },
    } as never
    initializeNotificationActions(async () => runtime.scopedClient!, () => undefined)
    const flow = permissionFlow("external")
    flow.ask()
    await vi.waitFor(() => expect(runtime.shown).toHaveLength(1))
    expect(runtime.shown[0]?.toastXml).toContain('content="允许本次"')
    runtime.activate!({ type: "action", arguments: `type=action&action=0&tag=${runtime.shown[0]!.id}`, actionIndex: 0 })
    await vi.waitFor(() => expect(replies).toEqual([{ id: "approval", input: {
      sessionID: "session", runID: "run", status: "approved", decision: "once",
    } }]))
    expect(library).toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it("routes a native reply to its original session without duplicating the prompt", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    const prompts: unknown[] = []
    runtime.scopedClient = {
      sessions: {
        getState: async () => ({ session: { id: "session", status: "idle" } }),
      },
      session: {
        library: async () => "library-A",
        prepare: async (input: Record<string, unknown>) => ({ ...input, recovery: "prepared-record" }),
        reconcilePrompt: async () => ({ status: "not_admitted" }),
        prompt: async ({ sessionID, ...input }: Record<string, unknown>) => { prompts.push({ sessionId: sessionID, input }); return {} },
      },
    } as never
    initializeNotificationActions(async () => runtime.scopedClient!, () => undefined)
    const flow = permissionFlow("external")
    flow.finish("completed")
    await vi.waitFor(() => expect(runtime.shown).toHaveLength(1))
    expect(runtime.shown[0]?.toastXml).toContain('id="reply"')
    const details: Electron.ActivationArguments = { type: "reply", arguments: `type=reply&tag=${runtime.shown[0]!.id}`, reply: "继续" }
    runtime.activate!(details)
    runtime.activate!(details)
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    expect(prompts[0]).toMatchObject({ sessionId: "session", input: { items: [{ type: "text", text: "继续" }], delivery: "queue" } })
    vi.restoreAllMocks()
  })
})
