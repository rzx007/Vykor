import { isAbsolute, resolve } from "node:path";

import type { ManagedProjectInspection, ManagedProjectRecord, ProjectRecord } from "@vykor/protocol";
import { Hono } from "hono";

import type { ProjectApplicationService } from "../../application/projects/project-application-service.js";
import { changeProjectBranch, GitRepositoryOutsideProject, readProjectGit, workspaceDirectoryAvailable, type WorkspaceGitEnvironment } from "../../application/projects/workspace-git.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import { errorResponse, jsonResponse, readJson } from "../support.js";

export function createProjectRoutes(
  projects: ProjectApplicationService,
  workspaceEnvironment: (path: string) => Promise<WorkspaceGitEnvironment>,
  access: SessionAccess,
): Hono {
  const assertCurrent = (request: Request) => {
    if (!access.isScoped(request)) return;
    const denied = access.checkLifetime(request) ?? access.checkAdmission(request);
    if (denied) throw new SessionAccessDenied(denied);
  };
  const assertProject = (request: Request, id: string) => {
    assertCurrent(request);
    if (access.isScoped(request) && !access.creationProject(request, id))
      throw new SessionAccessDenied(errorResponse(403, "The Desktop credential does not allow this project"));
  };
  const gitScope = (request: Request, path: string) => {
    const exactRoot = access.restrictsDesktopProjects(request);
    return {
      exactRoot,
      assertCurrent: () => {
        assertCurrent(request);
        if (exactRoot && !access.permitsDesktopProjectPath(request, path))
          throw new SessionAccessDenied(errorResponse(403, "The Desktop credential does not allow this project directory"));
      },
    };
  };
  const present = async (project: ProjectRecord): Promise<ManagedProjectRecord> => {
    const environment = await workspaceEnvironment(project.path).catch(() => undefined);
    return { ...project, available: environment !== undefined && await workspaceDirectoryAvailable(project.path, environment) };
  };
  const directory = async (value: unknown) => {
    if (typeof value !== "string" || !isAbsolute(value)) throw new Error("请输入后台可用的绝对项目路径。");
    const path = resolve(value);
    const environment = await workspaceEnvironment(path);
    if (!await workspaceDirectoryAvailable(path, environment)) throw new Error("项目目录在后台执行环境中不可用。");
    return { path, environment };
  };
  const inspect = async (request: Request, { path, environment }: Awaited<ReturnType<typeof directory>>): Promise<ManagedProjectInspection> => {
    const scope = gitScope(request, path);
    const git = await readProjectGit(path, environment, scope);
    const project = await projects.inspect(path, scope.assertCurrent);
    return { project: { ...project, available: await workspaceDirectoryAvailable(project.path, environment) }, ...git };
  };
  const projectError = (error: unknown, status = 400) => error instanceof SessionAccessDenied ? error.response :
    errorResponse(error instanceof GitRepositoryOutsideProject ? 403 : status, error instanceof Error ? error.message : String(error));

  return new Hono()
    .get("/", async (c) =>
      jsonResponse({
        projects: await Promise.all(projects.list({
          includeArchived: c.req.query("includeArchived") === "true",
        }).map(present)),
      }),
    )
    .post("/inspect", async (c) => {
      const body = await readJson(c);
      try {
        return jsonResponse(await inspect(c.req.raw, await directory(body.path)));
      } catch (error) {
        return projectError(error);
      }
    })
    .get("/git", async c => {
      try {
        const { path, environment } = await directory(c.req.query("path"));
        return jsonResponse(await readProjectGit(path, environment, gitScope(c.req.raw, path)));
      } catch (error) { return projectError(error); }
    })
    .post("/branches/:action", async c => {
      const action = c.req.param("action");
      if (action !== "checkout" && action !== "create") return errorResponse(404, "Project branch operation not found");
      let target: Awaited<ReturnType<typeof directory>>;
      try {
        const body = await readJson(c);
        target = await directory(body.path);
        await changeProjectBranch(target.path, target.environment, body.branch, action === "create", gitScope(c.req.raw, target.path));
      } catch (error) { return projectError(error); }
      try { return jsonResponse(await inspect(c.req.raw, target)); }
      catch { return jsonResponse({ code: "project_branch_changed", error: "Git 分支已切换，请重新核对该仓库的当前状态。" }, 500); }
    })
    .patch("/:projectId", async (c) => {
      const body = (await readJson(c)) as Record<string, unknown>;
      try {
        const id = c.req.param("projectId");
        assertProject(c.req.raw, id);
        const hasDefaultShell = Object.prototype.hasOwnProperty.call(body, "defaultShell");
        if (
          hasDefaultShell &&
          body.defaultShell !== null &&
          typeof body.defaultShell !== "string"
        ) {
          return errorResponse(400, "defaultShell must be a string or null");
        }
        const project = hasDefaultShell
          ? projects.setDefaultShell(
              id,
              typeof body.defaultShell === "string" ? body.defaultShell : null,
            )
          : typeof body.name === "string"
            ? projects.rename(id, body.name)
            : typeof body.pinned === "boolean"
              ? projects.setPinned(id, body.pinned)
              : null;
        return project
          ? jsonResponse({ project: await present(project) })
          : errorResponse(400, "name, pinned or defaultShell is required");
      } catch (error) {
        return projectError(error, 404);
      }
    })
    .post("/:projectId/rebind", async (c) => {
      const body = await readJson(c);
      try {
        const { path } = await directory(body.path);
        const id = c.req.param("projectId");
        return jsonResponse({
          project: await present(await projects.rebind(id, path, () => assertProject(c.req.raw, id))),
        });
      } catch (error) {
        return projectError(error);
      }
    })
    .delete("/:projectId", async (c) => {
      try {
        const id = c.req.param("projectId");
        assertProject(c.req.raw, id);
        return jsonResponse({
          project: await present(projects.archive(id)),
        });
      } catch (error) {
        return projectError(error, 404);
      }
    });
}
