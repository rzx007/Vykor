import { describe, expect, it, vi } from "vitest"

const electron = vi.hoisted(() => ({
  invoke: vi.fn(async (): Promise<unknown> => []),
  on: vi.fn(),
  removeListener: vi.fn(),
  getPathForFile: vi.fn((file: { name: string }) =>
    file.name === "missing.png" ? "" : `C:\\drop\\${file.name}`
  ),
}))

vi.mock("electron", () => ({
  ipcRenderer: {
    invoke: electron.invoke,
    on: electron.on,
    removeListener: electron.removeListener,
  },
  webUtils: { getPathForFile: electron.getPathForFile },
}))

import { IpcChannels, IpcEvents } from "../shared/ipc-channels"
import { desktopAPI } from "./desktop-api"
it("does not expose retired UI IPC", () => {
  expect(desktopAPI).not.toHaveProperty("pluginUi")
  expect(Object.values(IpcChannels).some((channel) => channel.startsWith("plugin-ui:"))).toBe(false)
})

it("exposes only native icon reading and leaves legacy session classification to the recovery window", () => {
  expect(Object.keys(desktopAPI.plugins)).toEqual(["loadIcon"])
  expect(desktopAPI.businessData).not.toHaveProperty("classifySessions")
})

it("passes an explicit Computer prompt to its dedicated host channel", async () => {
  const input = {
    id: "computer", sessionId: "chat", requireComputer: true as const,
    items: [{ type: "text" as const, text: "open the calculator" }],
    attachments: [],
  }
  await desktopAPI.sessions.sendPrompt(input)
  expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.sessionSendPrompt, input)
  expect(IpcChannels.sessionSendPrompt).toBe("computer:submit-prompt")
})

describe("desktop activity preload bridge", () => {
  it("registers the listener before releasing a cold-start notification", async () => {
    const received: string[][] = []
    electron.invoke.mockImplementationOnce(async () => {
      const [, wrapped] = electron.on.mock.lastCall!
      wrapped({}, "cold-chat", "original-library")
    })
    const unsubscribe = desktopAPI.tray.onNotificationClick((id, library) => received.push([id, library]))
    await Promise.resolve()
    expect(electron.invoke).toHaveBeenCalledWith("tray:notification-ready")
    expect(received).toEqual([["cold-chat", "original-library"]])
    unsubscribe()
  })

  it("ignores an already queued click after its listener is released", () => {
    const received: string[] = []
    const unsubscribe = desktopAPI.tray.onNotificationClick((id) => received.push(id))
    const [, wrapped] = electron.on.mock.lastCall!
    unsubscribe()
    wrapped({}, "late-chat", "original-library")
    expect(received).toEqual([])
  })

  it("forwards valid notification targets and releases its listener", () => {
    const received: string[][] = []
    const unsubscribe = desktopAPI.tray.onNotificationClick((id, library) => received.push([id, library]))
    const [, wrapped] = electron.on.mock.lastCall!
    wrapped({}, "chat-2", "original-library")
    wrapped({}, null, "original-library")
    wrapped({}, "", "original-library")
    wrapped({}, "chat-2", " ")
    wrapped({}, "chat-2")
    expect(received).toEqual([["chat-2", "original-library"]])
    unsubscribe()
    expect(electron.removeListener).toHaveBeenCalledWith(IpcEvents.trayNotificationClicked, wrapped)
  })
  it("keeps the direct schedule resources off preload", () => {
    expect(desktopAPI).not.toHaveProperty("schedules")
    expect(desktopAPI).not.toHaveProperty("scheduledActivity")
  })
})

it("does not expose retired session creation, update ACK or resync", () => {
  expect(desktopAPI.sessions).not.toHaveProperty("create")
  expect(desktopAPI.sessions).not.toHaveProperty("acknowledgeUpdate")
  expect(desktopAPI.sessions).not.toHaveProperty("requestUpdateResync")
  expect(Object.values(IpcChannels)).not.toContain("session:update-ack")
  expect(Object.values(IpcChannels)).not.toContain("session:update-resync")
})

it("opens a Desktop connection without requesting an expiring credential", async () => {
  const connection = { baseUrl: "http://127.0.0.1:4310", connectionId: "host-document" }
  electron.invoke.mockResolvedValueOnce(connection)
  await expect(desktopAPI.sessions.connect()).resolves.toEqual(connection)
  expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.sessionConnect)
  expect(desktopAPI.sessions).not.toHaveProperty("readAccess")
  expect(Object.values(IpcChannels)).not.toContain("session:read-access")
})

it("leaves ordinary Read images to the renderer SDK", () => {
  expect(desktopAPI.sessions).not.toHaveProperty("readToolImagePreview")
  expect(Object.values(IpcChannels)).not.toContain("session:tool-image:preview")
})

it("exposes only the workspace system-open action for attachments", async () => {
  const target = { assetId: "asset", sessionId: "session" }
  await desktopAPI.workspace.openAttachment(target)
  expect(electron.invoke).toHaveBeenCalledWith("workspace:open-attachment", target)
  expect(desktopAPI).not.toHaveProperty("attachments")
  expect(Object.values(IpcChannels)).not.toContain("attachment:open")
  expect(Object.values(IpcChannels)).not.toContain("attachment:save-as")
  expect(Object.values(IpcChannels)).not.toContain("attachment:storage-scan")
  expect(Object.values(IpcChannels)).not.toContain("attachment:read-preview")
  expect(Object.values(IpcEvents)).not.toContain("attachment:upload-event")
})

describe("desktop note preload bridge", () => {
  it("reads and conditionally saves organization through fixed channels", async () => {
    const snapshot = {
      organization: { version: 1 as const, folders: {}, desktop: [], folderItems: {} },
      etag: "e1",
      readOnly: false,
    }
    electron.invoke.mockResolvedValueOnce(snapshot)
    await expect(desktopAPI.notes.organization()).resolves.toEqual(snapshot)
    const input = { organization: snapshot.organization, expectedEtag: "e1" }
    await desktopAPI.notes.saveOrganization(input)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteOrganizationGet)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteOrganizationSave, input)
  })
  it("opens the notes directory without accepting a renderer-supplied path", async () => {
    await desktopAPI.notes.openDirectory()
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteOpenDirectory)
  })
  it("forwards global note operations through fixed IPC channels", async () => {
    const notes = Reflect.get(desktopAPI, "notes") as
      | {
          list(): Promise<unknown>
          create(input: { content: string }): Promise<unknown>
          update(id: string, input: { content: string; expectedRevision: number }): Promise<unknown>
          remove(id: string): Promise<unknown>
        }
      | undefined
    expect(notes).toBeDefined()

    await notes!.list()
    await notes!.create({ content: "idea" })
    await notes!.update("n1", { content: "changed", expectedRevision: 1 })
    await notes!.remove("n1")

    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteList)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteCreate, { content: "idea" })
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteUpdate, "n1", {
      content: "changed",
      expectedRevision: 1,
    })
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.noteRemove, "n1")
  })
})

describe("desktop window preload bridge", () => {
  it("转发权威材质状态并移除订阅", () => {
    const listener = vi.fn()
    const release = desktopAPI.window.onMaterialChanged(listener)
    const wrapped = electron.on.mock.calls.find(
      ([channel]) => channel === IpcEvents.windowMaterialChanged
    )?.[1]
    const state = {
      preference: "glass",
      active: "opaque",
      shell: "solid",
      unavailableReason: "unsupported-system",
    }
    wrapped({}, state)
    expect(listener).toHaveBeenCalledWith(state)
    release()
    expect(electron.removeListener).toHaveBeenCalledWith(IpcEvents.windowMaterialChanged, wrapped)
  })
  it("opens an address in the system browser through the window IPC channel", async () => {
    await desktopAPI.window.openExternal("file:///D:/demo/index.html")

    expect(electron.invoke).toHaveBeenCalledWith(
      IpcChannels.windowOpenExternal,
      "file:///D:/demo/index.html"
    )
  })

  it("exposes the argv material snapshot and routes the material commands", async () => {
    // vitest 进程的 argv 不含主进程注入的四个前缀参数，因此快照必须是 null（宠物窗口走同一条路径）。
    expect(desktopAPI.window.material).toBeNull()

    await desktopAPI.window.getMaterial()
    await desktopAPI.window.setMaterial("opaque")

    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.windowGetMaterial)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.windowSetMaterial, "opaque")
  })

  it("forwards the native theme preference including system mode", async () => {
    for (const source of ["dark", "light", "system"] as const) {
      await desktopAPI.window.setThemeSource(source)
      expect(electron.invoke).toHaveBeenLastCalledWith(IpcChannels.windowSetThemeSource, source)
    }
  })
})

describe("desktop updater preload bridge", () => {
  it("exposes narrow update commands through their IPC channels", async () => {
    await desktopAPI.updates.getState()
    await desktopAPI.updates.download()
    await desktopAPI.updates.install()

    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.updateGetState)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.updateDownload)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.updateInstall)
  })

  it("subscribes and unsubscribes the narrow update state event", () => {
    const listener = vi.fn()
    const unsubscribe = desktopAPI.updates.onStateChanged(listener)

    expect(electron.on).toHaveBeenCalledWith(IpcEvents.updateStateChanged, expect.any(Function))
    unsubscribe()
    expect(electron.removeListener).toHaveBeenCalledWith(
      IpcEvents.updateStateChanged,
      expect.any(Function)
    )
  })
})

describe("desktop daemon autostart preload bridge", () => {
  it("exposes only fixed daemon autostart operations", async () => {
    await desktopAPI.daemonAutoStart.snapshot()
    await desktopAPI.daemonAutoStart.enable()
    await desktopAPI.daemonAutoStart.disable()
    await desktopAPI.daemonAutoStart.dismissOnboarding()

    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.daemonAutoStartSnapshot)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.daemonAutoStartEnable)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.daemonAutoStartDisable)
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.daemonAutoStartDismissOnboarding)
  })
})


it("reports host availability as a boolean for chat", async () => {
  electron.invoke.mockResolvedValueOnce("disabled").mockResolvedValueOnce("ready")
  await expect(desktopAPI.computer.isAvailable()).resolves.toBe(false)
  await expect(desktopAPI.computer.isAvailable()).resolves.toBe(true)
})
