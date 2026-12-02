import { isUuid, ORDINARY_PROMPT_ID_PATTERN, parsePluginAppComposerContexts, type PluginAppConversationRequest } from "@vykor/protocol";
import type { SessionAccess } from "../control/session-access.js";
import { errorResponse, protocolValidationErrorResponse } from "../support.js";

const captureTtlMs = 15_000;

export function ordinaryAppContexts(access: SessionAccess, libraryId: string) {
  type Capture = { sessionId: string; inputID: string; expiresAt: number; contexts?: PluginAppConversationRequest[] };
  const byGrant = new WeakMap<AbortSignal, Map<string, Capture>>();

  return {
    record(request: Request, sessionId: string, body: Record<string, unknown>): Response {
      const { inputID, rendererToken, origin, captureID } = body;
      if (body.libraryID !== libraryId) return errorResponse(409, "Session library has changed");
      if (typeof inputID !== "string" || !ORDINARY_PROMPT_ID_PATTERN.test(inputID) ||
          typeof rendererToken !== "string" || typeof origin !== "string" || !isUuid(captureID))
        return errorResponse(400, "An original ordinary prompt identity is required");
      const url = new URL(`/sessions/${encodeURIComponent(sessionId)}/prompts`, request.url);
      const promptRequest = new Request(url.toString(), { method: "POST", headers: { origin }, signal: request.signal });
      const rejected = access.verify(promptRequest, rendererToken, url.pathname);
      if (rejected) return errorResponse(rejected, "The session credential cannot submit this App context");
      const revoking = request.method === "DELETE";
      if (!revoking) {
        const denied = access.checkTarget(promptRequest, sessionId);
        if (denied) return denied;
      }
      const scope = access.scopeSignal(promptRequest)!;
      const captures = byGrant.get(scope) ?? new Map<string, Capture>();
      const prior = captures.get(captureID);
      if (prior && (!revoking || prior.sessionId !== sessionId || prior.inputID !== inputID))
        return errorResponse(409, "This App context capture is no longer available");
      const capture: Capture = { sessionId, inputID, expiresAt: Date.now() + captureTtlMs };
      if (!revoking) {
        try { capture.contexts = parsePluginAppComposerContexts(body.contexts); }
        catch (error) { return protocolValidationErrorResponse(error); }
        if (capture.contexts.some(value => value.source.sessionId !== sessionId))
          return errorResponse(403, "App context belongs to a different session");
      }
      // Keep a tombstone for this one attempt so a late registration cannot revive it.
      captures.set(captureID, capture);
      byGrant.set(scope, captures);
      // The host prepares immediately before an attempted submit. Retry must reverify the mount.
      setTimeout(() => {
        if (captures.get(captureID) === capture) captures.delete(captureID);
      }, captureTtlMs).unref();
      return new Response(null, { status: 204 });
    },
    resolve(request: Request, sessionId: string, inputID: string, captureID: string | undefined, ids: string[]) {
      const scope = access.scopeSignal(request);
      const capture = scope && !scope.aborted && captureID ? byGrant.get(scope)?.get(captureID) : undefined;
      if (capture?.sessionId === sessionId && capture.inputID === inputID && capture.expiresAt > Date.now() &&
          capture.contexts?.length === ids.length &&
          capture.contexts.every((context, index) => context.requestId === ids[index])) return capture.contexts;
    },
  };
}
