import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { isHiddenManagedProjectPath } from "@vykor/host-config/paths";
import {
  DESKTOP_SESSION_ORIGIN,
  SESSION_ACCESS_TOKEN_PREFIX,
  SESSION_READ_OPERATIONS,
  isOrdinarySessionReadTarget,
  type ProjectRecord,
  type SessionAccessGrant,
  type SessionRecord,
} from "@vykor/protocol";
import { errorResponse } from "../support.js";

type Scope = Omit<SessionAccessGrant, "token"> & { origin?: string; digest: string; revoked: AbortController };
const sessionReadPaths = new Set([
  "/sessions", "/sessions/search", "/session-sidebar/projects", "/session-sidebar/library", "/events", "/events/stream",
]);
const sessionReadPath = /^\/sessions\/[^/]+\/(?:files(?:\/text)?|state|messages\/[^/]+\/parts\/[^/]+)$/;

export function isSessionReadPath(path: string): boolean {
  return sessionReadPaths.has(path) || sessionReadPath.test(path);
}

export function isHiddenSidebarProject(path: string): boolean {
  if (isHiddenManagedProjectPath(path)) return true;
  const homes = [homedir(), process.env.OneDrive, process.env.OneDriveCommercial];
  return homes.some(home => {
    if (!home || !isAbsolute(home)) return false;
    const [day = "", slot = "", extra] = relative(join(home, "Documents", "Vykor"), path).split(sep);
    return extra === undefined && /^\d{4}-\d{2}-\d{2}$/.test(day) && /^x[1-9]\d*$/.test(slot);
  });
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class SessionAccess {
  private readonly byId = new Map<string, Scope>();
  private readonly byDigest = new Map<string, Scope>();
  private readonly authorized = new WeakMap<Request, Scope>();
  private readonly origins = new Set<string>();

  constructor(
    private readonly projects: () => ProjectRecord[],
    private readonly getSession: (id: string) => SessionRecord | undefined,
  ) {}

  issue(input: Record<string, unknown>): SessionAccessGrant {
    const { projectIds, allRegisteredProjects, includeUnassigned, ttlSeconds = 900, origin } = input;
    if (allRegisteredProjects !== undefined && (allRegisteredProjects !== true || projectIds !== undefined))
      throw new Error("allRegisteredProjects must be true and may not be combined with projectIds");
    if (projectIds !== undefined && (!Array.isArray(projectIds)
      || projectIds.some(id => typeof id !== "string" || !id)))
      throw new Error("projectIds must be an array of project IDs");
    if (includeUnassigned !== undefined && typeof includeUnassigned !== "boolean")
      throw new Error("includeUnassigned must be a boolean");
    if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600)
      throw new Error("ttlSeconds must be between 1 and 3600");
    if (origin !== undefined && (typeof origin !== "string" || !isGrantOrigin(origin)))
      throw new Error("origin must be an exact HTTP(S) or Desktop origin");
    const known = new Set(this.projects().map(project => project.id));
    const ids = [...new Set<string>((projectIds as string[] | undefined) ?? known)];
    if (ids.some(id => !known.has(id))) throw new Error("Unknown project ID");
    for (const scope of this.byId.values()) {
      if (scope.expiresAt <= Date.now()) this.revoke(scope.id);
    }
    const token = SESSION_ACCESS_TOKEN_PREFIX + randomBytes(32).toString("hex");
    const grant: SessionAccessGrant = {
      id: randomUUID(), token, expiresAt: Date.now() + ttlSeconds * 1000,
      projectIds: ids, includeUnassigned: includeUnassigned === true, operations: SESSION_READ_OPERATIONS,
      ...(allRegisteredProjects === true ? { allRegisteredProjects } : {}),
    };
    const { token: _, ...scopeData } = grant;
    const scope: Scope = { ...scopeData, origin: origin as string | undefined, digest: digest(token), revoked: new AbortController() };
    this.byId.set(scope.id, scope);
    this.byDigest.set(scope.digest, scope);
    if (scope.origin) this.origins.add(scope.origin);
    return grant;
  }

  revoke(id: string): void {
    const scope = this.byId.get(id);
    if (scope) {
      this.byDigest.delete(scope.digest);
      scope.revoked.abort();
    }
    this.byId.delete(id);
  }

  streamSignal(request: Request): AbortSignal {
    const scope = this.authorized.get(request);
    return scope ? AbortSignal.any([
      request.signal, scope.revoked.signal, AbortSignal.timeout(Math.max(0, scope.expiresAt - Date.now())),
    ]) : request.signal;
  }

  checkTarget(request: Request, sessionId?: string): Response | undefined {
    const scope = this.authorized.get(request);
    if (!scope) return;
    if (this.byId.get(scope.id) !== scope || scope.expiresAt <= Date.now()) {
      return errorResponse(401, "Session credential is invalid, expired or revoked");
    }
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (!session || !this.sessionFilter(request)?.(session)) {
      return errorResponse(403, "Session is outside the credential scope");
    }
  }

  allowsOrigin(origin: string, path: string): boolean {
    if (path !== "/health" && path !== "/capabilities" && !isSessionReadPath(path)) return false;
    return this.origins.has(origin);
  }

  verify(request: Request, token: string, path: string): 401 | 403 | undefined {
    const scope = this.byDigest.get(digest(token));
    if (!scope) return 401;
    if (scope.expiresAt <= Date.now()) {
      return 401;
    }
    if (request.method !== "GET" || !isSessionReadPath(path)) return 403;
    if (scope.origin && request.headers.get("origin") !== scope.origin) return 403;
    this.authorized.set(request, scope);
  }

  scopedProjects(request: Request): ProjectRecord[] {
    const scope = this.authorized.get(request);
    return scope ? this.projects().filter(project => scope.allRegisteredProjects || scope.projectIds.includes(project.id)) : [];
  }

  sessionFilter(request: Request): ((session: SessionRecord) => boolean) | undefined {
    const scope = this.authorized.get(request);
    if (!scope) return;
    const projects = this.projects();
    const ids = new Set(scope.allRegisteredProjects ? projects.map(project => project.id) : scope.projectIds);
    return session => {
      if (!isOrdinarySessionReadTarget(session)) return false;
      if (session.projectId) return ids.has(session.projectId);
      // Older CLI sessions have only cwd. The deepest registered project owns them.
      let owner: ProjectRecord | undefined;
      for (const project of projects) {
        const path = relative(project.path, session.cwd);
        if (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path) &&
          (!owner || project.path.length > owner.path.length)) owner = project;
      }
      return owner ? ids.has(owner.id) : scope.includeUnassigned;
    };
  }
}

function isGrantOrigin(value: string): boolean {
  if (value === DESKTOP_SESSION_ORIGIN) return true;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Only metadata consumed by the ordinary sidebar crosses this boundary. */
export function sessionSidebarRecord(session: SessionRecord): SessionRecord {
  const { desktop, runtime, externalConversation, fork, source, defaultShell } = session.metadata;
  const { pinnedAt, workspaceMode } = record(desktop);
  const { provider, effort, approvalMode, permissionMode } = record(runtime);
  const { connector } = record(externalConversation);
  return { ...session, metadata: {
    desktop: {
      ...(typeof pinnedAt === "number" ? { pinnedAt } : {}),
      ...(workspaceMode === "project" || workspaceMode === "outside_project" ? { workspaceMode } : {}),
    },
    runtime: Object.fromEntries(Object.entries({ provider, effort, approvalMode, permissionMode })
      .filter(([, value]) => typeof value === "string")),
    ...(externalConversation && typeof externalConversation === "object" && !Array.isArray(externalConversation)
      ? { externalConversation: typeof connector === "string" ? { connector } : {} } : {}),
    ...(fork ? { fork: session.parentId && isOrdinarySessionReadTarget(session)
      ? { sourceSessionId: session.parentId } : true } : {}),
    ...(source === "channel" ? { source } : {}),
    ...(typeof defaultShell === "string" ? { defaultShell } : {}),
  } };
}
