import type { AttachmentAssetRecord } from "@rzx/client"
import type { AttachmentStorageResource } from "./attachment-storage-resource"

export interface AttachmentReadAccess {
  signal: AbortSignal
  get(id: string): Promise<AttachmentAssetRecord>
  download(id: string): Promise<Response>
}
export type AttachmentStorageClient = Pick<AttachmentStorageResource, "scanStorage" | "repairStorage" | "gcStorage">
export interface AttachmentFileSystem {
  mkdtemp(prefix: string): Promise<string>
  writeFile(path: string, bytes: Uint8Array): Promise<void>
  rm(path: string, options: { recursive: true; force: true }): Promise<void>
}
export class DesktopAttachmentServiceError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message)
    this.name = "DesktopAttachmentServiceError"
  }
}
export function serviceError(code: string): DesktopAttachmentServiceError {
  const messages: Record<string, string> = {
    attachment_open_unavailable: "当前环境不能打开附件。",
    attachment_open_failed: "附件打开失败。",
    attachment_save_unavailable: "当前环境不能保存附件。",
    attachment_preview_too_large: "附件大小超过当前限制。",
  }
  return new DesktopAttachmentServiceError(code, messages[code] ?? "附件操作失败。")
}
export function safeDisplayName(value: string): string {
  const printable = [...value].map(character => character.charCodeAt(0) < 32 ? "_" : character).join("")
  return printable.replace(/[<>:"/\\|?*]/g, "_").trim() || "attachment"
}
