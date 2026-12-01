import { Hono } from "hono";
import { sessionCreateInput, sessionForkInput, sessionUpdateInput, sessionClearWorktreeInput } from "../mappers/session.js";
import { publicPart, summarizePart } from "../mappers/part-wire-view.js";
import { readGeneratedImage } from "../../application/session/transcript/native-generated-image.js";
import { parseCreateSessionRequest, parseForkSessionRequest, parseUpdateSessionRequest, parseClearSessionWorktreeBindingRequest } from "@vykor/protocol";

import {
  applicationErrorResponse,
  errorResponse,
  jsonResponse,
  protocolValidationErrorResponse,
  readCursor,
  readJson,
  readLimit,
  sessionMutationErrorStatus,
} from "../support.js";
import type { RequestTraceRegistry } from "../control/index.js";
import type { SessionCommandService } from "../../application/session/session-command-service.js";
import type { SessionInteractionService } from "../../application/session/interactions/session-interaction-service.js";
import type { SessionQueryService } from "../../application/session/session-query-service.js";
import { sessionSidebarRecord, type SessionAccess } from "../control/session-access.js";

export interface SessionRoutesContext {
  queries: Pick<
    SessionQueryService,
    | "getSession"
    | "getSessionState"
    | "getMessagePart"
    | "listMessageParts"
    | "listMessages"
    | "listSessions"
    | "searchSessions"
  >;
  commands: Pick<
    SessionCommandService,
    | "archiveSessionTree"
    | "createSession"
    | "deleteSessionTree"
    | "forkSession"
    | "updateSession"
    | "clearWorktreeBinding"
  >;
  interactions: Pick<SessionInteractionService, "warmSession">;
  traces: Pick<RequestTraceRegistry, "get">;
  access?: SessionAccess;
  ordinaryCreation?: ReturnType<typeof import("./ordinary-session-creation.js").ordinarySessionCreation>;
}

export function createSessionRoutes(context: SessionRoutesContext): Hono {
  return new Hono()
    .get("/", (c) => {
      const filter = context.access?.sessionFilter(c.req.raw);
      const sessions = context.queries.listSessions({
        cwd: c.req.query("cwd") ?? undefined,
        includeArchived: c.req.query("includeArchived") === "true",
        includeChildren: c.req.query("includeChildren") === "true",
        limit: filter ? Math.min(400, readLimit(c.req.query("limit")) ?? 400) : readLimit(c.req.query("limit")),
      }, filter);
      return jsonResponse({ sessions: filter ? sessions.map(sessionSidebarRecord) : sessions });
    })
    .get("/search", (c) => {
      const query = c.req.query("query") ?? "";
      if (query.length > 256)
        return errorResponse(400, "query must be at most 256 characters");
      const filter = context.access?.sessionFilter(c.req.raw);
      const results = context.queries.searchSessions({
          query,
          limit: readLimit(c.req.query("limit")),
      }, filter);
      return jsonResponse({ results: filter
        ? results.map(result => ({ ...result, session: sessionSidebarRecord(result.session) }))
        : results });
    })
    .post("/", async (c) => {
      let input;
      try {
        const body = await readJson(c);
        if (context.access?.isScoped(c.req.raw) && context.ordinaryCreation)
          return context.ordinaryCreation.handle(c.req.raw, body);
        input = parseCreateSessionRequest(body);
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
      const session = context.commands.createSession(sessionCreateInput(input));
      return jsonResponse({ session }, 201);
    })
    .post("/:sessionId/creation/reconcile", async (c) => {
      if (!context.access?.isScoped(c.req.raw) || !context.ordinaryCreation)
        return errorResponse(403, "An ordinary session credential is required");
      try {
        return context.ordinaryCreation.handle(c.req.raw, await readJson(c), c.req.param("sessionId"));
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
    })
    .get("/:sessionId", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      const session = await context.interactions.warmSession(sessionId);
      if (!session) return errorResponse(404, "Session not found");
      return jsonResponse({ session });
    })
    .post("/:sessionId/fork", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      let input;
      try {
        input = parseForkSessionRequest(await readJson(c));
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
      try {
        const session = context.commands.forkSession(sessionId, sessionForkInput(input));
        return jsonResponse({ session }, 201);
      } catch (error) {
        return applicationErrorResponse(error, 404);
      }
    })
    .patch("/:sessionId", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      let input;
      try {
        input = parseUpdateSessionRequest(await readJson(c));
      } catch (error) {
        return protocolValidationErrorResponse(error);
      }
      try {
        const session = await context.commands.updateSession(sessionId, sessionUpdateInput(input));
        return jsonResponse({ session });
      } catch (error) {
        return applicationErrorResponse(
          error,
          sessionMutationErrorStatus(error),
        );
      }
    })
    .post("/:sessionId/worktree-cleared", async (c) => {
      let input;
      try { input = parseClearSessionWorktreeBindingRequest(await readJson(c)); }
      catch (error) { return protocolValidationErrorResponse(error); }
      try { return jsonResponse({ session: await context.commands.clearWorktreeBinding(c.req.param("sessionId"), sessionClearWorktreeInput(input)) }); }
      catch (error) { return applicationErrorResponse(error, sessionMutationErrorStatus(error)); }
    })
    .get("/:sessionId/state", (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      const denied = context.access?.checkViewTarget(c.req.raw, sessionId);
      if (denied) return denied;
      try {
        const snapshot = context.queries.getSessionState(sessionId);
        return jsonResponse({ ...snapshot, parts: snapshot.parts.map(c.req.query("partView") === "summary" ? summarizePart : publicPart) });
      } catch (error) {
        return errorResponse(
          sessionMutationErrorStatus(error),
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .delete("/:sessionId", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      try {
        const session = await context.commands.archiveSessionTree(sessionId);
        return jsonResponse({ session });
      } catch (error) {
        return applicationErrorResponse(error, 404);
      }
    })
    .delete("/:sessionId/hard", async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      try {
        const deletedSessionIds =
          await context.commands.deleteSessionTree(sessionId);
        return jsonResponse({ deletedSessionIds });
      } catch (error) {
        return applicationErrorResponse(error, 404);
      }
    })
    .get("/:sessionId/messages", (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      try {
        const messages = context.queries.listMessages(sessionId, {
          afterSeq: readCursor(c),
          limit: readLimit(c.req.query("limit")),
        });
        return jsonResponse({ messages });
      } catch (error) {
        return errorResponse(
          404,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/:sessionId/parts", (c) => {
      const sessionId = c.req.param("sessionId");
      if (!sessionId) return errorResponse(400, "sessionId is required");
      try {
        const parts = context.queries.listMessageParts(sessionId, {
          afterSeq: readCursor(c),
          messageId: c.req.query("messageId") ?? undefined,
          limit: readLimit(c.req.query("limit")),
        });
        return jsonResponse({ parts: parts.map(c.req.query("partView") === "summary" ? summarizePart : publicPart) });
      } catch (error) {
        return errorResponse(
          404,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/:sessionId/messages/:messageId/parts/:partId", (c) => {
      try {
        const { sessionId, messageId, partId } = c.req.param();
        const denied = context.access?.checkViewTarget(c.req.raw, sessionId);
        if (denied) return denied;
        const part = context.queries.getMessagePart(sessionId, messageId, partId);
        if (part?.sessionId !== sessionId || part.messageId !== messageId || part.id !== partId) {
          return errorResponse(404, "Message part unavailable");
        }
        const detail = publicPart(part);
        const image = readGeneratedImage(part);
        const response = jsonResponse({ part: image ? { ...detail, output: image } : detail });
        if (part.type === "text" && part.metadata.generatedImage === true) {
          response.headers.set("cache-control", "private, no-store");
        }
        return response;
      } catch {
        return errorResponse(404, "Message part unavailable");
      }
    });
}
