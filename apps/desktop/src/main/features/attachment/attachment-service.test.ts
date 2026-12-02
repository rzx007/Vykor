import { describe, expect, it, vi } from "vitest"
import type { AttachmentStorageGcResult, AttachmentStorageRepairResult, AttachmentStorageReport } from "../../../shared/attachment-types"
import { createService } from "./__test__/attachment-test-fixtures"
describe("DesktopAttachmentService", () => {
  it("delegates storage scan, repair, and gc to the remote client", async () => {
    const report: AttachmentStorageReport = {
      summary: {
        assets: { importing: 0, ready: 1, failed: 0, deleted: 0 },
        uniqueBlobs: 1,
        physicalBytes: 4,
        logicalBytes: 4,
        deduplicatedBytes: 0,
        activeLeases: 0,
        expiredLeases: 0,
        reclaimableBytes: 0,
      },
      issues: [],
    }
    const repaired: AttachmentStorageRepairResult = {
      expiredLeases: 0,
      deletedOrphanBlobs: 0,
      releasedBytes: 0,
    }
    const collected: AttachmentStorageGcResult = {
      scannedAssets: 0,
      expiredLeases: 0,
      deletedAssets: 0,
      deletedBlobs: 0,
      releasedBytes: 0,
      skipped: {
        notDeleted: 0,
        gracePeriod: 0,
        missingHash: 0,
        referenced: 0,
        activeLease: 0,
        sharedBlob: 0,
      },
      errors: [],
    }
    const scanStorage = vi.fn(async () => report)
    const repairStorage = vi.fn(async () => repaired)
    const gcStorage = vi.fn(async () => collected)
    const service = createService({ getStorageClient: async () => ({ scanStorage, repairStorage, gcStorage }) })

    await expect(service.scanStorage()).resolves.toEqual(report)
    await expect(service.repairStorage()).resolves.toEqual(repaired)
    await expect(service.gcStorage()).resolves.toEqual(collected)
    expect(scanStorage).toHaveBeenCalledTimes(1)
    expect(repairStorage).toHaveBeenCalledTimes(1)
    expect(gcStorage).toHaveBeenCalledTimes(1)
  })
})
