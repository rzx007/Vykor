import { isAbsolute, resolve } from "node:path";

import type { ManagedProjectInspection, ManagedProjectRecord, ProjectRecord } from "@vykor/protocol";
import { Hono } from "hono";

import type { ProjectApplicationService } from "../../application/projects/project-application-service.js";
import { changeProjectBranch, readProjectGit, workspaceDirectoryAvailable, type WorkspaceGitEnvironment } from "../../application/projects/workspace-git.js";
import { errorResponse, jsonResponse, readJson } from "../support.js";

export function createProjectRoutes(
  projects: ProjectApplicationService,
  workspaceEnvironment: (path: string) => Promise<WorkspaceGitEnvironment>,
): Hono {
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
  const inspect = async ({ path, environment }: Awaited<ReturnType<typeof directory>>): Promise<ManagedProjectInspection> => {
    const [project, git] = await Promise.all([projects.inspect(path), readProjectGit(path, environment)]);
    return { project: { ...project, available: await workspaceDirectoryAvailable(project.path, environment) }, ...git };
  };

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
        return jsonResponse(await inspect(await directory(body.path)));
      } catch (error) {
        return errorResponse(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/git", async c => {
      try {
        const { path, environment } = await directory(c.req.query("path"));
        return jsonResponse(await readProjectGit(path, environment));
      } catch (error) { return errorResponse(400, error instanceof Error ? error.message : String(error)); }
    })
    .post("/branches/:action", async c => {
      const action = c.req.param("action");
      if (action !== "checkout" && action !== "create") return errorResponse(404, "Project branch operation not found");
      let target: Awaited<ReturnType<typeof directory>>;
      try {
        const body = await readJson(c);
        target = await directory(body.path);
        await changeProjectBranch(target.path, target.environment, body.branch, action === "create");
      } catch (error) { return errorResponse(400, error instanceof Error ? error.message : String(error)); }
      try { return jsonResponse(await inspect(target)); }
      catch { return jsonResponse({ code: "project_branch_changed", error: "Git 分支已切换，请重新核对该仓库的当前状态。" }, 500); }
    })
    .patch("/:projectId", async (c) => {
      const body = (await readJson(c)) as Record<string, unknown>;
      try {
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
              c.req.param("projectId"),
              typeof body.defaultShell === "string" ? body.defaultShell : null,
            )
          : typeof body.name === "string"
            ? projects.rename(c.req.param("projectId"), body.name)
            : typeof body.pinned === "boolean"
              ? projects.setPinned(c.req.param("projectId"), body.pinned)
              : null;
        return project
          ? jsonResponse({ project: await present(project) })
          : errorResponse(400, "name, pinned or defaultShell is required");
      } catch (error) {
        return errorResponse(
          404,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/:projectId/rebind", async (c) => {
      const body = await readJson(c);
      try {
        const { path } = await directory(body.path);
        return jsonResponse({
          project: await present(await projects.rebind(c.req.param("projectId"), path)),
        });
      } catch (error) {
        return errorResponse(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .delete("/:projectId", async (c) => {
      try {
        return jsonResponse({
          project: await present(projects.archive(c.req.param("projectId"))),
        });
      } catch (error) {
        return errorResponse(
          404,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
}
