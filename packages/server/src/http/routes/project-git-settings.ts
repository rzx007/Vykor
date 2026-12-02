import { createHash } from "node:crypto";
import { ProtocolValidationError, type ProjectGitSettings, type ProjectGitSettingsInput } from "@vykor/protocol";
import { Hono } from "hono";
import { detectGit, gitConfigInProject, gitIdentityConfigLocation, gitIdentityErrorMessage, gitIdentityProjectRoot, pinGitIdentityEnvironment, readGitIdentity, readGitProjectDirectory, runIdentityGit, writeGitIdentity, type GitIdentityEnvironment } from "../../application/projects/git-identity.js";
import { relative } from "node:path";
import type { ProjectApplicationService } from "../../application/projects/project-application-service.js";
import { ApplicationError } from "../../shared/application-error.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, protocolValidationErrorResponse, readJson } from "../support.js";

export function createProjectGitSettingsRoutes(options: {
  projects: ProjectApplicationService;
  access: SessionAccess;
  libraryID: string;
  tokenConfigured: boolean;
  agentEnvironment(cwd?: string): Promise<Omit<GitIdentityEnvironment, "signal">>;
  assertWriteReady(): void;
}): Hono {
  const routes = new Hono();
  const requireDesktop = (request: Request) => {
    if (!options.tokenConfigured) return errorResponse(401, "Git settings require an authenticated daemon");
    if (!options.access.isDesktopPlatformRequest(request))
      return errorResponse(403, "Git settings require an active Desktop document");
  };
  routes.onError(error => {
    if (error instanceof SessionAccessDenied) return error.response;
    if (error instanceof ProtocolValidationError || error instanceof SyntaxError) return protocolValidationErrorResponse(error);
    if (error instanceof Error && "cmd" in error) return errorResponse(409, gitIdentityErrorMessage(error));
    return applicationErrorResponse(error, 409);
  });

  async function selection(request: Request, input: ProjectGitSettingsInput) {
    const checkLifetime = () => {
      const denied = options.access.checkLifetime(request);
      if (denied) throw new SessionAccessDenied(denied);
      request.signal.throwIfAborted();
    };
    checkLifetime();
    const restricted = options.access.restrictsDesktopProjects(request);
    if (restricted && (!input.projectId || !options.access.creationProject(request, input.projectId)))
      throw new SessionAccessDenied(errorResponse(403, "当前窗口未获准访问选定的 Git 设置范围。"));
    const project = input.projectId ? options.projects.list().find(project => project.id === input.projectId) : undefined;
    if (input.projectId && !project) throw new ApplicationError(404, "选定项目已不可用。");
    const agent = await pinGitIdentityEnvironment({ ...await options.agentEnvironment(project?.path), signal: request.signal });
    const environment = input.environment === agent.kind ? agent : await pinGitIdentityEnvironment({
      kind: input.environment, distribution: input.environment === "wsl" ? agent.distribution : undefined, signal: request.signal,
    });
    const root = project ? await readGitProjectDirectory(project.path) : undefined;
    const cwd = root?.cwd;
    const [projectConfig, globalConfig, scopedGitRoot] = await Promise.all([
      cwd ? gitIdentityConfigLocation("project", cwd, environment).catch(() => undefined) : undefined,
      environment.kind === "wsl" && !restricted ? gitIdentityConfigLocation("global", undefined, environment).catch(() => undefined) : undefined,
      cwd && restricted ? gitIdentityProjectRoot(cwd, environment).catch(() => undefined) : undefined,
    ]);
    if (scopedGitRoot && cwd && (relative(cwd, scopedGitRoot) !== "" || !projectConfig || !gitConfigInProject(cwd, projectConfig[1])))
      throw new SessionAccessDenied(errorResponse(403, "Git 仓库和配置须位于已登记项目目录内。"));
    const target = createHash("sha256").update(JSON.stringify([
      options.libraryID, project?.id, project?.path, cwd, root?.identity,
      environment.kind, environment.distribution, projectConfig, globalConfig,
      Object.entries(environment.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ])).digest("hex");
    checkLifetime();
    return { project, cwd, agent, environment, restricted, target, projectConfig, globalConfig, scopedGitRoot, checkLifetime };
  }

  async function snapshot(active: Awaited<ReturnType<typeof selection>>): Promise<ProjectGitSettings> {
    const { cwd, project, agent, environment, restricted, target } = active;
    const errors: string[] = [];
    const recordError = (error: unknown) => { errors.push(gitIdentityErrorMessage(error)); return null; };
    const [agentGit, repository, globalIdentity] = await Promise.all([
      detectGit(agent),
      restricted ? Boolean(active.scopedGitRoot) : cwd ? runIdentityGit(["rev-parse", "--is-inside-work-tree"], cwd, environment)
        .then(value => value.trim() === "true", error => { recordError(error); return false; }) : false,
      environment.kind === "wsl" && !restricted ? readGitIdentity("global", undefined, environment).catch(recordError) : null,
    ]);
    const projectIdentity = repository ? await readGitIdentity("project", cwd, environment).catch(recordError) : null;
    active.checkLifetime();
    return { target, agentGit, agentEnvironmentSource: "后台实际运行环境", projectPath: project?.path,
      repository, identityEnvironment: environment.kind, globalIdentity, projectIdentity, errors };
  }

  routes.get("/settings", async c => requireDesktop(c.req.raw) ??
    jsonResponse(await snapshot(await selection(c.req.raw, parseSelection(c.req.query())))));
  routes.patch("/identity", async c => {
    const denied = requireDesktop(c.req.raw);
    if (denied) return denied;
    const body = await readJson(c, undefined, 16_384);
    const input = parseSelection(body);
    const { scope, name, email, expectedName, expectedEmail, target } = body;
    if ((scope !== "project" && scope !== "global") || typeof name !== "string" || typeof email !== "string" ||
        typeof expectedName !== "string" || typeof expectedEmail !== "string" || typeof target !== "string")
      throw new ProtocolValidationError("请输入提交身份与原设置。");
    options.assertWriteReady();
    const active = await selection(c.req.raw, input);
    if (scope === "global" && (active.restricted || active.environment.kind !== "wsl"))
      throw new SessionAccessDenied(errorResponse(403, "只能通过后台保存全库授权的 WSL 全局 Git 身份。"));
    if (scope === "project" && !active.cwd) throw new ProtocolValidationError("请明确选择要修改的项目。");
    if (active.target !== target) throw new ApplicationError(409, "原库、项目目录或 Git 环境已变化，请重新读取。");
    if (active.environment.kind === "wsl" && !active.environment.distribution)
      throw new ApplicationError(409, "无法核对当前 WSL 发行版。");
    const cwd = scope === "project" ? active.cwd : undefined;
    const config = scope === "project" ? active.projectConfig : active.globalConfig;
    if (!config) throw new ApplicationError(409, "无法核对当前 Git 配置位置。");
    const [configPath, configTarget] = config;
    if (cwd && !gitConfigInProject(cwd, configTarget))
      throw new SessionAccessDenied(errorResponse(403, "Git 配置不在已登记项目目录内。"));
    await writeGitIdentity({ scope, name, email, expectedName, expectedEmail }, cwd, active.environment, async (configured, targetFile) => {
      options.assertWriteReady();
      const current = await selection(c.req.raw, input);
      if (current.target !== target || configured !== configPath || targetFile !== configTarget)
        throw new ApplicationError(409, "项目或 Git 配置位置已变化，请重新读取。");
      current.checkLifetime();
    });
    return jsonResponse(await snapshot(active));
  });
  return routes;
}

function parseSelection(input: Record<string, unknown>): ProjectGitSettingsInput {
  if ((input.environment !== "native" && input.environment !== "wsl") ||
      (input.projectId !== undefined && (typeof input.projectId !== "string" || !input.projectId || input.projectId.length > 256)))
    throw new ProtocolValidationError("请选择有效项目和 Git 环境。");
  return { environment: input.environment, projectId: input.projectId };
}
