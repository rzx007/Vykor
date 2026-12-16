import { errorResponse } from "../support.js";
import type { SessionAccess } from "./session-access.js";

type ReadTarget = (field: string) => Promise<unknown>;
type TargetCheck = (access: SessionAccess, request: Request, match: RegExpExecArray, readTarget: ReadTarget) =>
  Response | undefined | Promise<Response | undefined>;

/** Operations and target checks for a registered Desktop document. */
const desktopPlatformOperations: readonly [methods: readonly string[], path: RegExp, check?: TargetCheck][] = [
  [["GET"], /^\/projects\/git$/, (access, request, _match, readTarget) => checkDirectory(access, request, readTarget, "path")],
  [["GET"], /^\/projects\/git\/settings$/],
  [["PATCH"], /^\/projects\/git\/identity$/],
  [["POST"], /^\/projects\/(?:inspect|branches\/(?:create|checkout))$/, (access, request, _match, readTarget) =>
    access.restrictsDesktopProjects(request) ? checkDirectory(access, request, readTarget, "path") : undefined],
  [["POST"], /^\/projects\/([^/]+)\/rebind$/, (access, request, match) => access.restrictsDesktopProjects(request)
    ? errorResponse(403, "更改项目目录需要全部项目的桌面授权。") : checkProject(access, request, match)],
  [["PATCH", "DELETE"], /^\/projects\/([^/]+)$/, checkProject],
  [["GET"], /^\/worktrees$/],
  [["POST"], /^\/worktrees\/[^/]+\/cleanup$/],
  [["PATCH"], /^\/worktrees\/[^/]+\/disposable$/],
  [["GET"], /^\/terminals(?:\/stream|\/[^/]+(?:\/output)?)?$/],
  [["POST"], /^\/terminals\/[^/]+\/(?:input|resize)$/],
  [["DELETE"], /^\/terminals\/[^/]+$/],
  [["GET"], /^\/schedules\/(?:status|tasks|runs|activity)$/],
  [["POST"], /^\/schedules\/tasks$/],
  [["GET", "POST"], /^\/schedules\/task-requests\/[^/]+$/],
  [["PATCH", "DELETE"], /^\/schedules\/tasks\/[^/]+$/],
  [["POST"], /^\/schedules\/tasks\/[^/]+\/run$/],
  [["GET"], /^\/schedules\/tasks\/[^/]+\/run-requests\/[^/]+$/],
  [["PATCH"], /^\/schedules\/runs\/[^/]+\/read$/],
  [["GET"], /^\/attachments\/storage$/, requireWholeLibrary],
  [["POST"], /^\/attachments\/storage\/actions$/, requireWholeLibrary],
  [["GET"], /^\/git\/(?:workspace|changes|file-diff)$/, checkSession],
  [["GET"], /^\/sessions\/([^/]+)\/plugin-apps\/catalog$/, checkSession],
  [["GET"], /^\/mcp\/configuration(?:\/export)?$/],
  [["POST"], /^\/mcp\/configuration\/servers$/],
  [["GET", "PATCH", "DELETE"], /^\/mcp\/configuration\/servers\/[^/]+$/],
  [["PUT"], /^\/mcp\/configuration\/servers\/[^/]+\/enabled$/],
  [["POST"], /^\/mcp\/[^/]+\/oauth\/(?:login|logout)$/],
  [["GET"], /^\/mcp\/[^/]+\/oauth\/requests\/[^/]+$/],
  [["GET", "DELETE"], /^\/mcp\/oauth\/operations\/[^/]+$/],
  [["GET"], /^\/plugins(?:\/marketplace\/catalog)?$/],
  [["POST"], /^\/plugins\/[^/]+\/(?:enable|disable)$/],
  [["DELETE"], /^\/plugins\/[^/]+$/],
  [["POST"], /^\/plugins\/marketplace\/(?:sources|preview|cancel|install)$/],
  [["PATCH", "DELETE"], /^\/plugins\/marketplace\/sources\/[^/]+$/],
  [["GET"], /^\/plugins\/marketplace\/operations\/[^/]+$/],
  [["POST"], /^\/plugins\/(?:archive|git)\/(?:preview|install)$/],
  [["GET"], /^\/skills(?:\/marketplace)?$/],
  [["POST"], /^\/skills\/marketplace\/install$/],
  [["DELETE"], /^\/skills\/[^/]+$/],
  [["GET"], /^\/channels\/(?:feishu|runtime\/status)$/],
  [["PATCH", "DELETE"], /^\/channels\/feishu$/],
  [["POST"], /^\/channels\/(?:feishu\/(?:connect|allow)|runtime\/(?:start|stop))$/],
  [["DELETE"], /^\/channels\/feishu\/allow\/[^/]+$/],
  [["GET", "POST", "DELETE"], /^\/channels\/feishu\/registration$/],
  [["GET"], /^\/channels\/feishu\/registration\/requests\/[^/]+$/],
  [["GET", "PATCH"], /^\/settings\/preferences$/],
  [["GET", "PATCH"], /^\/settings\/runtime-environment$/, checkEnvironment],
  [["GET", "PATCH"], /^\/settings\/personalization$/, checkPersonalization],
  [["GET", "PATCH"], /^\/settings\/(?:global-instructions|personal-memory)$/],
  [["GET", "PATCH"], /^\/settings\/portable$/, requireWholeLibrary],
  [["POST"], /^\/settings\/portable\/preview$/, requireWholeLibrary],
  [["GET"], /^\/settings\/permissions$/, checkEnvironment],
  [["POST"], /^\/settings\/runtime-environment\/check$/, checkEnvironment],
  [["GET"], /^\/(?:providers(?:\/configuration)?|auth\/provider-connections|models|permissions\/approvals\/summary)$/],
  [["POST"], /^\/permissions\/approvals\/[^/]+\/revoke$/],
  [["GET", "PATCH"], /^\/providers\/default-model$/],
  [["GET", "POST"], /^\/providers\/connection-test$/],
  [["POST"], /^\/(?:auth\/login|providers\/(?:custom|catalog\/[^/]+\/connect|[^/]+\/removal))$/],
  [["PATCH"], /^\/providers\/(?:catalog|custom)\/[^/]+$/],
  [["PATCH", "DELETE"], /^\/memory\/[^/]+$/, checkMemory],
  [["POST"], /^\/memory\/clear$/, checkMemory],
  [["GET", "POST"], /^\/maintenance\/(?:cleanup\/policy|diagnostics\/details)$/, requireWholeLibrary],
  [["POST"], /^\/maintenance\/(?:cleanup\/(?:preview|execute)|usage\/budget)$/, requireWholeLibrary],
  [["POST"], /^\/maintenance\/usage$/],
  [["GET"], /^\/maintenance\/(?:cleanup\/audits|storage)$/, requireWholeLibrary],
  [["GET"], /^\/(?:maintenance\/(?:readiness|storage\/health|restart-preview|environment|errors|logs)|debug\/runtime|mcp\/oauth\/status)$/, requireWholeLibrary],
];

export function isDesktopPlatformOperation(method: string, path: string): boolean {
  return desktopPlatformOperations.some(([methods, route]) => methods.includes(method) && route.test(path));
}

export function matchDesktopPlatformOperation(method: string, path: string) {
  for (const [methods, pattern, check] of desktopPlatformOperations) {
    if (!methods.includes(method)) continue;
    const match = pattern.exec(path);
    if (match) return { match, check };
  }
}

function requireWholeLibrary(access: SessionAccess, request: Request) {
  if (access.restrictsDesktopProjects(request)) return errorResponse(403, "此维护操作需要整个会话库的桌面授权。");
}

function checkSession(access: SessionAccess, request: Request, match: RegExpExecArray) {
  const sessionId = match[1] ?? new URL(request.url).searchParams.get("sessionId");
  return sessionId ? access.checkTarget(request, sessionId) : errorResponse(400, "sessionId is required");
}

function checkProject(access: SessionAccess, request: Request, match: RegExpExecArray) {
  if (!access.creationProject(request, match[1]!)) return errorResponse(403, "The Desktop credential does not allow this project");
}

async function checkDirectory(access: SessionAccess, request: Request, readTarget: ReadTarget, field: "path" | "cwd", optional = false) {
  const directory = await readTarget(field);
  if ((!optional || directory !== undefined) &&
      (typeof directory !== "string" || !access.permitsDesktopProjectPath(request, directory)))
    return errorResponse(403, "The Desktop credential does not allow this project directory");
  return access.checkLifetime(request);
}

function checkEnvironment(access: SessionAccess, request: Request, _match: RegExpExecArray, readTarget: ReadTarget) {
  return checkDirectory(access, request, readTarget, "cwd", true);
}

function checkMemory(access: SessionAccess, request: Request, _match: RegExpExecArray, readTarget: ReadTarget) {
  return checkDirectory(access, request, readTarget, "cwd");
}

async function checkPersonalization(access: SessionAccess, request: Request, _match: RegExpExecArray, readTarget: ReadTarget) {
  const projectId = await readTarget("projectId");
  if (projectId !== undefined && (typeof projectId !== "string" || !access.creationProject(request, projectId)))
    return errorResponse(403, "The Desktop credential does not allow this project");
  return access.checkLifetime(request);
}
