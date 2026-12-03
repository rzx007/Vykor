import { Hono } from "hono";
import { verifyOrdinaryDirectory } from "../../application/projects/ordinary-workspace.js";
import type { SessionCommandService } from "../../application/session/session-command-service.js";
import type { SessionQueryService } from "../../application/session/session-query-service.js";
import { SessionAccessDenied, sessionSidebarRecord, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, readJson } from "../support.js";

const temporaryId = /^temporary-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function createAuxiliarySessionRoutes({ access, queries, commands, libraryId, resolveSettings }: {
  access: SessionAccess;
  queries: Pick<SessionQueryService, "getSession">;
  commands: Pick<SessionCommandService, "createSession" | "forkSession" | "deleteSessionTree">;
  libraryId: string;
  resolveSettings(cwd: string): Promise<Record<string, unknown>>;
}): Hono {
  const deleting = new Set<string>();
  const checkLibrary = (request: Request, expected: unknown, clientID: unknown) => access.checkClient(request, clientID) ??
    (expected !== libraryId ? errorResponse(409, "Session library has changed") : undefined);
  const fail = (error: unknown) => error instanceof SessionAccessDenied ? error.response : applicationErrorResponse(error, 409);
  const authorizeExisting = (request: Request, id: string, parentId?: string, projectId?: string) => {
    const owner = access.temporaryOwner(request, id);
    if (owner && (owner.parentId !== parentId || (projectId && owner.projectId !== projectId)))
      return errorResponse(403, "Temporary session is outside the credential scope");
    if (parentId) return access.checkTarget(request, parentId);
    const project = owner?.projectId ?? projectId;
    if (project && !access.creationProject(request, project))
      return errorResponse(403, "Workspace is outside the credential scope");
  };
  const current = (request: Request, id: string) => {
    const session = queries.getSession(id);
    if (!session || !access.temporaryOwner(request, id)) return;
    return access.checkTemporaryTarget(request, id) ?? jsonResponse({ status: "created", session: sessionSidebarRecord(session) }, 201);
  };

  return new Hono()
    .post("/temporary", async c => {
      const request = c.req.raw;
      try {
        const { id, libraryID, clientID, projectId, ...extra } = await readJson(c);
        const rejected = access.checkAdmission(request) ?? checkLibrary(request, libraryID, clientID);
        if (rejected) return rejected;
        if (Object.keys(extra).length || typeof id !== "string" || !temporaryId.test(id) ||
          typeof projectId !== "string" || !projectId)
          return errorResponse(400, "Invalid temporary session creation parameters");
        const project = access.creationProject(request, projectId);
        if (!project) return errorResponse(403, "Workspace is outside the credential scope");
        const denyOwner = authorizeExisting(request, id, undefined, projectId);
        if (denyOwner) return denyOwner;
        const prior = current(request, id);
        if (prior) return prior;
        if (access.temporaryOwner(request, id)) return errorResponse(409, "The original temporary session is no longer available");
        await verifyOrdinaryDirectory(project.path);
        const settings = await resolveSettings(project.path);
        const denied = access.checkAdmission(request) ?? checkLibrary(request, libraryID, clientID) ?? authorizeExisting(request, id, undefined, projectId);
        if (denied) return denied;
        const concurrent = current(request, id);
        if (concurrent) return concurrent;
        if (access.temporaryOwner(request, id) || queries.getSession(id) ||
          access.creationProject(request, projectId)?.path !== project.path)
          return errorResponse(409, "The temporary session or its workspace has changed");
        if (typeof settings.model !== "string" || !settings.model || settings.modelDisabled === true)
          return errorResponse(409, "No enabled model is configured");
        const session = commands.createSession({ id, storage: "memory", projectId, cwd: project.path, model: settings.model });
        access.rememberTemporary(request, session);
        return jsonResponse({ status: "created", session: sessionSidebarRecord(session) }, 201);
      } catch (error) { return fail(error); }
    })
    .post("/:parentId/side-chat", async c => {
      const request = c.req.raw;
      const parentId = c.req.param("parentId");
      try {
        const { id, libraryID, clientID, ...extra } = await readJson(c);
        const denied = access.checkAdmission(request) ?? checkLibrary(request, libraryID, clientID) ?? access.checkTarget(request, parentId);
        if (denied) return denied;
        if (Object.keys(extra).length || typeof id !== "string" || !temporaryId.test(id))
          return errorResponse(400, "Invalid side chat creation parameters");
        const denyOwner = authorizeExisting(request, id, parentId);
        if (denyOwner) return denyOwner;
        const prior = current(request, id);
        if (prior) return prior;
        if (access.temporaryOwner(request, id) || queries.getSession(id))
          return errorResponse(409, "The original temporary session is no longer available");
        const parent = queries.getSession(parentId);
        if (!parent || parent.status === "archived" || parent.status === "closing" ||
          (parent.storage === "memory" && parent.parentId))
          return errorResponse(409, "The parent cannot open a side chat");
        const session = commands.forkSession(parentId, { id, storage: "memory", copyHistory: false });
        access.rememberTemporary(request, session);
        return jsonResponse({ status: "created", session: sessionSidebarRecord(session) }, 201);
      } catch (error) { return fail(error); }
    })
    .get("/:sessionId/temporary/status", c => {
      const request = c.req.raw;
      const id = c.req.param("sessionId");
      const parentId = c.req.query("parentId");
      const denied = checkLibrary(request, c.req.query("libraryID"), c.req.query("clientID")) ?? authorizeExisting(request, id, parentId);
      if (denied) return denied;
      if (!temporaryId.test(id)) return errorResponse(400, "Invalid temporary session ID");
      const owner = access.temporaryOwner(request, id);
      if (!owner) return jsonResponse({ status: "unknown" });
      if (deleting.has(id)) return jsonResponse({ status: "destroying" });
      const session = queries.getSession(id);
      if (!session) return jsonResponse({ status: "destroyed" });
      return access.checkTemporaryTarget(request, id) ?? jsonResponse({ status: "created", session: sessionSidebarRecord(session) });
    })
    .post("/:sessionId/temporary/destroy", async c => {
      const request = c.req.raw;
      const id = c.req.param("sessionId");
      try {
        const { libraryID, clientID, parentId, ...extra } = await readJson(c);
        if (Object.keys(extra).length || !temporaryId.test(id) ||
          parentId !== undefined && typeof parentId !== "string")
          return errorResponse(400, "Invalid temporary session destruction parameters");
        const authorize = () => checkLibrary(request, libraryID, clientID) ?? authorizeExisting(request, id, parentId);
        const denied = access.checkAdmission(request) ?? authorize();
        if (denied) return denied;
        if (!access.temporaryOwner(request, id)) return errorResponse(403, "Temporary session is outside the credential scope");
        if (deleting.has(id)) return errorResponse(409, "Temporary session destruction is being verified");
        if (!queries.getSession(id)) return jsonResponse({ status: "destroyed" });
        const targetDenied = access.checkTemporaryTarget(request, id);
        if (targetDenied) return targetDenied;
        deleting.add(id);
        try {
          const checkTree = access.temporaryTreeGuard(request, id);
          const guard = () => {
            const denied = authorize();
            if (denied) throw new SessionAccessDenied(denied);
            checkTree();
          };
          await commands.deleteSessionTree(id, guard);
          return authorize() ?? jsonResponse({ status: "destroyed" });
        } finally { deleting.delete(id); }
      } catch (error) {
        return fail(error);
      }
    });
}
