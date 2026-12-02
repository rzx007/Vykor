import { expect, it } from "vitest"
import { authorizeDesktopIpc, mainDocumentOrigin } from "../trusted-sender"
import { IpcChannels } from "@shared/ipc-channels"

it.each([
  { origin: "http://localhost:5173", dev: true, entry: "/" },
  { origin: "vykor-desktop://app", dev: false, entry: "/index.html" },
])("only admits the actual main frame at $origin", ({ origin, dev, entry }) => {
  const mainFrame = { url: origin + entry + "#/" }
  const main = { mainFrame }
  const petFrame = { url: origin + entry + "#/pet" }
  const pet = { mainFrame: petFrame }
  const ctx = {
    paths: { rendererUrl: dev ? origin + entry : undefined },
    windowManager: { getMain: () => ({ webContents: main }), get: () => ({ webContents: pet }) },
  } as never
  const trusted = { sender: main, senderFrame: mainFrame } as never
  expect(mainDocumentOrigin(ctx, trusted)).toBe(origin)
  expect(() => authorizeDesktopIpc(ctx, IpcChannels.sessionReadAccess, trusted)).not.toThrow()
  expect(() => authorizeDesktopIpc(ctx, IpcChannels.schedulePendingRuns, trusted)).not.toThrow()
  for (const event of [
    { sender: pet, senderFrame: petFrame },
    { sender: main, senderFrame: { ...mainFrame } },
    { sender: { mainFrame }, senderFrame: mainFrame },
    { sender: main, senderFrame: null },
  ]) {
    expect(mainDocumentOrigin(ctx, event as never)).toBeUndefined()
    expect(() => authorizeDesktopIpc(ctx, IpcChannels.sessionReadAccess, event as never)).toThrow()
    expect(() => authorizeDesktopIpc(ctx, IpcChannels.schedulePendingRuns, event as never)).toThrow()
  }
  for (const forged of ["vykor-plugin-app://app/frame", "vykor-preview://app/index.html", origin + "/assets/preview.html"]) {
    mainFrame.url = forged
    expect(mainDocumentOrigin(ctx, trusted)).toBeUndefined()
    expect(() => authorizeDesktopIpc(ctx, IpcChannels.sessionReadAccess, trusted)).toThrow()
    expect(() => authorizeDesktopIpc(ctx, IpcChannels.schedulePendingRuns, trusted)).toThrow()
  }
})
