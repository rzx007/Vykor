import { app, shell, type IpcMainInvokeEvent } from "electron"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { AttachmentAssetRecord } from "@rzx/client"
import type { DesktopAttachmentAssetInput } from "../../../shared/attachment-types"
import type { AppContext } from "../../core/app-context"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { desktopSessionService } from "../session/session-service"

type AttachmentOpenAccess = {
  asset: AttachmentAssetRecord
  signal: AbortSignal
  maxBytesPerFile: number
  download(): Promise<Response>
  verify(): Promise<void>
}

export class WorkspaceAttachmentOpener {
  private readonly temporaryDirectories = new Set<string>()

  constructor(
    private readonly temporaryRoot: string,
    private readonly openPath: (path: string) => Promise<string>
  ) {}

  async open({
    asset,
    signal,
    maxBytesPerFile,
    download,
    verify,
  }: AttachmentOpenAccess): Promise<void> {
    signal.throwIfAborted()
    if (
      asset.status !== "ready" ||
      typeof asset.sizeBytes !== "number" ||
      !Number.isSafeInteger(asset.sizeBytes) ||
      asset.sizeBytes < 0 ||
      asset.sizeBytes > maxBytesPerFile
    )
      throw new Error("附件尚未就绪或超过当前大小限制。")
    const bytes = await readVerifiedBytes(await download(), asset.sizeBytes, signal)
    signal.throwIfAborted()
    const directory = await mkdtemp(join(this.temporaryRoot, "vykor-attachment-"))
    this.temporaryDirectories.add(directory)
    try {
      signal.throwIfAborted()
      const path = join(directory, safeDisplayName(asset.displayName))
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 })
      signal.throwIfAborted()
      await verify()
      signal.throwIfAborted()
      if (await this.openPath(path)) throw new Error("附件打开失败。")
      setTimeout(() => void this.cleanup(directory).catch(() => undefined), 60 * 60_000).unref()
    } catch (cause) {
      await this.cleanup(directory).catch(() => undefined)
      throw new Error("附件打开失败。", { cause })
    }
  }

  async cleanupTemporaryFiles(): Promise<void> {
    await Promise.all([...this.temporaryDirectories].map((directory) => this.cleanup(directory)))
  }

  private async cleanup(directory: string): Promise<void> {
    if (!this.temporaryDirectories.has(directory)) return
    await rm(directory, { recursive: true, force: true })
    this.temporaryDirectories.delete(directory)
  }
}

function safeDisplayName(value: string): string {
  const printable = [...value]
    .map((character) => (character.charCodeAt(0) < 32 ? "_" : character))
    .join("")
  const name = printable
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/, "")
  if (!name || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))
    return "attachment" + (name ? "-" + name : "")
  return name
}

async function readVerifiedBytes(
  response: Response,
  size: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  const length = response.headers.get("content-length")
  if (!response.ok || (length !== null && (!/^\d+$/.test(length) || Number(length) !== size))) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("附件内容与记录不符。")
  }
  if (!response.body) {
    if (size === 0) return new Uint8Array()
    throw new Error("附件内容不完整。")
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(size)
  let written = 0
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (written + value.byteLength > size) throw new Error("附件内容与记录不符。")
      bytes.set(value, written)
      written += value.byteLength
    }
    if (written !== size) throw new Error("附件内容不完整。")
    return bytes
  } finally {
    cancel()
    reader.releaseLock()
    signal.removeEventListener("abort", cancel)
  }
}

let opener: WorkspaceAttachmentOpener | undefined

export async function openWorkspaceAttachment(
  ctx: AppContext,
  event: IpcMainInvokeEvent,
  { assetId, sessionId, agent, sideChatParentId }: DesktopAttachmentAssetInput
): Promise<void> {
  const owner = event.sender.id
  const { bindings } = desktopSessionService
  const primary = bindings.primarySession(owner)
  if (!sessionId && (agent || sideChatParentId)) throw new Error("附件所属会话已失效。")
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
  const { attachments, protocol } = grant.scopedClient
  const target = { assetID: assetId, sessionID: sessionId, agent }
  const asset = await attachments.getScoped(target, { signal })
  if (asset.id !== assetId) throw new Error("附件来源无效。")
  const { attachments: transfer } = await protocol.capabilities({ signal })
  signal.throwIfAborted()
  if (!transfer) throw new Error("后台未提供附件大小限制。")
  if (!opener) {
    const native = new WorkspaceAttachmentOpener(app.getPath("temp"), (path) =>
      shell.openPath(path)
    )
    app.once("before-quit", () => void native.cleanupTemporaryFiles().catch(() => undefined))
    opener = native
  }
  await opener.open({
    signal,
    asset,
    maxBytesPerFile: transfer.limits.maxBytesPerFile,
    download: () => attachments.downloadScoped(target, { signal }),
    verify: async () => {
      const current = await attachments.getScoped(target, { signal })
      if (
        current.id !== asset.id ||
        current.status !== "ready" ||
        current.sizeBytes !== asset.sizeBytes ||
        current.sha256 !== asset.sha256
      )
        throw new Error("附件已失效。")
    },
  })
}
