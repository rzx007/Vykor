import {
  app,
  BrowserWindow,
  dialog,
  shell,
  webContents,
  type OpenDialogOptions,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron"
import { VykorApiError } from "@rzx/client"

import type {
  CancelDesktopAttachmentUploadInput,
  DesktopAttachmentAssetInput,
  DesktopAttachmentCandidate,
  DesktopAttachmentPreview,
  DesktopAttachmentUploadEvent,
  DiscardDesktopAttachmentDraftInput,
  RetryDesktopAttachmentUploadInput,
  StartDesktopAttachmentUploadInput,
  UploadDesktopAttachmentMemoryInput,
} from "../../../shared/attachment-types"
import type {
  AttachmentStorageGcResult,
  AttachmentStorageRepairResult,
  AttachmentStorageReport,
} from "../../../shared/attachment-types"
import { IpcChannels, IpcEvents } from "../../../shared/ipc-channels"
import type { AttachmentDocumentPreview } from "../../../shared/document-preview"
import type { IpcContribution } from "../../core/ipc/types"
import type { AppContext } from "../../core/app-context"
import { desktopSessionService } from "../session/session-service"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { AttachmentStorageResource } from "./attachment-storage-resource"
import { createAttachmentService } from "./attachment-service"
import type { UploadDraft } from "./attachment-upload-service"
import type { AttachmentReadAccess } from "./attachment-support"

export interface AttachmentIpcService {
  stagePaths(ownerId: number, paths: readonly string[]): Promise<DesktopAttachmentCandidate[]>
  uploadMemory(
    ownerId: number,
    input: {
      draftId: string
      taskId: string
      bytes: Uint8Array
      displayName: string
      mediaType: string
    },
    uploadDraft?: UploadDraft
  ): Promise<{ taskId: string }>
  startUpload(
    ownerId: number,
    input: StartDesktopAttachmentUploadInput,
    uploadDraft?: UploadDraft
  ): Promise<{ taskId: string }>
  cancelUpload(ownerId: number, taskId: string): Promise<void>
  retryUpload(
    ownerId: number,
    input: RetryDesktopAttachmentUploadInput,
    uploadDraft?: UploadDraft
  ): Promise<{ taskId: string }>
  discardDraft(ownerId: number, draftId: string): Promise<void>
  deleteUnreferenced(assetId: string): Promise<{ deleted: boolean; inUse: boolean }>
  readPreview(assetId: string, access?: AttachmentReadAccess): Promise<DesktopAttachmentPreview>
  readDocumentPreview(assetId: string, access?: AttachmentReadAccess): Promise<AttachmentDocumentPreview>
  openAttachment(assetId: string, access?: AttachmentReadAccess): Promise<void>
  saveAs(assetId: string, access?: AttachmentReadAccess): Promise<{ saved: boolean }>
  scanStorage(): Promise<AttachmentStorageReport>
  repairStorage(): Promise<AttachmentStorageRepairResult>
  gcStorage(): Promise<AttachmentStorageGcResult>
  disposeOwner(ownerId: number): Promise<void>
}

interface AttachmentIpcDependencies {
  getService(): Promise<AttachmentIpcService>
  pickPaths(sender: WebContents, kind: "files" | "images"): Promise<string[]>
  draftUpload?(ctx: AppContext, event: IpcMainInvokeEvent): Promise<UploadDraft>
  readAccess?(ctx: AppContext, event: IpcMainInvokeEvent, input: DesktopAttachmentAssetInput): Promise<AttachmentReadAccess>
  discardAsset?(ctx: AppContext, event: IpcMainInvokeEvent, assetId: string): Promise<{ deleted: boolean; inUse: boolean }>
}

interface EventTarget {
  isDestroyed(): boolean
  send(channel: string, event: DesktopAttachmentUploadEvent): void
}

export function createAttachmentEventEmitter(
  fromId: (ownerId: number) => EventTarget | undefined
): (ownerId: number, event: DesktopAttachmentUploadEvent) => void {
  return (ownerId, event) => {
    const target = fromId(ownerId)
    if (!target || target.isDestroyed()) return
    target.send(IpcEvents.attachmentUploadEvent, event)
  }
}

export function createAttachmentIpcContribution(
  dependencies: AttachmentIpcDependencies
): IpcContribution {
  const initializedOwners = new WeakSet<object>()

  const serviceFor = async (sender: WebContents): Promise<AttachmentIpcService> => {
    const service = await dependencies.getService()
    if (!initializedOwners.has(sender)) {
      initializedOwners.add(sender)
      sender.once("destroyed", () => void service.disposeOwner(sender.id))
    }
    return service
  }

  return {
    id: "attachment",
    register(ctx) {
      const read = async (event: IpcMainInvokeEvent, value: unknown,
        method: "readPreview" | "readDocumentPreview" | "openAttachment" | "saveAs") => {
        const input = value as DesktopAttachmentAssetInput
        const access = await dependencies.readAccess?.(ctx, event, input)
        const service = await serviceFor(event.sender)
        return service[method](input.assetId, ...(access ? [access] : []))
      }
      return [
        {
          channel: IpcChannels.attachmentPickFiles,
          handler: async (event) => {
            const service = await serviceFor(event.sender)
            return await service.stagePaths(
              event.sender.id,
              await dependencies.pickPaths(event.sender, "files")
            )
          },
        },
        {
          channel: IpcChannels.attachmentPickImages,
          handler: async (event) => {
            const service = await serviceFor(event.sender)
            return await service.stagePaths(
              event.sender.id,
              await dependencies.pickPaths(event.sender, "images")
            )
          },
        },
        {
          channel: IpcChannels.attachmentStageDropped,
          handler: async (event, paths) => {
            const service = await serviceFor(event.sender)
            return await service.stagePaths(event.sender.id, stringArray(paths))
          },
        },
        {
          channel: IpcChannels.attachmentUploadMemory,
          handler: async (event, value) => {
            const draft = await dependencies.draftUpload?.(ctx, event)
            const service = await serviceFor(event.sender)
            const input = value as UploadDesktopAttachmentMemoryInput
            return await service.uploadMemory(event.sender.id, {
              draftId: input.draftId,
              taskId: input.taskId,
              bytes: new Uint8Array(input.bytes),
              displayName: input.displayName,
              mediaType: input.mediaType,
            }, ...(draft ? [draft] : []))
          },
        },
        {
          channel: IpcChannels.attachmentStartUpload,
          handler: async (event, input) => {
            const draft = await dependencies.draftUpload?.(ctx, event)
            const service = await serviceFor(event.sender)
            return await service.startUpload(
              event.sender.id,
              input as StartDesktopAttachmentUploadInput,
              ...(draft ? [draft] : [])
            )
          },
        },
        {
          channel: IpcChannels.attachmentCancelUpload,
          handler: async (event, value) => {
            const service = await serviceFor(event.sender)
            const input = value as CancelDesktopAttachmentUploadInput
            await service.cancelUpload(event.sender.id, input.taskId)
          },
        },
        {
          channel: IpcChannels.attachmentRetryUpload,
          handler: async (event, value) => {
            const draft = await dependencies.draftUpload?.(ctx, event)
            const service = await serviceFor(event.sender)
            return await service.retryUpload(
              event.sender.id,
              value as RetryDesktopAttachmentUploadInput,
              ...(draft ? [draft] : [])
            )
          },
        },
        {
          channel: IpcChannels.attachmentDiscardDraft,
          handler: async (event, value) => {
            const service = await serviceFor(event.sender)
            await service.discardDraft(
              event.sender.id,
              (value as DiscardDesktopAttachmentDraftInput).draftId
            )
          },
        },
        {
          channel: IpcChannels.attachmentDeleteUnreferenced,
          handler: async (event, value) => {
            const { assetId } = value as DesktopAttachmentAssetInput
            if (dependencies.discardAsset) return dependencies.discardAsset(ctx, event, assetId)
            const service = await serviceFor(event.sender)
            return await service.deleteUnreferenced(assetId)
          },
        },
        {
          channel: IpcChannels.attachmentReadPreview,
          handler: (event, value) => read(event, value, "readPreview"),
        },
        {
          channel: IpcChannels.attachmentReadDocumentPreview,
          handler: (event, value) => read(event, value, "readDocumentPreview"),
        },
        {
          channel: IpcChannels.attachmentOpen,
          handler: (event, value) => read(event, value, "openAttachment"),
        },
        {
          channel: IpcChannels.attachmentSaveAs,
          handler: (event, value) => read(event, value, "saveAs"),
        },
        {
          channel: IpcChannels.attachmentStorageScan,
          handler: async (event) => await (await serviceFor(event.sender)).scanStorage(),
        },
        {
          channel: IpcChannels.attachmentStorageRepair,
          handler: async (event) => await (await serviceFor(event.sender)).repairStorage(),
        },
        {
          channel: IpcChannels.attachmentStorageGc,
          handler: async (event) => await (await serviceFor(event.sender)).gcStorage(),
        },
      ]
    },
  }
}

let defaultServicePromise: Promise<AttachmentIpcService> | null = null

const defaultEventEmitter = createAttachmentEventEmitter((ownerId) => {
  const target = webContents.fromId(ownerId)
  return target ?? undefined
})

async function getDefaultService(): Promise<AttachmentIpcService> {
  defaultServicePromise ??= createDefaultService()
  return await defaultServicePromise
}

async function createDefaultService(): Promise<AttachmentIpcService> {
  const client = await desktopSessionService.agentClient()
  const capabilities = await client.protocol.capabilities()
  const maxBytesPerFile = capabilities.attachments?.limits.maxBytesPerFile ?? 100 * 1024 * 1024
  const service = createAttachmentService({
    sourceTokenTtlMs: 5 * 60 * 1_000,
    maxBytesPerFile,
    getClient: () => desktopSessionService.agentClient(),
    getStorageClient: async () => new AttachmentStorageResource(await desktopSessionService.daemonTransport()),
    emit: defaultEventEmitter,
    temporaryRoot: app.getPath("temp"),
    openPath: (path) => shell.openPath(path),
    chooseSavePath: async (displayName) => {
      const result = await dialog.showSaveDialog({ defaultPath: displayName })
      return result.canceled ? null : (result.filePath ?? null)
    },
  })
  app.once("before-quit", () => void service.cleanupTemporaryFiles())
  return service
}

async function pickPaths(sender: WebContents, kind: "files" | "images"): Promise<string[]> {
  const owner = BrowserWindow.fromWebContents(sender) ?? undefined
  const options: OpenDialogOptions = {
    title: kind === "images" ? "添加图片" : "添加文件",
    properties: ["openFile", "multiSelections"],
    ...(kind === "images"
      ? {
          filters: [
            {
              name: "图片",
              extensions: ["avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"],
            },
          ],
        }
      : {}),
  }
  const result = owner
    ? await dialog.showOpenDialog(owner, options)
    : await dialog.showOpenDialog(options)
  return result.canceled ? [] : result.filePaths
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return []
  return value
}

export const attachmentIpcContribution = createAttachmentIpcContribution({
  getService: getDefaultService,
  pickPaths,
  async draftUpload(ctx, event) {
    const grant = await desktopRendererSessionAccess(ctx)(event)
    return (draftID, { signal, ...input }) => grant.scopedClient.attachments.uploadDraft({ draftID, ...input }, {
      signal: signal ? AbortSignal.any([grant.signal, signal]) : grant.signal,
    })
  },
  async readAccess(ctx, event, { assetId, sessionId, agent, sideChatParentId }) {
    const owner = event.sender.id
    const { bindings } = desktopSessionService
    const primary = bindings.primarySession(owner)
    const sessionToken = sessionId && bindings.getOwnerSessionToken(owner, sideChatParentId ?? sessionId)
    if (sessionId && (!primary || !sessionToken ||
      (sideChatParentId && (agent || primary.sessionId !== sideChatParentId)) ||
      (agent && primary.sessionId !== agent.parentSessionID))) throw new Error("附件所属会话已失效。")
    const grant = await desktopRendererSessionAccess(ctx)(event)
    const signal = AbortSignal.any([grant.signal, ...(primary ? [primary.signal] : []), ...(sessionToken ? [sessionToken] : [])])
    if (sideChatParentId && sessionId) {
      const libraryID = await grant.scopedClient.session.library({ signal })
      const target = await grant.scopedClient.session.temporaryStatus({ sessionID: sessionId, libraryID,
        parentSessionID: sideChatParentId }, { signal })
      if (target.status !== "created" || target.session.parentId !== sideChatParentId)
        throw new Error("附件所属会话已失效。")
    }
    const { attachments } = grant.scopedClient
    let target = { assetID: assetId, sessionID: sessionId ?? primary?.sessionId, agent }
    let asset
    try {
      asset = await attachments.getScoped(target, { signal })
    } catch (error) {
      if (!target.sessionID || sessionId || !(error instanceof VykorApiError && error.status === 404)) throw error
      target = { assetID: assetId, sessionID: undefined, agent: undefined }
      asset = await attachments.getScoped(target, { signal })
    }
    signal.throwIfAborted()
    return { signal, get: async () => { signal.throwIfAborted(); return asset },
      download: () => attachments.downloadScoped(target, { signal }) }
  },
  async discardAsset(ctx, event, assetID) {
    const { scopedClient, signal } = await desktopRendererSessionAccess(ctx)(event)
    try {
      await scopedClient.attachments.discardDraft({ assetID }, { signal })
      return { deleted: true, inUse: false }
    } catch (error) {
      if (error instanceof VykorApiError && error.status === 409) return { deleted: false, inUse: true }
      throw error
    }
  },
})
