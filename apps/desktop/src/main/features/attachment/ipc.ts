import { app, dialog, shell, type IpcMainInvokeEvent } from "electron"
import { VykorApiError } from "@rzx/client"
import type { DesktopAttachmentAssetInput } from "../../../shared/attachment-types"
import { IpcChannels } from "../../../shared/ipc-channels"
import type { IpcContribution } from "../../core/ipc/types"
import type { AppContext } from "../../core/app-context"
import { desktopSessionService } from "../session/session-service"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { AttachmentStorageResource } from "./attachment-storage-resource"
import { createAttachmentService, type DesktopAttachmentService } from "./attachment-service"
import type { AttachmentReadAccess } from "./attachment-support"

export type AttachmentIpcService = Pick<
  DesktopAttachmentService,
  "openAttachment" | "saveAs" | "scanStorage" | "repairStorage" | "gcStorage"
>
interface AttachmentIpcDependencies {
  getService(): Promise<AttachmentIpcService>
  readAccess(
    ctx: AppContext,
    event: IpcMainInvokeEvent,
    input: DesktopAttachmentAssetInput
  ): Promise<AttachmentReadAccess>
}

export function createAttachmentIpcContribution(
  dependencies: AttachmentIpcDependencies
): IpcContribution {
  return {
    id: "attachment",
    register(ctx) {
      const native = async (
        event: IpcMainInvokeEvent,
        value: unknown,
        method: "openAttachment" | "saveAs"
      ) => {
        const input = value as DesktopAttachmentAssetInput
        const access = await dependencies.readAccess(ctx, event, input)
        access.signal.throwIfAborted()
        const service = await dependencies.getService()
        access.signal.throwIfAborted()
        return service[method](input.assetId, access)
      }
      return [
        {
          channel: IpcChannels.attachmentOpen,
          handler: (event, input) => native(event, input, "openAttachment"),
        },
        {
          channel: IpcChannels.attachmentSaveAs,
          handler: (event, input) => native(event, input, "saveAs"),
        },
        {
          channel: IpcChannels.attachmentStorageScan,
          handler: async () => (await dependencies.getService()).scanStorage(),
        },
        {
          channel: IpcChannels.attachmentStorageRepair,
          handler: async () => (await dependencies.getService()).repairStorage(),
        },
        {
          channel: IpcChannels.attachmentStorageGc,
          handler: async () => (await dependencies.getService()).gcStorage(),
        },
      ]
    },
  }
}

let defaultServicePromise: Promise<DesktopAttachmentService> | undefined
async function getDefaultService(): Promise<DesktopAttachmentService> {
  defaultServicePromise ??= (async () => {
    const capabilities = await (await desktopSessionService.agentClient()).protocol.capabilities()
    const service = createAttachmentService({
      maxBytesPerFile: capabilities.attachments?.limits.maxBytesPerFile ?? 100 * 1024 * 1024,
      getStorageClient: async () =>
        new AttachmentStorageResource(await desktopSessionService.daemonTransport()),
      temporaryRoot: app.getPath("temp"),
      openPath: (path) => shell.openPath(path),
      chooseSavePath: async (displayName) => {
        const result = await dialog.showSaveDialog({ defaultPath: displayName })
        return result.canceled ? null : (result.filePath ?? null)
      },
    })
    app.once("before-quit", () => void service.cleanupTemporaryFiles())
    return service
  })()
  return defaultServicePromise
}

export const attachmentIpcContribution = createAttachmentIpcContribution({
  getService: getDefaultService,
  async readAccess(ctx, event, { assetId, sessionId, agent, sideChatParentId }) {
    const owner = event.sender.id
    const { bindings } = desktopSessionService
    const primary = bindings.primarySession(owner)
    const sessionToken =
      sessionId && bindings.getOwnerSessionToken(owner, sideChatParentId ?? sessionId)
    if (
      sessionId &&
      (!primary ||
        !sessionToken ||
        (sideChatParentId && (agent || primary.sessionId !== sideChatParentId)) ||
        (agent && primary.sessionId !== agent.parentSessionID))
    )
      throw new Error("附件所属会话已失效。")
    const grant = await desktopRendererSessionAccess(ctx)(event)
    const signal = AbortSignal.any([
      grant.signal,
      ...(primary ? [primary.signal] : []),
      ...(sessionToken ? [sessionToken] : []),
    ])
    if (sideChatParentId && sessionId) {
      const target = await grant.scopedClient.session.temporaryStatus(
        { sessionID: sessionId, parentSessionID: sideChatParentId },
        { signal }
      )
      if (target.status !== "created" || target.session.parentId !== sideChatParentId)
        throw new Error("附件所属会话已失效。")
    }
    const { attachments } = grant.scopedClient
    let target = { assetID: assetId, sessionID: sessionId ?? primary?.sessionId, agent }
    let asset
    try {
      asset = await attachments.getScoped(target, { signal })
    } catch (error) {
      if (
        !target.sessionID ||
        sessionId ||
        !(error instanceof VykorApiError && error.status === 404)
      )
        throw error
      target = { assetID: assetId, sessionID: undefined, agent: undefined }
      asset = await attachments.getScoped(target, { signal })
    }
    signal.throwIfAborted()
    return {
      signal,
      get: async () => {
        signal.throwIfAborted()
        return asset
      },
      download: () => attachments.downloadScoped(target, { signal }),
    }
  },
})
