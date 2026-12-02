import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { clearTimeout, setTimeout } from "node:timers";
import { isAbsolute, join, relative, sep } from "node:path";
import { isHiddenManagedProjectPath } from "@vykor/host-config/paths";
import {
  DESKTOP_SESSION_ORIGIN,
  SESSION_ACCESS_TOKEN_PREFIX,
  SESSION_READ_OPERATIONS,
  SESSION_WRITE_OPERATIONS,
  isOrdinarySessionReadTarget,
  type ProjectRecord,
  type SessionAccessGrant,
  type SessionExecutionRecord,
  type SessionRecord,
  type SessionWriteOperation,
} from "@vykor/protocol";
import { errorResponse } from "../support.js";

type Scope = Omit<SessionAccessGrant, "token"> & {
  origin?: string; client: ClientSessions; digest: string; revoked: AbortController;
  expiration?: ReturnType<typeof setTimeout>;
};
type TemporarySessionOwner = { parentId?: string; projectId?: string; nonce: string };
type ClientSessions = { key: string; id: string; sessions: Map<string, TemporarySessionOwner>; closed: boolean; cleanup?: Promise<void> };
type TemporaryCleanup = {
  children(id: string): SessionRecord[];
  remove(id: string, guard: () => void): Promise<string[]>;
  failed?(error: unknown): void;
};
const clientIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sessionReadPaths = new Set([
  "/session-sidebar/activity",
  "/sessions", "/sessions/search", "/session-sidebar/projects", "/session-sidebar/library", "/session-sidebar/write-access", "/events", "/events/stream",
  "/session-sidebar/models",
  "/session-sidebar/composer-catalog", "/session-sidebar/context-usage",
]);
const ordinaryOperationReadPath = /^\/sessions\/[^/]+\/(?:usage|goal|goal-requests\/[^/]+|workflows(?:\/[^/]+)?)$/;
const sessionReadPath = /^(?:\/sessions\/[^/]+\/(?:files(?:\/text)?|state|messages\/[^/]+\/parts\/[^/]+(?:\/image)?|attachments\/[^/]+(?:\/content)?)|\/attachments\/drafts\/(?:[^/]+|assets\/[^/]+(?:\/content)?))$/;
const temporaryStatusPath = /^\/sessions\/[^/]+\/temporary\/status$/;
const agentStatusPath = /^\/sessions\/[^/]+\/agent-status(?:\/stream)?$/;
export function isDesktopExtensionReadPath(path: string): boolean {
  return path === "/plugins/desktop" || path === "/plugins/desktop/revisions" ||
    /^\/plugins\/[^/]+\/desktop\/resources\/[^/]+$/.test(path);
}
const sessionWritePaths: readonly [RegExp, SessionWriteOperation][] = [
  [/^\/sessions\/(?:temporary|[^/]+\/side-chat)$/, "create"],
  [/^\/sessions\/[^/]+\/temporary\/destroy$/, "auxiliary.destroy"],
  [/^\/attachments\/drafts\/[^/]+$/, "prompt"],
  [/^\/attachments\/drafts\/[^/]+\/discard$/, "prompt"],
  [/^\/attachments\/drafts\/assets\/[^/]+\/discard$/, "prompt"],
  [/^\/sessions\/[^/]+\/prompts$/, "prompt"],
  [/^\/sessions\/[^/]+\/prompts\/[^/]+\/reconcile$/, "prompt.reconcile"],
  [/^\/sessions$/, "create"],
  [/^\/sessions\/[^/]+\/creation\/reconcile$/, "create.reconcile"],
  [/^\/sessions\/[^/]+\/prompts\/[^/]+\/promote$/, "prompt.promote"],
  [/^\/sessions\/[^/]+\/prompts\/[^/]+\/cancel$/, "prompt.cancel"],
  [/^\/sessions\/[^/]+\/interrupt$/, "interrupt"],
  [/^\/permissions\/[^/]+\/reply$/, "permission.reply"],
  [/^\/sessions\/[^/]+\/rename$/, "session.rename"],
  [/^\/sessions\/[^/]+\/pin$/, "session.pin"],
  [/^\/sessions\/[^/]+\/configuration$/, "session.configure"],
  [/^\/sessions\/[^/]+\/fork-persistent$/, "session.fork"],
  [/^\/sessions\/[^/]+\/archive$/, "session.archive"],
  [/^\/sessions\/[^/]+\/remove$/, "session.delete"],
  [/^\/sessions\/[^/]+\/compact$/, "session.compact"],
  [/^\/sessions\/[^/]+\/prompts\/latest\/edit$/, "prompt.edit"],
  [/^\/sessions\/[^/]+\/goals(?:\/[^/]+\/(?:update|actions))?$/, "goal.write"],
  [/^\/sessions\/[^/]+\/workflows\/[^/]+\/cancel$/, "workflow.cancel"],
];

const rollout: Partial<Record<SessionWriteOperation, string>> = {
  prompt: "3A", create: "3B", "prompt.steer": "3C", "prompt.promote": "3C", "prompt.cancel": "3C", interrupt: "3C", "permission.reply": "3C",
};

export class SessionAccessDenied extends Error {
  constructor(readonly response: Response) { super(); }
}

export function isSessionReadPath(path: string): boolean {
  return sessionReadPaths.has(path) || sessionReadPath.test(path) || ordinaryOperationReadPath.test(path) ||
    temporaryStatusPath.test(path) || agentStatusPath.test(path);
}

export function sessionWriteOperation(path: string): SessionWriteOperation | undefined {
  return sessionWritePaths.find(([pattern]) => pattern.test(path))?.[1];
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
  private readonly clients = new Map<string, ClientSessions>();
  private disposed = false;

  constructor(
    private readonly projects: () => ProjectRecord[],
    private readonly getSession: (id: string) => SessionRecord | undefined,
    private readonly managedOutsideRoot?: string,
    private readonly disabledWrites: ReadonlySet<string> = new Set(),
    private readonly getAgentTask?: (id: string) => SessionExecutionRecord | undefined,
    private readonly temporaryCleanup?: TemporaryCleanup,
  ) {}

  issue(input: Record<string, unknown>): SessionAccessGrant {
    if (this.disposed) throw new SessionAccessDenied(errorResponse(503, "Session access is shutting down"));
    const { projectIds, allRegisteredProjects, includeUnassigned, allowManagedOutsideProject, ttlSeconds = 900, origin, operations, readDesktopExtensions } = input;
    const { clientId } = input;
    if (input.desktopDocumentId !== undefined)
      throw new Error("Use clientId to identify an ordinary client");
    if (clientId !== undefined && (typeof clientId !== "string" || !clientIdPattern.test(clientId)))
      throw new Error("Invalid ordinary client identity");
    if (readDesktopExtensions !== undefined && typeof readDesktopExtensions !== "boolean")
      throw new Error("readDesktopExtensions must be a boolean");
    if (operations !== undefined && (!Array.isArray(operations)
      || operations.some(operation => !SESSION_WRITE_OPERATIONS.includes(operation))))
      throw new Error("operations must contain supported ordinary session operations");
    if (allRegisteredProjects !== undefined && (allRegisteredProjects !== true || projectIds !== undefined))
      throw new Error("allRegisteredProjects must be true and may not be combined with projectIds");
    if (projectIds !== undefined && (!Array.isArray(projectIds)
      || projectIds.some(id => typeof id !== "string" || !id)))
      throw new Error("projectIds must be an array of project IDs");
    if (includeUnassigned !== undefined && typeof includeUnassigned !== "boolean")
      throw new Error("includeUnassigned must be a boolean");
    if (allowManagedOutsideProject !== undefined && typeof allowManagedOutsideProject !== "boolean")
      throw new Error("allowManagedOutsideProject must be a boolean");
    if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600)
      throw new Error("ttlSeconds must be between 1 and 3600");
    if (origin !== undefined && (typeof origin !== "string" || !isGrantOrigin(origin)))
      throw new Error("origin must be an exact HTTP(S) or Desktop origin");
    const known = new Set(this.projects().map(project => project.id));
    const ids = [...new Set<string>((projectIds as string[] | undefined) ?? known)];
    if (ids.some(id => !known.has(id))) throw new Error("Unknown project ID");
    for (const scope of this.byId.values()) {
      if (scope.expiresAt <= Date.now()) this.expire(scope.id);
    }
    const token = SESSION_ACCESS_TOKEN_PREFIX + randomBytes(32).toString("hex");
    const grant: SessionAccessGrant = {
      id: randomUUID(), token, expiresAt: Date.now() + ttlSeconds * 1000,
      projectIds: ids, includeUnassigned: includeUnassigned === true,
      operations: [...new Set([...SESSION_READ_OPERATIONS, ...(operations as SessionWriteOperation[] | undefined ?? [])])],
      ...(allRegisteredProjects === true ? { allRegisteredProjects } : {}),
      ...(allowManagedOutsideProject === true ? { allowManagedOutsideProject: true } : {}),
      ...(readDesktopExtensions === true ? { readDesktopExtensions: true } : {}),
    };
    const key = typeof clientId === "string" ? clientId : grant.id;
    const client = this.clients.get(key) ?? { key, id: randomUUID(), sessions: new Map(), closed: false };
    if (client.closed) throw new SessionAccessDenied(errorResponse(409, "The original client cleanup is still pending"));
    this.clients.set(key, client);
    const { token: _, ...scopeData } = grant;
    const scope: Scope = { ...scopeData, origin: origin as string | undefined, client,
      digest: digest(token), revoked: new AbortController() };
    this.byId.set(scope.id, scope);
    this.byDigest.set(scope.digest, scope);
    scope.expiration = setTimeout(() => this.expire(scope.id), Math.max(0, scope.expiresAt - Date.now()));
    scope.expiration.unref();
    if (scope.origin) this.origins.add(scope.origin);
    return grant;
  }

  async revoke(id: string): Promise<void> {
    const scope = this.byId.get(id);
    if (!scope) return;
    this.revokeScope(scope);
    if (![...this.byId.values()].some(other => other.client === scope.client && other.expiresAt > Date.now()))
      await this.closeClientOwner(scope.client);
  }

  private revokeScope(scope: Scope): void {
    clearTimeout(scope.expiration);
    this.byDigest.delete(scope.digest);
    this.byId.delete(scope.id);
    scope.revoked.abort();
  }

  private expire(id: string): void {
    void this.revoke(id).catch(error => this.temporaryCleanup?.failed?.(error));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const scope of this.byId.values()) this.revokeScope(scope);
    const results = await Promise.allSettled([...this.clients.values()].map(client => this.closeClientOwner(client)));
    const failures: unknown[] = [];
    for (const result of results)
      if (result.status === "rejected") {
        failures.push(result.reason);
        this.temporaryCleanup?.failed?.(result.reason);
      }
    this.clients.clear();
    if (failures.length) throw new AggregateError(failures, "Temporary client cleanup failed");
  }

  /** Maintenance already holds a global barrier and is closing the whole app. */
  retireForApplicationClose(): void {
    this.disposed = true;
    for (const scope of this.byId.values()) this.revokeScope(scope);
    for (const client of this.clients.values()) {
      client.closed = true;
      client.sessions.clear();
    }
    this.clients.clear();
  }

  async closeClient(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (client) await this.closeClientOwner(client);
  }

  private async closeClientOwner(client: ClientSessions): Promise<void> {
    client.closed = true;
    for (const scope of this.byId.values())
      if (scope.client === client) this.revokeScope(scope);
    if (client.cleanup) return client.cleanup;
    const cleanup = async () => {
      let failure: unknown;
      for (const sessionId of client.sessions.keys()) {
        try {
          if (this.getSession(sessionId)) {
            if (!this.temporaryCleanup) throw new Error("Temporary session cleanup is unavailable");
            const guard = this.clientTreeGuard(client, sessionId);
            guard();
            await this.temporaryCleanup.remove(sessionId, guard);
          }
          client.sessions.delete(sessionId);
        } catch (error) { failure = error; }
      }
      if (failure) throw failure;
      if (this.clients.get(client.key) === client) this.clients.delete(client.key);
    };
    // Revocation is immediate. Keep failed ownership records for a retry by the original host.
    client.cleanup = cleanup().finally(() => { client.cleanup = undefined; });
    return client.cleanup;
  }

  clientID(request: Request): string | undefined {
    return this.authorized.get(request)?.client.id;
  }

  checkClient(request: Request, expected: unknown): Response | undefined {
    const scope = this.authorized.get(request);
    return this.checkLifetime(request) ?? (!scope ? errorResponse(403, "An ordinary session credential is required") :
      scope.client.closed || expected !== scope.client.id ? errorResponse(409, "The original temporary client is no longer available") : undefined);
  }

  temporaryOwner(request: Request, id: string): TemporarySessionOwner | undefined {
    const client = this.authorized.get(request)?.client;
    return client && !client.closed ? client.sessions.get(id) : undefined;
  }

  rememberTemporary(request: Request, session: SessionRecord): void {
    const client = this.authorized.get(request)?.client;
    const denied = this.checkClient(request, client?.id);
    if (denied) throw new SessionAccessDenied(denied);
    const nonce = session.metadata.memorySessionNonce;
    if (typeof nonce !== "string")
      throw new SessionAccessDenied(errorResponse(409, "Temporary session identity is unavailable"));
    const owner = { parentId: session.parentId, projectId: session.projectId, nonce };
    if (!matchesTemporaryOwner(session, owner))
      throw new SessionAccessDenied(errorResponse(409, "Temporary session identity is unavailable"));
    client!.sessions.set(session.id, owner);
  }

  checkTemporaryTarget(request: Request, id: string): Response | undefined {
    const owner = this.temporaryOwner(request, id);
    const session = this.getSession(id);
    if (!owner) return errorResponse(403, "Temporary session is outside the credential scope");
    if (!session || !matchesTemporaryOwner(session, owner))
      return errorResponse(409, "The original temporary session is no longer available");
    return this.checkTarget(request, id);
  }

  temporaryTreeGuard(request: Request, id: string): () => void {
    const denied = this.checkTemporaryTarget(request, id);
    if (denied) throw new SessionAccessDenied(denied);
    const check = this.clientTreeGuard(this.authorized.get(request)!.client, id);
    return () => {
      const denied = this.checkLifetime(request) ?? this.checkTemporaryTarget(request, id);
      if (denied) throw new SessionAccessDenied(denied);
      check();
    };
  }

  private clientTreeGuard(client: ClientSessions, id: string): () => void {
    let original: Map<string, string> | undefined;
    return () => {
      if (!client.sessions.has(id))
        throw new SessionAccessDenied(errorResponse(409, "The original temporary client has been released"));
      const seen = new Map<string, string>();
      const visit = (session: SessionRecord, parent?: string): boolean => {
        const nonce = session.metadata.memorySessionNonce;
        if (seen.has(session.id) || session.storage !== "memory" || typeof nonce !== "string" ||
          parent !== undefined && session.parentId !== parent ||
          !(matchesTemporaryOwner(session, client.sessions.get(session.id)) ||
            parent !== undefined && this.ownsAgentChild(parent, session)) ||
          original && original.get(session.id) !== nonce) return false;
        seen.set(session.id, nonce);
        return (this.temporaryCleanup?.children(session.id) ?? []).every(child => visit(child, session.id));
      };
      const root = this.getSession(id);
      if (!root || !matchesTemporaryOwner(root, client.sessions.get(id)) || !visit(root) || original && original.size !== seen.size)
        throw new SessionAccessDenied(errorResponse(409, "Temporary session ownership has changed"));
      original ??= seen;
    };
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
    const expired = this.checkLifetime(request);
    if (expired) return expired;
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (!session || !(this.sessionFilter(request)?.(session) || this.ownsTemporaryTarget(request, session))) {
      return errorResponse(403, "Session is outside the credential scope");
    }
  }

  private ownsTemporaryTarget(request: Request, session: SessionRecord): boolean {
    if (!matchesTemporaryOwner(session, this.temporaryOwner(request, session.id))) return false;
    if (!session.parentId) return session.projectId !== undefined && !!this.creationProject(request, session.projectId);
    const parent = this.getSession(session.parentId);
    if (!parent || parent.id === session.id) return false;
    return this.sessionFilter(request)?.(parent) === true ||
      parent.parentId === undefined && this.ownsTemporaryTarget(request, parent);
  }

  /** Agent data is available only on view routes that explicitly verify the relationship. */
  checkViewTarget(request: Request, sessionId?: string): Response | undefined {
    if (!this.isScoped(request)) return;
    const { searchParams } = new URL(request.url);
    const parentId = searchParams.get("agentParentId");
    const taskId = searchParams.get("agentTaskId");
    if (parentId === null && taskId === null) return this.checkTarget(request, sessionId);
    const denied = this.checkTarget(request, parentId ?? undefined);
    if (denied) return denied;
    const child = sessionId ? this.getSession(sessionId) : undefined;
    if (!child || !parentId || !taskId || child.metadata.childId !== taskId || !this.ownsAgentChild(parentId, child)) {
      return errorResponse(403, "Agent view is outside the credential scope");
    }
  }

  ownsAgentChild(parentId: string, child: SessionRecord): boolean {
    const taskId = child.metadata.childId;
    const task = typeof taskId === "string" ? this.getAgentTask?.(taskId) : undefined;
    const parent = this.getSession(parentId);
    return !!parent && child.id !== parentId && child.parentId === parentId &&
      (child.projectId === undefined || child.projectId === parent.projectId) &&
      task?.type === "agent" && task.id === taskId && task.sessionId === parentId && task.childSessionId === child.id;
  }

  checkLifetime(request: Request): Response | undefined {
    const scope = this.authorized.get(request);
    if (scope && (this.byId.get(scope.id) !== scope || scope.expiresAt <= Date.now()))
      return errorResponse(401, "Session credential is invalid, expired or revoked");
  }

  creationProject(request: Request, projectId: string): ProjectRecord | undefined {
    return this.scopedProjects(request).find(project => project.id === projectId && !project.archivedAt &&
      !isHiddenSidebarProject(project.path));
  }

  canCreateOutsideProject(request: Request): boolean {
    return !!this.managedOutsideRoot && this.authorized.get(request)?.allowManagedOutsideProject === true;
  }

  allowsOrigin(origin: string, path: string): boolean {
    if (path !== "/health" && path !== "/capabilities" && !isSessionReadPath(path) &&
      !isDesktopExtensionReadPath(path) && !sessionWriteOperation(path)) return false;
    return this.origins.has(origin);
  }

  verify(request: Request, token: string, path: string): 401 | 403 | undefined {
    const scope = this.byDigest.get(digest(token));
    if (!scope) return 401;
    if (scope.expiresAt <= Date.now()) {
      return 401;
    }
    const mayRead = request.method === "GET" && (isSessionReadPath(path) ||
      (scope.readDesktopExtensions && isDesktopExtensionReadPath(path)));
    if (!mayRead) {
      const operation = request.method === "POST" ? sessionWriteOperation(path) : undefined;
      if (!operation || !scope.operations.includes(operation) || this.writeDisabled(operation)) return 403;
    }
    if (scope.origin && request.headers.get("origin") !== scope.origin) return 403;
    this.authorized.set(request, scope);
  }

  isScoped(request: Request): boolean {
    return this.authorized.has(request);
  }

  scopeSignal(request: Request): AbortSignal | undefined {
    return this.authorized.get(request)?.revoked.signal;
  }

  mutationGuard(request: Request, sessionId: string, libraryId: string, expected: unknown): (() => void) | undefined {
    if (!this.isScoped(request)) return;
    return () => {
      const denied = this.checkAdmission(request) ??
        this.checkTarget(request, sessionId) ??
        (expected !== libraryId ? errorResponse(409, "Session library has changed") : undefined);
      if (denied) throw new SessionAccessDenied(denied);
    };
  }

  checkAdmission(request: Request): Response | undefined {
    return request.signal.aborted ? errorResponse(499, "Session request was cancelled before admission") : undefined;
  }

  writeOperations(request: Request): SessionWriteOperation[] {
    const scope = this.authorized.get(request);
    return SESSION_WRITE_OPERATIONS.filter(operation => scope?.operations.includes(operation) && !this.writeDisabled(operation));
  }

  private writeDisabled(operation: SessionWriteOperation): boolean {
    const batch = rollout[operation];
    return batch !== undefined && this.disabledWrites.has(batch);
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
      if (scope.allowManagedOutsideProject && this.managedOutsideRoot &&
          isManagedOrdinaryWorkspace(session, this.managedOutsideRoot, this.getSession)) return true;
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

function matchesTemporaryOwner(session: SessionRecord, owner: TemporarySessionOwner | undefined): boolean {
  return !!owner && session.storage === "memory" && session.metadata.childId === undefined &&
    session.metadata.origin !== "child_session" && owner.parentId === session.parentId &&
    owner.projectId === session.projectId && owner.nonce === session.metadata.memorySessionNonce &&
    (!session.parentId || record(session.metadata.fork).sourceSessionId === session.parentId);
}

function isManagedOrdinaryWorkspace(session: SessionRecord, root: string, getSession: (id: string) => SessionRecord | undefined): boolean {
  const workspace = relative(root, session.cwd).split(sep);
  if (workspace.length !== 1 || !/^ordinary-[0-9a-f-]{36}$/.test(workspace[0]!)) return false;
  const seen = new Set<string>();
  let current: SessionRecord | undefined = session;
  while (current && !seen.has(current.id) && current.projectId === session.projectId && current.cwd === session.cwd &&
    isOrdinarySessionReadTarget(current) && record(current.metadata.desktop).workspaceMode === "outside_project") {
    if (!current.parentId) return current.id === workspace[0];
    seen.add(current.id);
    current = getSession(current.parentId);
  }
  return false;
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
  const { desktop, runtime, externalConversation, fork, source, defaultShell, activePluginId } = session.metadata;
  const { pinnedAt, workspaceMode } = record(desktop);
  const { model, provider, effort, approvalMode, permissionMode, workMode, pluginAutoSelectionEnabled } = record(runtime);
  const { connector } = record(externalConversation);
  return { ...session, metadata: {
    desktop: {
      ...(typeof pinnedAt === "number" ? { pinnedAt } : {}),
      ...(workspaceMode === "project" || workspaceMode === "outside_project" ? { workspaceMode } : {}),
    },
    runtime: {
      ...Object.fromEntries(Object.entries({ model, provider, effort, approvalMode, permissionMode, workMode })
        .filter(([, value]) => typeof value === "string")),
      ...(typeof pluginAutoSelectionEnabled === "boolean" ? { pluginAutoSelectionEnabled } : {}),
    },
    ...(typeof activePluginId === "string" ? { activePluginId } : {}),
    ...(externalConversation && typeof externalConversation === "object" && !Array.isArray(externalConversation)
      ? { externalConversation: typeof connector === "string" ? { connector } : {} } : {}),
    ...(fork ? { fork: session.parentId && isOrdinarySessionReadTarget(session)
      ? { sourceSessionId: session.parentId } : true } : {}),
    ...(source === "channel" ? { source } : {}),
    ...(typeof defaultShell === "string" ? { defaultShell } : {}),
  } };
}
