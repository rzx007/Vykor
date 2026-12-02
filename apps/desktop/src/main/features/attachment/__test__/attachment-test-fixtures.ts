import type { AttachmentAssetRecord } from "@rzx/client"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import { createAttachmentService, type AttachmentServiceDependencies } from "../attachment-service"
import type { AttachmentReadAccess } from "../attachment-support"

const directories: string[] = []
export async function cleanupTemporaryDirectories() {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
}
export async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "vykor-native-attachment-"))
  directories.push(directory)
  return directory
}
export function readyAsset(id: string, displayName = "report.txt", sizeBytes = 4): AttachmentAssetRecord {
  return { id, displayName, declaredMediaType: "text/plain", mediaType: "text/plain", sizeBytes,
    status: "ready", createdAt: 1, updatedAt: 1 }
}
export function createService(overrides: Partial<AttachmentServiceDependencies> = {}) {
  return createAttachmentService({ maxBytesPerFile: 2_000_000, getStorageClient: async () => ({
    scanStorage: vi.fn(), repairStorage: vi.fn(), gcStorage: vi.fn(),
  }), ...overrides })
}
export function readAccess(overrides: Partial<AttachmentReadAccess> = {}): AttachmentReadAccess {
  return { signal: new AbortController().signal, get: async id => readyAsset(id),
    download: async () => new Response("data"), ...overrides }
}
