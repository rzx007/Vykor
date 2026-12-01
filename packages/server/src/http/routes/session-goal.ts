import { Hono, type Context } from "hono";
import { parseCreateSessionGoalInput, parseGoalActionInput, parseUpdateSessionGoalInput } from "@vykor/protocol";
import type { SessionGoalService } from "../../application/session/goals/session-goal-service.js";
import { ApplicationError } from "../../shared/application-error.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, readJson } from "../support.js";
import { validDraftId } from "./attachment.js";

export function createSessionGoalRoutes(goals: SessionGoalService, scope?: {
  access: SessionAccess;
  libraryId: string;
  ownsAttachmentDraft(request: Request, draftId: string, assetId: string): boolean;
}): Hono {
  const target = (c: Context) => scope?.access.checkTarget(c.req.raw, c.req.param("sessionId"));
  async function submit(c: Context, action: "create" | "update" | "action"): Promise<Response> {
    const sessionId = c.req.param("sessionId");
    if (!sessionId) return errorResponse(400, "sessionId is required");
    const denied = target(c);
    if (denied) return denied;
    try {
      const body = await readJson(c);
      const guard = scope?.access.mutationGuard(c.req.raw, sessionId, scope.libraryId, body.libraryID);
      const { libraryID: _, attachmentDraftIDs = [], ...input } = body;
      guard?.();
      const goalId = c.req.param("goalId");
      if (action !== "create" && !goalId) return errorResponse(400, "goalId is required");
      const authorize = guard && scope ? () => {
        guard();
        if (Array.isArray(input.items)) for (const item of input.items) {
          if (item?.type !== "context") continue;
          const denied = scope.access.checkTarget(c.req.raw, item.id);
          if (denied) throw new SessionAccessDenied(denied);
        }
        const attachments = Array.isArray(input.attachments) ? input.attachments : [];
        if (!Array.isArray(attachmentDraftIDs) || !attachmentDraftIDs.every(validDraftId) ||
            attachments.length !== attachmentDraftIDs.length)
          throw new SessionAccessDenied(errorResponse(400, "Goal attachments require the original upload draft IDs"));
        if (!attachments.length) return;
        // A retry may read its recorded result after the original upload credential expires.
        const existing = typeof input.requestId === "string" ? getRequest(sessionId, input.requestId) : undefined;
        if (existing?.result) return;
        if (attachments.some((item, index) => !scope.ownsAttachmentDraft(c.req.raw, attachmentDraftIDs[index]!, item?.assetId)))
          throw new SessionAccessDenied(errorResponse(403, "Attachment is outside the current upload draft"));
      } : undefined;
      authorize?.();
      const goal = action === "create"
        ? await goals.create(sessionId, parseCreateSessionGoalInput(input), authorize)
        : action === "update"
          ? await goals.update(sessionId, goalId!, parseUpdateSessionGoalInput(input), authorize)
          : await goals.action(sessionId, goalId!, parseGoalActionInput(input), authorize);
      return target(c) ?? jsonResponse({ goal }, action === "create" ? 201 : 200);
    } catch (error) {
      return error instanceof SessionAccessDenied ? error.response : applicationErrorResponse(error, 400);
    }
  }
  function getRequest(sessionId: string, requestId: string) {
    try { return goals.getRequest(sessionId, requestId); }
    catch (error) {
      if (!(error instanceof ApplicationError) || error.status !== 404) throw error;
    }
  }
  return new Hono()
    .get("/:sessionId/goal", (c) => {
      try { return target(c) ?? jsonResponse({ goal: goals.get(c.req.param("sessionId")) }); }
      catch (error) { return applicationErrorResponse(error, 400); }
    })
    .get("/:sessionId/goal-requests/:requestId", (c) => {
      try {
        const denied = target(c);
        if (denied) return denied;
        if (scope?.access.isScoped(c.req.raw)) {
          const request = getRequest(c.req.param("sessionId"), c.req.param("requestId"));
          return jsonResponse({ request: request ? { status: request.status } : null });
        }
        return jsonResponse({ request: goals.getRequest(c.req.param("sessionId"), c.req.param("requestId")) });
      }
      catch (error) { return applicationErrorResponse(error, 400); }
    })
    .post("/:sessionId/goals", c => submit(c, "create"))
    .patch("/:sessionId/goals/:goalId", c => submit(c, "update"))
    .post("/:sessionId/goals/:goalId/update", c => submit(c, "update"))
    .post("/:sessionId/goals/:goalId/actions", c => submit(c, "action"));
}
