import { ProtocolValidationError } from "@vykor/protocol";
import { Hono } from "hono";

import type { TaskWorktreeService } from "../../application/projects/task-worktrees.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, protocolValidationErrorResponse, readJson } from "../support.js";

export function createTaskWorktreeRoutes(
  worktrees: Pick<TaskWorktreeService, "list" | "cleanup" | "setDisposable">,
  access: SessionAccess,
  tokenConfigured: boolean,
): Hono {
  const routes = new Hono();
  const scope = (request: Request) => ({
    allowsProject: (id: string) => !access.isScoped(request) ||
      access.scopedProjects(request).some(project => project.id === id),
    assertCurrent: () => {
      const denied = access.checkLifetime(request);
      if (denied) throw new SessionAccessDenied(denied);
      request.signal.throwIfAborted();
    },
  });

  routes.onError(error => {
    if (error instanceof SessionAccessDenied) return error.response;
    if (error instanceof ProtocolValidationError || error instanceof SyntaxError)
      return protocolValidationErrorResponse(error);
    return applicationErrorResponse(error, 409);
  });
  routes.use("*", async (_c, next) => {
    if (!tokenConfigured) return errorResponse(401, "Worktree maintenance requires an authenticated daemon");
    await next();
  });
  routes.get("/", async c => jsonResponse({ worktrees: await worktrees.list(scope(c.req.raw)) }));
  routes.post("/:id/cleanup", async c => {
    const id = worktreeId(c.req.param("id"));
    if (Object.keys(await readJson(c, undefined, 1024)).length)
      throw new ProtocolValidationError("Cleanup accepts only the worktree ID");
    return jsonResponse(await worktrees.cleanup(id, scope(c.req.raw)));
  });
  routes.patch("/:id/disposable", async c => {
    const id = worktreeId(c.req.param("id"));
    const body = await readJson(c, undefined, 1024);
    if (Object.keys(body).length !== 1 || typeof body.disposable !== "boolean")
      throw new ProtocolValidationError("A disposable boolean is required", "disposable");
    await worktrees.setDisposable(id, body.disposable, scope(c.req.raw));
    return c.body(null, 204);
  });
  return routes;
}

function worktreeId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id))
    throw new ProtocolValidationError("Invalid worktree ID", "id");
  return id;
}
