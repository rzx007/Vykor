import { constants, type BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import {
  inspectImagePreviewLayout, isSafeImagePreviewLayout, safeImageMediaTypeFromName,
  type SafeImageMediaType,
} from "@vykor/domain-contracts/attachments";
import type { SessionMessagePartRecord } from "@vykor/domain-contracts/sessions";
import { isCompleteAbsolutePath, resolveManagedHistoryPath } from "@vykor/host-config/paths";
import { recordValue } from "./transcript-image-metadata.js";

const maxReadImageBytes = 10 * 1024 * 1024;
const mediaTypes: ReadonlySet<string> = new Set<SafeImageMediaType>([
  "image/avif", "image/bmp", "image/gif", "image/jpeg", "image/png", "image/webp",
]);

type ReadImageResult =
  | { ok: true; mediaType: SafeImageMediaType; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; status: 404 | 413 | 415 };

export function readToolImageSource(part: SessionMessagePartRecord) {
  const output = recordValue(part.output);
  if ((part.type !== "tool" && part.type !== "tool_result") || part.toolName !== "Read" || part.status !== "completed" ||
      part.isError || output?.isError || !Array.isArray(output?.content) ||
      (output.executionState !== undefined && output.executionState !== "completed")) return;
  const image = output.content.map(recordValue).find(block => block?.type === "image");
  const source = recordValue(image?.source);
  if (source?.type !== "file" || !isCompleteAbsolutePath(source.path) || typeof source.mediaType !== "string") return;
  const { path, mediaType, sizeBytes } = source;
  if (sizeBytes !== undefined && (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1)) return;
  return { path, mediaType, sizeBytes };
}

export async function readToolImage(part: SessionMessagePartRecord, signal: AbortSignal, dataRoot: string): Promise<ReadImageResult> {
  signal.throwIfAborted();
  const source = readToolImageSource(part);
  if (!source) return { ok: false, status: 404 };
  const extensionType = safeImageMediaTypeFromName(source.path);
  if (!mediaTypes.has(source.mediaType) || (extensionType && extensionType !== source.mediaType))
    return { ok: false, status: 415 };
  const mediaType = source.mediaType as SafeImageMediaType;

  try {
    const path = await resolveManagedHistoryPath(source.path, dataRoot);
    signal.throwIfAborted();
    // A named pipe must not block open before we can check the opened object.
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      signal.throwIfAborted();
      const info = await file.stat({ bigint: true });
      signal.throwIfAborted();
      if (!info.isFile()) return { ok: false, status: 404 };
      if (info.size > BigInt(maxReadImageBytes)) return { ok: false, status: 413 };
      const size = Number(info.size);
      // ponytail: saved size detects length changes. Verifying the original image requires Read to save a digest or asset.
      if (source.sizeBytes !== undefined && source.sizeBytes !== size) return { ok: false, status: 404 };

      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      while (length < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        signal.throwIfAborted();
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxReadImageBytes) return { ok: false, status: 413 };
      if (length !== size) return { ok: false, status: 404 };
      const after = await file.stat({ bigint: true });
      signal.throwIfAborted();
      if (!sameFileVersion(info, after)) return { ok: false, status: 404 };

      // A moved parent or retargeted link can leave the opened file unchanged.
      const currentPath = await resolveManagedHistoryPath(source.path, dataRoot);
      signal.throwIfAborted();
      const current = await stat(currentPath, { bigint: true });
      signal.throwIfAborted();
      if (!sameFileVersion(after, current)) return { ok: false, status: 404 };

      const bytes = buffer.subarray(0, length);
      const layout = inspectImagePreviewLayout(bytes, mediaType);
      if (!layout) return { ok: false, status: 415 };
      if (!isSafeImagePreviewLayout(layout)) return { ok: false, status: 413 };
      return { ok: true, mediaType, bytes };
    } finally {
      await file.close();
      signal.throwIfAborted();
    }
  } catch {
    signal.throwIfAborted();
    return { ok: false, status: 404 };
  }
}

function sameFileVersion(expected: BigIntStats, actual: BigIntStats): boolean {
  return actual.isFile() && actual.nlink > 0n &&
    expected.dev === actual.dev && expected.ino === actual.ino &&
    expected.size === actual.size && expected.mtimeNs === actual.mtimeNs && expected.ctimeNs === actual.ctimeNs;
}
