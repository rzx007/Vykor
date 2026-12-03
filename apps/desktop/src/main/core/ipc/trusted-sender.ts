import type { IpcMainInvokeEvent } from "electron"
import { IpcChannels } from "@shared/ipc-channels"
import type { AppContext } from "../app-context"
import { trustedRendererOrigin } from "../services/renderer-origin"

const petChannels = new Set<string>([
  IpcChannels.windowShowMain,
  IpcChannels.windowSetThemeSource,
  IpcChannels.windowGetMaterial,
])

export function desktopDocumentProjectIds(): string[] | undefined {
  return process.env.VYKOR_DESKTOP_SESSION_PROJECTS?.split(",").map(id => id.trim()).filter(Boolean)
}

export function mainDocumentOrigin(ctx: AppContext, event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">): string | undefined {
  const main = ctx.windowManager.getMain()?.webContents
  const frame = event.senderFrame
  if (main && event.sender === main && frame && frame === main.mainFrame)
    return trustedRendererOrigin(ctx.paths, frame.url)
  return undefined
}

export function authorizeDesktopIpc(
  ctx: AppContext,
  channel: string,
  event: IpcMainInvokeEvent
): void {
  if (mainDocumentOrigin(ctx, event)) return
  const pet = ctx.windowManager.get("pet")?.webContents
  const frame = event.senderFrame
  if (
    petChannels.has(channel) &&
    pet &&
    event.sender === pet &&
    frame &&
    frame === pet.mainFrame &&
    trustedRendererOrigin(ctx.paths, frame.url)
  )
    return
  throw new Error("此桌面操作只允许可信主窗口的顶层页面调用。")
}
