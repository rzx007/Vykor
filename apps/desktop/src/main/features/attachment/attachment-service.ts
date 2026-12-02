import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { AttachmentFileService } from "./attachment-file-service"
import type {
  AttachmentFileSystem,
  AttachmentReadAccess,
  AttachmentStorageClient,
} from "./attachment-support"

export { DesktopAttachmentServiceError } from "./attachment-support"
export type { AttachmentFileSystem } from "./attachment-support"

export interface AttachmentServiceDependencies {
  maxBytesPerFile: number
  getStorageClient(): Promise<AttachmentStorageClient>
  fileSystem?: Partial<AttachmentFileSystem>
  temporaryRoot?: string
  openPath?: (path: string) => Promise<string>
  chooseSavePath?: (displayName: string) => Promise<string | null>
  temporaryFileTtlMs?: number
}

/** Native file effects and explicit instance storage management only. */
export class DesktopAttachmentService {
  private readonly files: AttachmentFileService
  constructor(private readonly dependencies: AttachmentServiceDependencies) {
    this.files = new AttachmentFileService({
      ...dependencies,
      fileSystem: { mkdtemp, rm, writeFile, ...dependencies.fileSystem },
    })
  }
  openAttachment(assetId: string, access: AttachmentReadAccess) {
    return this.files.openAttachment(assetId, access)
  }
  saveAs(assetId: string, access: AttachmentReadAccess) {
    return this.files.saveAs(assetId, access)
  }
  cleanupTemporaryFiles() {
    return this.files.cleanupTemporaryFiles()
  }
  async scanStorage() {
    return (await this.dependencies.getStorageClient()).scanStorage()
  }
  async repairStorage() {
    return (await this.dependencies.getStorageClient()).repairStorage()
  }
  async gcStorage() {
    return (await this.dependencies.getStorageClient()).gcStorage()
  }
}

export function createAttachmentService(
  dependencies: AttachmentServiceDependencies
): DesktopAttachmentService {
  return new DesktopAttachmentService(dependencies)
}
