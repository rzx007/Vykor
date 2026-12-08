import { Hono } from "hono";
import { isHostPermissionRun, isOrdinaryPermissionRequest, parseReplyPermissionRequest, requiresTrustedPermissionReply } from "@vykor/protocol";
import { isOrdinarySessionTool } from "@vykor/domain-contracts/sessions";

import type { StorePermissionBroker } from "../../permissions/index.js";
import type { RequestTraceRegistry } from "../control/index.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import type { SessionRunRecord } from "@vykor/protocol";

import {
  errorResponse,
  jsonResponse,
  protocolValidationErrorResponse,
  readJson,
  readLimit,
  readPermissionStatus,
  type HttpPermissionStatus,
} from "../support.js";

export interface PermissionRoutesContext {
  permissions: Pick<StorePermissionBroker, "listRequests" | "reply"> & Partial<Pick<StorePermissionBroker, "listApprovals" | "revokeApproval">>;
  traces: Pick<RequestTraceRegistry, "get">;
  scoped?: {
    access: SessionAccess; libraryId: string;
    trustedManagementAccess(request: Request): Response | undefined;
    getRun(id: string): SessionRunRecord | undefined;
    getRequest: StorePermissionBroker["getRequest"];
    desktopReplyTarget: StorePermissionBroker["desktopReplyTarget"];
    hasLiveReplyContext: StorePermissionBroker["hasLiveReplyContext"];
  };
}

export function createPermissionRoutes(context: PermissionRoutesContext): Hono {
  const revoke = (requestId: string, summary: boolean) => {
    if (!context.permissions.revokeApproval) return errorResponse(501, "Approval management is unavailable");
    try {
      const request = context.permissions.revokeApproval(requestId);
      return jsonResponse(summary ? { revoked: true } : { request });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(message.includes("not found") ? 404 : 409, message);
    }
  };
  const allowsApproval = (request: Request, sessionId: string) =>
    !context.scoped?.access.restrictsDesktopProjects(request) ||
    !context.scoped.access.checkTarget(request, sessionId);
  return new Hono()
    .get("/approvals", () => {
      if (!context.permissions.listApprovals) return errorResponse(501, "Approval management is unavailable");
      return jsonResponse({ requests: context.permissions.listApprovals() });
    })
    .get("/approvals/summary", c => {
      if (!context.permissions.listApprovals) return errorResponse(501, "Approval management is unavailable");
      return jsonResponse({ approvals: context.permissions.listApprovals()
        .filter(approval => allowsApproval(c.req.raw, approval.sessionId))
        .map(({ id, sessionId, toolName, updatedAt }) => ({ id, sessionId, toolName, updatedAt })) });
    })
    .post("/approvals/:requestId/revoke", c => {
      const requestId = c.req.param("requestId");
      if (context.scoped?.access.restrictsDesktopProjects(c.req.raw)) {
        const approval = context.scoped.getRequest(requestId);
        if (!approval || !allowsApproval(c.req.raw, approval.sessionId))
          return errorResponse(404, "Approval not found");
      }
      return revoke(requestId, true);
    })
    .post("/:requestId/revoke", (c) => revoke(c.req.param("requestId"), false))
    .get("/", (c) => {
      let status: HttpPermissionStatus | undefined;
      try {
        status = readPermissionStatus(c.req.query("status"));
      } catch (error) {
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      }
      const requests = context.permissions.listRequests({
        sessionId: c.req.query("sessionId") ?? undefined,
        status,
        toolName: c.req.query("toolName") ?? undefined,
        limit: readLimit(c.req.query("limit")),
      });
      return jsonResponse({ requests });
    })
    .post("/:requestId/reply", async (c) => {
      const requestId = c.req.param("requestId");
      if (!requestId) return errorResponse(400, "requestId is required");
      let input;
      let body: Record<string, unknown>;
      try {
        body = await readJson(c);
        input = parseReplyPermissionRequest(body);
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }

      try {
        const scoped = context.scoped;
        const current = scoped?.getRequest(requestId);
        if (scoped && current && requiresTrustedPermissionReply(current)) {
          const denied = scoped.trustedManagementAccess(c.req.raw);
          if (denied) return denied;
        }
        if (scoped?.access.isScoped(c.req.raw)) {
          const fields = new Set(["sessionID", "runID", "libraryID", "status", "decision", "answer"]);
          if (Object.keys(body).some(field => !fields.has(field)) ||
              typeof body.sessionID !== "string" || typeof body.runID !== "string" ||
              (input.decision !== undefined && input.decision !== "once") || input.status === "expired")
            return errorResponse(400, "A single-use reply requires the session and Run IDs");
          if (!current || current.sessionId !== body.sessionID)
            return errorResponse(403, "Permission request is outside the credential scope");
          scoped.access.mutationGuard(c.req.raw, current.sessionId, scoped.libraryId, body.libraryID)?.();
          const desktop = scoped.access.isDesktopPlatformRequest(c.req.raw);
          const target = desktop ? scoped.desktopReplyTarget(current) : isOrdinaryPermissionRequest(current)
            ? { sessionID: current.sessionId, runID: current.runId! } : undefined;
          if (!target)
            return errorResponse(403, "This permission requires its owning host");
          if (target.runID !== body.runID)
            return errorResponse(409, "Permission request belongs to another Run");
          if (input.answer !== undefined && (current.toolName !== "AskUser" || input.status !== "approved"))
            return errorResponse(400, "Only an approved question may include an answer");
          const run = scoped.getRun(body.runID);
          if (!run || run.sessionId !== target.sessionID || (!desktop && isHostPermissionRun(run)) ||
              (run.metadata.ordinarySessionPrompt === true && !isOrdinarySessionTool(current.toolName)))
            return errorResponse(409, "Permission request is no longer active");
          if (current.status !== "pending") {
            return current.status === input.status && current.decision === "once" && current.payload.answer === input.answer
              ? jsonResponse({ request: current }) : errorResponse(409, "Permission request already resolved");
          }
          if (run.status !== "running" || (run.metadata.pluginAppAction !== undefined && !scoped.hasLiveReplyContext(requestId)))
            return errorResponse(409, "Permission request is no longer active");
          input = { ...input, decision: "once" as const };
        }
        const request = context.permissions.reply({
          requestId,
          traceId: context.traces.get(c.req.raw),
          ...input,
        });
        return jsonResponse({ request });
      } catch (error) {
        if (error instanceof SessionAccessDenied) return error.response;
        const message = error instanceof Error ? error.message : String(error);
        return errorResponse(message.includes("not found") ? 404 : 409, message);
      }
    });
}
