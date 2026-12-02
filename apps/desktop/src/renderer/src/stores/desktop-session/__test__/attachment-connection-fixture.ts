import { vi } from "vitest"
import { sidebarQuery, type SidebarConnection } from "../sidebar-query"

export function attachmentConnectionFixture() {
  const abort = new AbortController()
  const uploadDraft = vi.fn(async (input: { draftID: string; displayName: string; mediaType: string; body: Blob }) => ({
    id: "asset-" + input.draftID, displayName: input.displayName, mediaType: input.mediaType,
    sizeBytes: input.body.size, status: "ready", sha256: "a".repeat(64), createdAt: 1, updatedAt: 1,
  }))
  const discardDraft = vi.fn(async () => ({ status: "discarded" }))
  const draftStatus = vi.fn(async () => ({ status: "unknown" }))
  const connection = { signal: abort.signal, attachments: { uploadDraft, discardDraft, draftStatus } } as unknown as SidebarConnection
  vi.spyOn(sidebarQuery, "connection", "get").mockReturnValue(connection)
  return { connection, uploadDraft, discardDraft, draftStatus, abort }
}
