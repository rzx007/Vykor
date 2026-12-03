import { SettingsConflictError } from "@vykor/host-config";
import type { PersonalizationManagementSnapshot, UpdatePersonalizationInput } from "@vykor/protocol";
import { Hono } from "hono";

import { saveMemoryConfiguration, type inspectPersonalizationSettings } from "../../application/personalization/personalization-settings.js";
import { isDaemonDirectory } from "../../application/projects/project-application-service.js";
import type { MemoryService } from "../../application/settings-api.js";
import { ApplicationError } from "../../shared/application-error.js";
import { applicationErrorResponse, jsonResponse, readJson } from "../support.js";

export function createPersonalizationSettingsRoutes(context: {
  project(projectId: string): { id: string; path: string; archivedAt?: number } | undefined;
  inspect(cwd?: string): ReturnType<typeof inspectPersonalizationSettings>;
  memory: MemoryService;
  refreshSettings(): Promise<unknown>;
}): Hono {
  const checkProject = (project: NonNullable<ReturnType<typeof context.project>>) => {
    const current = context.project(project.id);
    if (!current || current.archivedAt !== undefined || current.path !== project.path)
      throw new ApplicationError(409, "选定项目已变化，请重新读取后保存。");
  };
  const currentProject = async (projectId: unknown) => {
    if (projectId === undefined) return undefined;
    if (typeof projectId !== "string" || !projectId.trim()) throw new ApplicationError(400, "请选择有效项目。");
    const project = context.project(projectId);
    if (!project || project.archivedAt !== undefined) throw new ApplicationError(404, "选定项目不存在，请重新选择。");
    if (!await isDaemonDirectory(project.path)) throw new ApplicationError(400, "选定项目目录在后台不可用。");
    checkProject(project);
    return project;
  };
  const snapshot = async (project?: NonNullable<ReturnType<typeof context.project>>): Promise<PersonalizationManagementSnapshot> => {
    const [configuration, memories] = await Promise.all([
      context.inspect(project?.path),
      project ? context.memory.list({ cwd: project.path }) : undefined,
    ]);
    if (project) checkProject(project);
    return {
      ...configuration,
      projectId: project?.id,
      projectPath: project?.path,
      directory: memories?.directory,
      entries: memories?.entries ?? [],
      managementAvailable: Boolean(context.memory.update && context.memory.clear),
    };
  };

  return new Hono()
    .get("/personalization", async c => {
      try { return jsonResponse(await snapshot(await currentProject(c.req.query("projectId")))); }
      catch (error) { return applicationErrorResponse(error, 400); }
    })
    .patch("/personalization", async c => {
      let project: Awaited<ReturnType<typeof currentProject>>;
      try {
        const body = await readJson(c);
        project = await currentProject(body.projectId);
        const expected = body.expected;
        if (expected !== null && (!expected || typeof expected !== "object" || Array.isArray(expected)))
          throw new ApplicationError(400, "保存必须提供读取时的记忆配置。");
        const target = project;
        await saveMemoryConfiguration({ cwd: target?.path, value: body.value as UpdatePersonalizationInput["value"], expected,
          checkProject: target ? () => checkProject(target) : undefined });
      } catch (error) {
        return applicationErrorResponse(error, error instanceof SettingsConflictError ? 409 : 400);
      }
      try {
        await context.refreshSettings();
        return jsonResponse(await snapshot(project));
      } catch {
        return jsonResponse({ code: "personalization_saved", error: "记忆配置已保存，但后台刷新失败。请重新读取后继续编辑。" }, 500);
      }
    });
}
