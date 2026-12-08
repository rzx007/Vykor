import { Hono } from "hono";
import { assertPromptMetadataAllowed, parseAdmitPromptRequest, ProtocolValidationError } from "@vykor/protocol";

import {
  applicationErrorResponse,
  errorResponse,
  isRecord,
  jsonResponse,
  protocolValidationErrorResponse,
  readJson,
  sessionMutationErrorStatus,
} from "../support.js";
import type { RequestTraceRegistry } from "../control/index.js";
import type { SessionInteractionService } from "../../application/session/interactions/session-interaction-service.js";
import type { AdmitPromptInput, AdmitPromptResult } from "../../application/session/execution/run-admission-service.js";
import { parseSessionObservationTarget } from "../../application/session/execution/session-observation-grant.js";
import { ComputerSessionUnavailableError } from "../../application/session/session-application-error.js";
import { COMPUTER_SESSION_UNAVAILABLE } from "../../application/computer-tools/computer-bridge-protocol.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";

export interface RunExecutionRoutesContext {
  application: Pick<
    SessionInteractionService,
    | "admitPrompt"
    | "cancelQueuedPrompt"
    | "editLatestPrompt"
    | "interruptSession"
    | "promoteQueuedPrompt"
    | "resumeRun"
  >;
  traces: Pick<RequestTraceRegistry, "get">;
  ordinaryPrompt?: ReturnType<typeof import("./ordinary-prompt.js").ordinaryPromptRoute>;
  access?: SessionAccess;
  libraryId?: string;
  trustedPersonalMemorySource?(request: Request, sessionId: string, operation: "prompt" | "prompt.edit"): (() => void) | undefined;
  allowsEditAttachment?(sessionId: string, messageId: string, requestId: string, assetId: string): boolean;
}

async function submitPrompt(
  admit: (input: AdmitPromptInput) => Promise<AdmitPromptResult>,
  body: Record<string, unknown>,
  traceId: string | undefined,
  interactiveChat = false,
  assertPersonalMemorySource?: () => void,
): Promise<Response> {
  let input;
  try {
    const parsed = parseAdmitPromptRequest(body);
    // The protocol joins adjacent text items. Only the original first item can authorize observation.
    const firstItem = Array.isArray(body.items) ? body.items[0] : parsed.items[0];
    const observationTargetSessionId = parseSessionObservationTarget(firstItem, parsed.items[0]);
    input = {
      ...parsed,
      ...(parsed.delivery !== "steer" ? { allowSessionLookup: true as const } : {}),
      ...(interactiveChat ? { interactiveChat: true as const } : {}),
      ...(parsed.delivery !== "steer" && assertPersonalMemorySource ? { assertPersonalMemorySource } : {}),
      ...(observationTargetSessionId === undefined ? {} : { observationTargetSessionId }),
      traceId,
    };
  } catch (error) {
    return protocolValidationErrorResponse(error);
  }
  try {
    return jsonResponse(await admit(input), 202);
  } catch (error) {
    if (error instanceof ComputerSessionUnavailableError)
      return jsonResponse({ code: COMPUTER_SESSION_UNAVAILABLE, message: error.message }, 409);
    return applicationErrorResponse(error, sessionMutationErrorStatus(error));
  }
}

export function admitComputerPrompt(
  application: Pick<SessionInteractionService, "admitComputerPrompt">,
  sessionId: string,
  body: Record<string, unknown>,
  traceId: string | undefined,
  connectionId: string,
): Promise<Response> {
  return submitPrompt(input => application.admitComputerPrompt(sessionId, input, connectionId), body, traceId);
}

export function createRunExecutionRoutes(
  context: RunExecutionRoutesContext,
): Hono {
  return new Hono()
    .post("/:sessionId/prompts", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      try {
        const body = await readJson(c);
        if (context.access?.isScoped(c.req.raw) && context.ordinaryPrompt)
          return context.ordinaryPrompt(c.req.raw, sessionId, body, context.traces.get(c.req.raw));
        return submitPrompt(input => context.application.admitPrompt(sessionId, input), body, context.traces.get(c.req.raw), true,
          context.trustedPersonalMemorySource?.(c.req.raw, sessionId, "prompt"));
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
    })
    .post("/:sessionId/prompts/:inputId/reconcile", async (c) => {
      if (!context.access?.isScoped(c.req.raw) || !context.ordinaryPrompt)
        return errorResponse(403, "An ordinary session credential is required");
      try {
        return context.ordinaryPrompt(c.req.raw, c.req.param("sessionId"), await readJson(c), undefined, c.req.param("inputId"));
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
    })
    .post("/:sessionId/prompts/latest/edit", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      const scoped = context.access?.isScoped(c.req.raw);
      const denied = context.access?.checkTarget(c.req.raw, sessionId);
      if (denied) return denied;
      let body;
      let attachments;
      let items;
      let outputSchema;
      try {
        body = await readJson(c);
        if (scoped && Object.keys(body).some(key =>
          !["libraryID", "id", "sourceMessageId", "items", "attachments", "outputSchema"].includes(key)))
          return errorResponse(400, "Unsupported ordinary history edit fields");
        const parsed = parseAdmitPromptRequest(body);
        if (parsed.expectedActiveRunId !== undefined) {
          throw new ProtocolValidationError("Editing requires a queued Run", "expectedActiveRunId");
        }
        ({ attachments, items, outputSchema } = parsed);
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
      if (typeof body.id !== "string" || !body.id.trim())
        return errorResponse(400, "id is required");
      if (
        typeof body.sourceMessageId !== "string" ||
        !body.sourceMessageId.trim()
      )
        return errorResponse(400, "sourceMessageId is required");
      if (body.metadata !== undefined && !isRecord(body.metadata))
        return errorResponse(400, "metadata must be an object");

      try {
        const { id, sourceMessageId } = body;
        const guard = context.access?.mutationGuard(c.req.raw, sessionId, context.libraryId!, body.libraryID);
        const authorize = guard ? () => {
          guard();
          for (const item of items) {
            if (item.type !== "context") continue;
            const denied = context.access?.checkTarget(c.req.raw, item.id);
            if (denied) throw new SessionAccessDenied(denied);
          }
          if (attachments?.some(item => !context.allowsEditAttachment?.(sessionId, sourceMessageId, id, item.assetId)))
            throw new SessionAccessDenied(errorResponse(403, "Attachment does not belong to the original message"));
        } : undefined;
        authorize?.();
        const assertPersonalMemorySource = context.trustedPersonalMemorySource?.(c.req.raw, sessionId, "prompt.edit");
        const admitted = await context.application.editLatestPrompt(sessionId, {
          id: body.id,
          items,
          sourceMessageId: body.sourceMessageId,
          attachments,
          ...(outputSchema !== undefined ? { outputSchema } : {}),
          ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
          interactiveChat: true,
          ...(assertPersonalMemorySource ? { assertPersonalMemorySource } : {}),
          traceId: context.traces.get(c.req.raw),
          authorize,
        });
        return context.access?.checkTarget(c.req.raw, sessionId) ?? jsonResponse(admitted, 202);
      } catch (error) {
        if (error instanceof SessionAccessDenied) return error.response;
        return applicationErrorResponse(
          error,
          sessionMutationErrorStatus(error),
        );
      }
    })
    .post("/:sessionId/prompts/:inputId/promote", async (c) => {
      const sessionId = c.req.param("sessionId");
      const inputId = c.req.param("inputId");
      if (!sessionId || !inputId)
        return errorResponse(400, "sessionId and inputId are required");
      const body = await readJson(c);
      if (typeof body.queuedRunId !== "string" || !body.queuedRunId.trim())
        return errorResponse(400, "queuedRunId is required");
      if (
        typeof body.expectedActiveRunId !== "string" ||
        !body.expectedActiveRunId.trim()
      )
        return errorResponse(400, "expectedActiveRunId is required");
      try {
        const guard = context.access?.mutationGuard(c.req.raw, sessionId, context.libraryId!, body.libraryID);
        guard?.();
        return jsonResponse(
          await context.application.promoteQueuedPrompt(sessionId, inputId, {
            queuedRunId: body.queuedRunId,
            expectedActiveRunId: body.expectedActiveRunId,
          }, ...(guard ? [guard] as const : [])),
          200,
        );
      } catch (error) {
        if (error instanceof SessionAccessDenied) return error.response;
        return applicationErrorResponse(
          error,
          sessionMutationErrorStatus(error),
        );
      }
    })
    .post("/:sessionId/prompts/:inputId/cancel", async (c) => {
      const sessionId = c.req.param("sessionId");
      const inputId = c.req.param("inputId");
      if (!sessionId || !inputId)
        return errorResponse(400, "sessionId and inputId are required");
      const body = await readJson(c);
      if (typeof body.queuedRunId !== "string" || !body.queuedRunId.trim())
        return errorResponse(400, "queuedRunId is required");
      try {
        const guard = context.access?.mutationGuard(c.req.raw, sessionId, context.libraryId!, body.libraryID);
        guard?.();
        return jsonResponse(
          await context.application.cancelQueuedPrompt(sessionId, inputId, {
            queuedRunId: body.queuedRunId,
          }, ...(guard ? [guard] as const : [])),
          200,
        );
      } catch (error) {
        if (error instanceof SessionAccessDenied) return error.response;
        return applicationErrorResponse(
          error,
          sessionMutationErrorStatus(error),
        );
      }
    })
    .post("/:sessionId/runs/:runId/resume", async (c) => {
      const sessionId = c.req.param("sessionId");
      const runId = c.req.param("runId");
      if (!sessionId || !runId)
        return errorResponse(400, "sessionId and runId are required");
      const body = await readJson(c);
      if (body.id !== undefined && typeof body.id !== "string")
        return errorResponse(400, "id must be a string");
      if (body.metadata !== undefined && !isRecord(body.metadata))
        return errorResponse(400, "metadata must be an object");

      try {
        assertPromptMetadataAllowed(body);
        if (body.outputSchema !== undefined && !isRecord(body.outputSchema)) {
          throw new ProtocolValidationError("outputSchema must be an object", "outputSchema");
        }
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
      try {
        const resumed = await context.application.resumeRun(sessionId, runId, {
          id: typeof body.id === "string" ? body.id : undefined,
          metadata: isRecord(body.metadata) ? body.metadata : undefined,
          ...(isRecord(body.outputSchema) ? { outputSchema: body.outputSchema } : {}),
          traceId: context.traces.get(c.req.raw),
        });
        return jsonResponse(resumed, 202);
      } catch (error) {
        return applicationErrorResponse(
          error,
          sessionMutationErrorStatus(error),
        );
      }
    })
    .post("/:sessionId/interrupt", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      const body = await readJson(c);
      if (
        body.expectedRunId !== undefined &&
        (typeof body.expectedRunId !== "string" || !body.expectedRunId.trim())
      ) {
        return errorResponse(400, "expectedRunId must be a non-empty string");
      }
      const expectedRunId = body.expectedRunId as string | undefined;
      const guard = context.access?.mutationGuard(c.req.raw, sessionId, context.libraryId!, body.libraryID);
      if (guard && (!expectedRunId || body.source !== undefined))
        return errorResponse(400, "A Run ID and ordinary user action are required");
      if (body.source !== undefined && body.source !== "user" && body.source !== "system") {
        return errorResponse(400, "source must be user or system");
      }
      try {
        guard?.();
        return jsonResponse(await context.application.interruptSession(sessionId, expectedRunId, body.source ?? "user",
          ...(guard ? [guard] as const : [])));
      } catch (error) {
        if (error instanceof SessionAccessDenied) return error.response;
        return applicationErrorResponse(error, sessionMutationErrorStatus(error));
      }
    });
}
