import { Hono } from "hono";
import { isOrdinaryPermissionRequest, parseReplyPermissionRequest } from "@vykor/protocol";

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
    getRun(id: string): SessionRunRecord | undefined;
    getRequest: StorePermissionBroker["getRequest"];
  };
}

export function createPermissionRoutes(context: PermissionRoutesContext): Hono {
  return new Hono()
    .get("/approvals", () => {
      if (!context.permissions.listApprovals) return errorResponse(501, "Approval management is unavailable");
      return jsonResponse({ requests: context.permissions.listApprovals() });
    })
    .post("/:requestId/revoke", (c) => {
      if (!context.permissions.revokeApproval) return errorResponse(501, "Approval management is unavailable");
      try {
        return jsonResponse({ request: context.permissions.revokeApproval(c.req.param("requestId")) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResponse(message.includes("not found") ? 404 : 409, message);
      }
    })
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
        if (scoped?.access.isScoped(c.req.raw)) {
          const fields = new Set(["sessionID", "runID", "libraryID", "status", "decision", "answer"]);
          if (Object.keys(body).some(field => !fields.has(field)) ||
              typeof body.sessionID !== "string" || typeof body.runID !== "string" ||
              (input.decision !== undefined && input.decision !== "once") || input.status === "expired")
            return errorResponse(400, "An ordinary, single-use reply requires the session and Run IDs");
          const current = scoped.getRequest(requestId);
          if (!current || current.sessionId !== body.sessionID)
            return errorResponse(403, "Permission request is outside the credential scope");
          scoped.access.mutationGuard(c.req.raw, current.sessionId, scoped.libraryId, body.libraryID)?.();
          if (!isOrdinaryPermissionRequest(current))
            return errorResponse(403, "This permission requires its owning host");
          if (current.runId !== body.runID)
            return errorResponse(409, "Permission request belongs to another Run");
          if (input.answer !== undefined && (current.toolName !== "AskUser" || input.status !== "approved"))
            return errorResponse(400, "Only an approved question may include an answer");
          if (current.status !== "pending") {
            return current.status === input.status && current.decision === "once" && current.payload.answer === input.answer
              ? jsonResponse({ request: current }) : errorResponse(409, "Permission request already resolved");
          }
          const run = scoped.getRun(body.runID);
          if (!run || run.sessionId !== current.sessionId || run.status !== "running" ||
              run.metadata.hostPrivate === true || run.metadata.pluginAppAction !== undefined)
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
