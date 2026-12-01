import type { AttachmentAssetRecord } from "@vykor/protocol";
import { AttachmentError, decodeAttachmentFilename } from "@vykor/services";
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
  async function upload(request: Request, signal?: AbortSignal) {
    const encodedName = request.headers.get("x-vykor-filename");
    if (!encodedName) throw new AttachmentError("attachment_invalid_request", "x-vykor-filename is required");
    const contentLength = parseContentLength(request.headers.get("content-length") ?? undefined);
    if (contentLength !== undefined && contentLength > attachments.limits.maxBytesPerFile) {
      throw new AttachmentError("attachment_too_large", `attachment exceeds the ${attachments.limits.maxBytesPerFile} byte limit`);
    }
    const declaredMediaType = parseDeclaredMediaType(request.headers.get("content-type") ?? undefined);
    return attachments.import({ displayName: decodeAttachmentFilename(encodedName), declaredMediaType,
      content: request.body ?? emptyByteStream(), signal: signal ?? request.signal });
  }
  return new Hono()
    .post("/drafts/:draftId", async (c) => {
      const request = c.req.raw;
      if (!drafts || !drafts.scope(request)) return errorResponse(403, "An ordinary session credential is required");
      const draftId = c.req.param("draftId");
      if (!validDraftId(draftId)) return errorResponse(400, "Invalid attachment draft ID");
      try {
        const asset = await upload(request, drafts.signal(request));
        return drafts.remember(request, draftId, asset.id) ?? jsonResponse(asset, 201);
      } catch (error) {
        return drafts.denied(request) ?? attachmentErrorResponse(error);
      }
    })
    .post("/", async (c) => {
      try { return jsonResponse(await upload(c.req.raw), 201); }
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
      try { return jsonResponse(attachments.delete(id)); }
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

function attachmentMetadata(attachments: AttachmentRouteService, id: string): Response {
  try {
    const { chatSources: _sources, ...asset } = attachments.get(id);
    return jsonResponse(asset);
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
  const uploaded = new WeakMap<AbortSignal, Map<string, string>>();
  return {
    scope: (request: Request) => access.scopeSignal(request),
    signal: (request: Request) => access.streamSignal(request),
    denied: (request: Request) => access.checkLifetime(request),
    remember(request: Request, draftId: string, assetId: string) {
      const denied = access.checkLifetime(request);
      if (denied) return denied;
      const scope = access.scopeSignal(request);
      if (!scope) return errorResponse(403, "An ordinary session credential is required");
      request.signal.throwIfAborted();
      const drafts = uploaded.get(scope) ?? new Map<string, string>();
      drafts.set(draftId, assetId);
      uploaded.set(scope, drafts);
    },
    owns(request: Request, draftId: string, assetId: string) {
      const scope = access.scopeSignal(request);
      return !!scope && !scope.aborted && uploaded.get(scope)?.get(draftId) === assetId;
    },
    ownsAsset(request: Request, assetId: string) {
      const scope = access.scopeSignal(request);
      return !!scope && !scope.aborted && !access.checkLifetime(request) &&
        [...(uploaded.get(scope)?.values() ?? [])].includes(assetId);
    },
  };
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
