export { type AttachmentAssetStatus, type AttachmentIntent, type AttachmentRepresentationStatus, type AttachmentRepresentationKind, type ChatResourceSource, type AttachmentAssetRecord, type SessionInputAttachmentRecord, type AttachmentRepresentationRecord, type AttachmentLimits, parseAttachmentLimits, parseAttachmentAssetRecord, parseChatResourceSource } from "@vykor/domain-contracts/attachments";
export {
  evaluateSafeImagePreview,
  inspectImagePreviewLayout,
  isSafeImagePreviewLayout,
  maxImagePreviewDimension,
  maxImagePreviewFrames,
  maxImagePreviewPixels,
  safeImageMediaTypeFromName,
  validateSafeImageBytes,
  type SafeImageLayout,
  type SafeImageMediaType,
  type SafeImagePreviewDecision,
} from "@vykor/domain-contracts/attachments";

import { parseAttachmentAssetRecord, type AttachmentAssetRecord } from "@vykor/domain-contracts/attachments";

/** Upload state retained only for the lifetime of its original ordinary credential. */
export type AttachmentDraftStatus =
  | { status: "unknown" | "uploading" | "failed" | "discarded" }
  | { status: "ready"; asset: AttachmentAssetRecord };

export function parseAttachmentDraftStatus(value: unknown): AttachmentDraftStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Attachment draft status must be an object");
  const row = value as Record<string, unknown>;
  if (row.status === "ready") {
    const asset = parseAttachmentAssetRecord(row.asset);
    if (asset.status !== "ready") throw new Error("Ready attachment draft must contain a ready asset");
    return { status: "ready", asset };
  }
  if (row.status === "unknown" || row.status === "uploading" || row.status === "failed" || row.status === "discarded")
    return { status: row.status };
  throw new Error("Invalid attachment draft status");
}
