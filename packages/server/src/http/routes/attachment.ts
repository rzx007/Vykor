import { createHash } from "node:crypto";
import type { AttachmentAssetRecord, AttachmentDraftStatus } from "@vykor/protocol";
import { AttachmentError, decodeAttachmentFilename, isAttachmentError } from "@vykor/services";
import { Hono } from "hono";

import type { AttachmentService } from "../../application/attachments/attachment-service.js";
import type { SessionAccess } from "../control/session-access.js";

import {
  attachmentErrorResponse,
  errorResponse,
  jsonResponse,
} from "../support.js";

export type AttachmentRouteService = Pick<
  AttachmentService,
  "limits" | "import" | "get" | "openContent" | "delete"
>;

interface ByteRange {
  start: number;
  end: number;
}

export function createAttachmentRoutes(
  attachments: AttachmentRouteService,
  drafts?: ReturnType<typeof ordinaryAttachmentDrafts>,
): Hono {
  function uploadInput(request: Request) {
    const encodedName = request.headers.get("x-vykor-filename");
    if (!encodedName) throw new AttachmentError("attachment_invalid_request", "x-vykor-filename is required");
    const contentLength = parseContentLength(request.headers.get("content-length") ?? undefined);
    if (contentLength !== undefined && contentLength > attachments.limits.maxBytesPerFile) {
      throw new AttachmentError("attachment_too_large", `attachment exceeds the ${attachments.limits.maxBytesPerFile} byte limit`);
    }
    const declaredMediaType = parseDeclaredMediaType(request.headers.get("content-type") ?? undefined);
    return { displayName: decodeAttachmentFilename(encodedName), declaredMediaType,
      content: request.body ?? emptyByteStream() };
  }
  return new Hono()
    .post("/drafts/:draftId", async (c) => {
      const request = c.req.raw;
      if (!drafts || !drafts.scope(request)) return errorResponse(403, "An ordinary session credential is required");
      const draftId = c.req.param("draftId");
      if (!validDraftId(draftId)) return errorResponse(400, "Invalid attachment draft ID");
      try {
        return await drafts.upload(request, draftId, attachments, uploadInput(request));
      } catch (error) {
        return drafts.denied(request) ?? attachmentErrorResponse(error);
      }
    })
    .get("/drafts/:draftId", c => {
      if (!drafts?.scope(c.req.raw)) return errorResponse(403, "An ordinary session credential is required");
      if (!validDraftId(c.req.param("draftId"))) return errorResponse(400, "Invalid attachment draft ID");
      try {
        return drafts.denied(c.req.raw) ?? jsonResponse(drafts.status(c.req.raw, c.req.param("draftId"), attachments));
      } catch (error) { return attachmentErrorResponse(error); }
    })
    .post("/drafts/:draftId/discard", c => {
      if (!drafts?.scope(c.req.raw)) return errorResponse(403, "An ordinary session credential is required");
      if (!validDraftId(c.req.param("draftId"))) return errorResponse(400, "Invalid attachment draft ID");
      try {
        return drafts.denied(c.req.raw) ?? jsonResponse(drafts.discard(c.req.raw, c.req.param("draftId"), attachments));
      } catch (error) { return attachmentErrorResponse(error); }
    })
    .post("/", async (c) => {
      try { return jsonResponse(await attachments.import({ ...uploadInput(c.req.raw), signal: c.req.raw.signal }), 201); }
      catch (error) { return attachmentErrorResponse(error); }
    })
    .get("/drafts/assets/:id", (c) => {
      if (!drafts?.ownsAsset(c.req.raw, c.req.param("id"))) return errorResponse(404, "Attachment draft unavailable");
      return attachmentMetadata(attachments, c.req.param("id"));
    })
    .get("/drafts/assets/:id/content", (c) => {
      const verify = () => drafts?.ownsAsset(c.req.raw, c.req.param("id")) ? undefined : errorResponse(404, "Attachment draft unavailable");
      return verify() ?? attachmentContent(attachments, c.req.raw, c.req.param("id"), verify, drafts?.signal(c.req.raw));
    })
    .post("/drafts/assets/:id/discard", (c) => {
      const id = c.req.param("id");
      if (!drafts?.ownsAsset(c.req.raw, id)) return errorResponse(404, "Attachment draft unavailable");
      try { return jsonResponse(drafts.discardAsset(c.req.raw, id, attachments)); }
      catch (error) { return attachmentErrorResponse(error); }
    })
    .get("/:id/content", (c) => attachmentContent(attachments, c.req.raw, c.req.param("id")))
    .get("/:id", (c) => {
      try {
        return jsonResponse(attachments.get(c.req.param("id")));
      } catch (error) {
        return attachmentErrorResponse(error);
      }
    })
    .delete("/:id", (c) => {
      try {
        return jsonResponse(attachments.delete(c.req.param("id")));
      } catch (error) {
        return attachmentErrorResponse(error);
      }
    });
}

export function createSessionAttachmentRoutes(attachments: AttachmentRouteService, access: SessionAccess,
  hasVisibleAttachment: (sessionId: string, assetId: string) => boolean): Hono {
  function verify(request: Request, sessionId: string, assetId: string) {
    if (!access.isScoped(request)) return errorResponse(403, "An ordinary session credential is required");
    const denied = access.checkViewTarget(request, sessionId);
    if (denied) return denied;
    return hasVisibleAttachment(sessionId, assetId) ? undefined : errorResponse(404, "Session attachment unavailable");
  }
  return new Hono()
    .get("/:sessionId/attachments/:assetId", c => {
      const { sessionId, assetId } = c.req.param();
      return verify(c.req.raw, sessionId, assetId) ?? attachmentMetadata(attachments, assetId);
    })
    .get("/:sessionId/attachments/:assetId/content", c => {
      const { sessionId, assetId } = c.req.param();
      const guard = () => verify(c.req.raw, sessionId, assetId);
      return guard() ?? attachmentContent(attachments, c.req.raw, assetId, guard, access.streamSignal(c.req.raw));
    });
}

function attachmentMetadata(attachments: AttachmentRouteService, id: string, status = 200): Response {
  try {
    const { chatSources: _sources, ...asset } = attachments.get(id);
    return jsonResponse(asset, status);
  } catch (error) {
    return attachmentErrorResponse(error);
  }
}

async function attachmentContent(attachments: AttachmentRouteService, request: Request, id: string,
  verify?: () => Response | undefined, signal: AbortSignal = request.signal): Promise<Response> {
      try {
        const asset = attachments.get(id);
        assertReadyAsset(asset);
        const etag = `"sha256-${asset.sha256}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }

        const requestedRange = request.headers.get("range");
        const range = requestedRange
          ? parseByteRange(requestedRange, asset.sizeBytes)
          : undefined;
        if (requestedRange && !range) {
          return rangeNotSatisfiable(asset.sizeBytes);
        }

        const opened = await attachments.openContent(asset.id, range ?? {});
        const denied = verify?.();
        if (denied) {
          await opened.content.cancel().catch(() => {});
          return denied;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(0, asset.sizeBytes - 1);
        const length = range ? end - start + 1 : asset.sizeBytes;
        const headers: Record<string, string> = {
          "accept-ranges": "bytes",
          "cache-control": "private, immutable",
          "content-disposition": contentDisposition(asset.displayName),
          "content-length": String(length),
          "content-type": asset.mediaType,
          etag,
          "x-content-type-options": "nosniff",
        };
        if (range) {
          headers["content-range"] = `bytes ${start}-${end}/${asset.sizeBytes}`;
        }
        // Native stream cancellation stops a slow source too; checking each chunk
        // also catches a changed session/asset relation without a grant revocation.
        const content = opened.content.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const denied = verify?.();
            if (denied) throw new Error("Attachment access is no longer available");
            controller.enqueue(chunk);
          },
        }), { signal });
        return new Response(content, {
          status: range ? 206 : 200,
          headers,
        });
      } catch (error) {
        return attachmentErrorResponse(error);
      }
}

export function ordinaryAttachmentDrafts(access: SessionAccess) {
  type Draft = {
    status: "uploading" | "ready" | "failed" | "discarded";
    metadata?: string;
    assetId?: string;
    pending?: Promise<void>;
    stop: AbortController;
  };
  const uploaded = new WeakMap<AbortSignal, Map<string, Draft>>();
  const scopeOf = (request: Request) => access.scopeSignal(request);
  function records(request: Request, attachments: AttachmentRouteService): Map<string, Draft> {
    const scope = scopeOf(request)!;
    let records = uploaded.get(scope);
    if (!records) {
      records = new Map();
      uploaded.set(scope, records);
      const ownedRecords = records;
      scope.addEventListener("abort", () => {
        for (const draft of ownedRecords.values()) {
          draft.status = "discarded";
          draft.stop.abort();
          if (draft.assetId) cleanupAsset(attachments, draft.assetId);
        }
        ownedRecords.clear();
      }, { once: true });
    }
    return records;
  }
  function find(request: Request, draftId: string) {
    const scope = scopeOf(request);
    return scope && uploaded.get(scope)?.get(draftId);
  }
  function status(request: Request, draftId: string, attachments: AttachmentRouteService): AttachmentDraftStatus {
    const draft = find(request, draftId);
    if (!draft) return { status: "unknown" };
    if (draft.status === "ready" && draft.assetId) {
      try {
        const { chatSources: _sources, ...asset } = attachments.get(draft.assetId);
        if (asset.status === "ready") return { status: "ready", asset };
        draft.status = asset.status === "deleted" ? "discarded" : "failed";
      } catch (error) {
        if (!isAttachmentError(error) || error.code !== "attachment_not_found") throw error;
        draft.status = "discarded";
      }
    }
    return { status: draft.status === "ready" ? "failed" : draft.status };
  }
  function discard(request: Request, draftId: string, attachments: AttachmentRouteService): AttachmentDraftStatus {
    const entries = records(request, attachments);
    const draft = entries.get(draftId) ?? { status: "discarded", stop: new AbortController() };
    if (draft.status === "ready" && draft.assetId) attachments.delete(draft.assetId);
    draft.status = "discarded";
    draft.stop.abort();
    entries.set(draftId, draft);
    return { status: "discarded" };
  }
  return {
    scope: scopeOf,
    signal: (request: Request) => access.streamSignal(request),
    denied: (request: Request) => access.checkLifetime(request),
    status,
    discard,
    async upload(request: Request, draftId: string, attachments: AttachmentRouteService,
      input: { displayName: string; declaredMediaType?: string; content: ReadableStream<Uint8Array> }): Promise<Response> {
      const denied = access.checkLifetime(request);
      if (denied) return denied;
      const scope = scopeOf(request);
      if (!scope) return errorResponse(403, "An ordinary session credential is required");
      request.signal.throwIfAborted();
      const entries = records(request, attachments);
      const metadata = JSON.stringify([input.displayName, input.declaredMediaType ?? null]);
      let draft = entries.get(draftId);
      if (draft?.status === "discarded") return errorResponse(409, "Attachment draft was discarded");
      if (draft && draft.metadata !== metadata) return errorResponse(409, "Attachment draft metadata conflicts with the original upload");
      if (draft?.status === "uploading" || draft?.status === "ready") {
        const signal = AbortSignal.any([access.streamSignal(request), draft.stop.signal]);
        const sha256 = await hashUpload(input.content, attachments.limits.maxBytesPerFile, signal);
        if (draft.pending) await waitForDraft(draft.pending, signal);
        const denied = access.checkLifetime(request);
        if (denied) return denied;
        if (draft.status !== "ready" || !draft.assetId) return errorResponse(409, "Original attachment upload is not ready");
        const asset = attachments.get(draft.assetId);
        if (asset.status !== "ready" || asset.sha256 !== sha256) return errorResponse(409, "Attachment draft content conflicts with the original upload");
        return attachmentMetadata(attachments, draft.assetId, 201);
      }
      // A verified failure has no ready asset. Preserve its metadata, but allow an explicit retry.
      draft = { status: "uploading", metadata, stop: new AbortController() };
      entries.set(draftId, draft);
      const current = draft;
      let failure: unknown;
      current.pending = attachments.import({ ...input, signal: AbortSignal.any([access.streamSignal(request), current.stop.signal]) })
        .then(asset => {
          current.assetId = asset.id;
          if (current.status === "discarded" || scope.aborted || access.checkLifetime(request)) {
            current.status = "discarded";
            cleanupAsset(attachments, asset.id);
          } else current.status = "ready";
        }, error => {
          failure = error;
          if (current.status !== "discarded") current.status = "failed";
        });
      await current.pending;
      const expired = access.checkLifetime(request);
      if (expired) return expired;
      if (current.status === "discarded") return errorResponse(409, "Attachment draft was discarded");
      if (failure) throw failure;
      return attachmentMetadata(attachments, current.assetId!, 201);
    },
    discardAsset(request: Request, assetId: string, attachments: AttachmentRouteService) {
      const scope = scopeOf(request)!;
      const draft = [...uploaded.get(scope)!.values()].find(draft => draft.status === "ready" && draft.assetId === assetId)!;
      const asset = attachments.delete(assetId);
      draft.status = "discarded";
      draft.stop.abort();
      return asset;
    },
    owns(request: Request, draftId: string, assetId: string) {
      const scope = scopeOf(request);
      const draft = scope && uploaded.get(scope)?.get(draftId);
      return !!scope && !scope.aborted && !access.checkLifetime(request) && draft?.status === "ready" && draft.assetId === assetId;
    },
    ownsAsset(request: Request, assetId: string) {
      const scope = scopeOf(request);
      return !!scope && !scope.aborted && !access.checkLifetime(request) &&
        [...(uploaded.get(scope)?.values() ?? [])].some(draft => draft.status === "ready" && draft.assetId === assetId);
    },
  };
}

function cleanupAsset(attachments: AttachmentRouteService, id: string): void {
  try { attachments.delete(id); } catch { /* Referenced history remains owned by its session. */ }
}

async function hashUpload(content: ReadableStream<Uint8Array>, maxBytes: number, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  await content.pipeTo(new WritableStream<Uint8Array>({ write(chunk) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new AttachmentError("attachment_too_large", `attachment exceeds the ${maxBytes} byte limit`);
    hash.update(chunk);
  } }), { signal });
  return hash.digest("hex");
}

async function waitForDraft(pending: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", abort); }
}

export function validDraftId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(id);
}

export function contentDisposition(displayName: string): string {
  const safeName = displayName.replace(/[\r\n]/g, "");
  const fallback = Array.from(safeName, (character) => {
    const code = character.codePointAt(0)!;
    return code >= 0x20 && code <= 0x7e ? character : "_";
  })
    .join("")
    .replace(/["\\]/g, "_") || "attachment";
  const encoded = encodeURIComponent(safeName).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseContentLength(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new AttachmentError(
      "attachment_invalid_request",
      "content-length must be a non-negative safe integer",
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new AttachmentError(
      "attachment_invalid_request",
      "content-length must be a non-negative safe integer",
    );
  }
  return parsed;
}

function parseDeclaredMediaType(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
  if (!mediaType || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)) {
    throw new AttachmentError(
      "attachment_invalid_request",
      "content-type must contain a valid media type",
    );
  }
  return mediaType;
}

function parseByteRange(value: string, size: number): ByteRange | undefined {
  if (size === 0 || !value.startsWith("bytes=") || value.includes(",")) {
    return undefined;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match) return undefined;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return undefined;

  if (!rawStart) {
    const suffixLength = parseRangeInteger(rawEnd!);
    if (suffixLength === undefined || suffixLength === 0) return undefined;
    return {
      start: Math.max(0, size - suffixLength),
      end: size - 1,
    };
  }

  const start = parseRangeInteger(rawStart);
  if (start === undefined || start >= size) return undefined;
  if (!rawEnd) return { start, end: size - 1 };
  const requestedEnd = parseRangeInteger(rawEnd);
  if (requestedEnd === undefined || requestedEnd < start) return undefined;
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function parseRangeInteger(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function assertReadyAsset(
  asset: AttachmentAssetRecord,
): asserts asset is AttachmentAssetRecord & {
  status: "ready";
  mediaType: string;
  sizeBytes: number;
  sha256: string;
} {
  if (
    asset.status !== "ready" ||
    !asset.mediaType ||
    asset.sizeBytes === undefined ||
    !asset.sha256
  ) {
    throw new AttachmentError(
      "attachment_not_ready",
      "attachment content is not ready",
    );
  }
}

function rangeNotSatisfiable(size: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      "accept-ranges": "bytes",
      "content-range": `bytes */${size}`,
    },
  });
}

function emptyByteStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}
