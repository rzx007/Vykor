import type { CompactContextSection } from "@vykor/core";
import type { AttachmentAssetRecord, AttachmentRepresentationRecord, SessionInputAttachmentRecord } from "@vykor/domain-contracts/attachments";
import { officeFormat, OFFICE_MEDIA_TYPES } from "@vykor/domain-contracts/attachments";
import { attachmentResourceUri } from "../tools/attachment-uri.js";
import type { SessionMessagePartRecord } from "@vykor/domain-contracts/sessions";
import { allowsGeneratedImageModelAccess, generatedImageReferences } from "../tools/attachment-access.js";

type CatalogReference = Pick<SessionInputAttachmentRecord,
  "assetId" | "displayName" | "mediaType" | "sizeBytes" | "intent"
> & { inputId?: string };

export interface CompactAttachmentAssetQueries {
  getAttachment(
    assetId: string,
    options?: { includeDeleted?: boolean },
  ): AttachmentAssetRecord | undefined;
  listAttachmentRepresentations(
    assetId: string,
  ): AttachmentRepresentationRecord[];
}

export interface CompactAttachmentSectionStore {
  listSessionInputAttachments(sessionId: string): SessionInputAttachmentRecord[];
  listMessageParts?(sessionId: string): SessionMessagePartRecord[];
  attachments: CompactAttachmentAssetQueries;
}

export interface CompactAttachmentSectionOptions {
  maxEntries?: number;
  maxPreviewChars?: number;
  maxContentChars?: number;
}

export function buildCompactAttachmentSection(
  store: CompactAttachmentSectionStore,
  sessionId: string,
  options: CompactAttachmentSectionOptions = {},
): CompactContextSection | undefined {
  const maxEntries = positiveLimit(options.maxEntries, 20);
  const maxPreviewChars = positiveLimit(options.maxPreviewChars, 1_000);
  const maxContentChars = positiveLimit(options.maxContentChars, 12_000);
  const uploaded = store.listSessionInputAttachments(sessionId);
  const references: CatalogReference[] = [
    ...uploaded,
    ...generatedImageReferences(store.listMessageParts?.(sessionId) ?? [], sessionId)
      .filter(reference => !uploaded.some(item => item.assetId === reference.assetId))
      .filter(reference => allowsGeneratedImageModelAccess(store.attachments.getAttachment(reference.assetId), sessionId))
      .map(reference => ({ ...reference, intent: "tool_resource" as const })),
  ];
  if (references.length === 0) return undefined;

  const selected = references.slice(-maxEntries);
  const blocks: string[] = [];
  let included = 0;
  let contentLength = 0;
  for (const reference of selected) {
    const block = formatReference(store, reference, maxPreviewChars);
    const separatorLength = blocks.length === 0 ? 0 : 1;
    if (contentLength + separatorLength + block.length > maxContentChars) break;
    blocks.push(block);
    contentLength += separatorLength + block.length;
    included++;
  }

  const omitted = references.length - included;
  if (omitted > 0) {
    const omittedLine = `- ${omitted} additional attachment references omitted by compaction limits.`;
    const separator = blocks.length > 0 ? "\n" : "";
    const availableChars = maxContentChars - contentLength - separator.length;
    if (availableChars > 0) blocks.push(omittedLine.slice(0, availableChars));
  }

  const content = blocks.join("\n").slice(0, maxContentChars);
  return content
    ? { heading: "Conversation Attachments", content }
    : undefined;
}

function formatReference(
  store: CompactAttachmentSectionStore,
  reference: CatalogReference,
  maxPreviewChars: number,
): string {
  const asset = store.attachments.getAttachment(reference.assetId, { includeDeleted: true });
  const available = asset?.status === "ready";
  const resourceUri = attachmentResourceUri(reference.assetId, reference.displayName);
  const access = !available
    ? "The original attachment is unavailable; do not claim to have read it."
    : reference.mediaType.startsWith("image/")
      ? `Use Read with ${resourceUri} to inspect this image under the current model capabilities. Use ImageToText to inspect this image's visible text only. Use this resource URI in ImageGeneration images when editing; no image contents are known yet.`
      : isReadableText(reference)
        ? `Use Read with ${resourceUri} to inspect the text.`
        : "No supported inspection tool is available; do not claim to have read it.";

  const representation = available
    ? store.attachments.listAttachmentRepresentations(reference.assetId)
      .filter((candidate) =>
        candidate.status === "completed" && typeof candidate.text === "string"
      )
      .sort((left, right) =>
        right.updatedAt - left.updatedAt || right.createdAt - left.createdAt
      )[0]
    : undefined;
  const preview = representation?.text === undefined
    ? ""
    : `\n  representation: kind=${safeValue(representation.kind)} processor=${safeValue(representation.processor)}@${safeValue(representation.processorVersion)} truncated=${representation.text.length > maxPreviewChars}\n  <attachment-preview untrusted=\"true\">\n${representation.text.slice(0, maxPreviewChars)}\n  </attachment-preview>`;

  const save = available ? ` Use SaveAttachment with attachment_uri=${resourceUri} and a workspace file_path to save the original file for local processing; existing files are never overwritten.` : "";
  const source = reference.inputId ? `inputId=${safeValue(reference.inputId)}` : "source=generated";
  return `- assetId=${safeValue(reference.assetId)} ${source} name=${JSON.stringify(reference.displayName)} mediaType=${safeValue(reference.mediaType)} sizeBytes=${reference.sizeBytes} intent=${safeValue(reference.intent)} status=${available ? "available" : "unavailable"}\n  resource: ${resourceUri}\n  access: ${access}${save}${preview}`;
}

function isReadableText(reference: CatalogReference): boolean {
  const format = officeFormat(reference.displayName);
  return reference.mediaType.startsWith("text/") ||
    (format !== undefined && reference.mediaType === OFFICE_MEDIA_TYPES[format]) ||
    reference.intent === "tool_resource" ||
    ["application/json", "application/xml", "application/yaml", "application/toml"]
      .includes(reference.mediaType);
}

function safeValue(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/@+-]/g, "_").slice(0, 256);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}
