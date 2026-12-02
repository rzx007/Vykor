import type { AttachmentAssetRecord } from "./records.js";

export type AttachmentIntegrityIssueCode =
  | "missing_blob"
  | "size_mismatch"
  | "orphan_blob"
  | "stale_lease"
  | "deleted_asset_retained";

export interface AttachmentIntegrityIssue {
  code: AttachmentIntegrityIssueCode;
  severity: "warning" | "error";
  assetId?: string;
  sha256?: string;
  expectedSizeBytes?: number;
  actualSizeBytes?: number;
  collectible?: boolean;
}

export interface AttachmentIntegrityReport {
  summary: {
    assets: Record<AttachmentAssetRecord["status"], number>;
    uniqueBlobs: number;
    physicalBytes: number;
    logicalBytes: number;
    deduplicatedBytes: number;
    activeLeases: number;
    expiredLeases: number;
    reclaimableBytes: number;
  };
  issues: AttachmentIntegrityIssue[];
  latestGcAudit?: {
    id: string;
    policy: string;
    result: unknown;
    createdAt: number;
  };
}

export interface AttachmentGcResult {
  scannedAssets: number;
  expiredLeases: number;
  deletedAssets: number;
  deletedBlobs: number;
  releasedBytes: number;
  skipped: {
    notDeleted: number;
    gracePeriod: number;
    missingHash: number;
    referenced: number;
    activeLease: number;
    sharedBlob: number;
  };
  errors: Array<{ assetId: string; code: "blob_delete_failed" }>;
}

export interface AttachmentStorageRepairResult {
  expiredLeases: number;
  deletedOrphanBlobs: number;
  releasedBytes: number;
}
