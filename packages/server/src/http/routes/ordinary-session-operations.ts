import { Hono, type Context } from "hono";
import { isWorkMode, normalizeApprovalMode } from "@vykor/host-config";
import { isOrdinarySessionReadTarget, type JobReadResult, type SessionRecord } from "@vykor/protocol";
import type { SkillDefinition } from "@vykor/skills";
import type { ContextService, ModelService } from "../../application/settings-api.js";
import type { DaemonControlService } from "../../application/control/index.js";
import type { SessionCommandService, UpdateSessionCommand } from "../../application/session/session-command-service.js";
import { SessionHandoffDeleted, type SessionHandoffService } from "../../application/session/session-handoff.js";
import type { DaemonJobService } from "../../jobs/index.js";
import { sessionSettingsRoot } from "../../runtime/session-settings-root.js";
import { sessionSidebarRecord, SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, readJson } from "../support.js";

const approvalLevels = ["ask", "auto_review", "full_access"];

export function createOrdinarySessionOperationsRoutes(context: {
  access: SessionAccess;
  libraryId: string;
  commands: SessionCommandService;
  sessionHandoff?: SessionHandoffService;
  getSession(id: string): SessionRecord | undefined;
  projectSkillRoot?(sessionId: string, cwd: string): string | undefined;
  resolveStandaloneSkills?(cwd: string, projectRoot?: string): readonly SkillDefinition[] | undefined;
  forkReceipt(id: string): string | undefined;
  recordForkReceipt(session: SessionRecord, fingerprint: string): void;
  children(id: string): SessionRecord[];
  contextService?: ContextService;
  modelService?: ModelService;
  resolveSettings(cwd?: string): Promise<Record<string, unknown>>;
  control: Pick<DaemonControlService, "acquireComposerCatalogUsage">;
  outsideRoot: string;
  jobs: Pick<DaemonJobService, "list" | "read" | "cancel">;
  ownsWorkflow(sessionId: string, jobId: string): boolean;
}): Hono {
  const { access, libraryId, commands } = context;
  const requireScoped = (request: Request) => access.isScoped(request)
    ? access.checkLifetime(request) : errorResponse(403, "An ordinary session credential is required");
  const fail = (error: unknown) => error instanceof SessionAccessDenied ? error.response : applicationErrorResponse(error, 400);

  async function mutation(
    c: Context,
    keys: readonly string[],
    action: (body: Record<string, unknown>, id: string, guard: () => void) => Response | Promise<Response>,
  ): Promise<Response> {
    try {
      const request = c.req.raw;
      const id = c.req.param("sessionId");
      if (!id) return errorResponse(400, "sessionId is required");
      const denied = requireScoped(request) ?? access.checkTarget(request, id);
      if (denied) return denied;
      const body = await readJson(c);
      if (Object.keys(body).some(key => key !== "libraryID" && !keys.includes(key)))
        return errorResponse(400, "Unsupported ordinary session fields");
      const guard = access.mutationGuard(request, id, libraryId, body.libraryID)!;
      guard();
      return await action(body, id, guard);
    } catch (error) { return fail(error); }
  }

  async function workspace(c: Context, read: (cwd: string, sessionId?: string) => Promise<unknown>): Promise<Response> {
    const request = c.req.raw;
    const denied = requireScoped(request);
    if (denied) return denied;
    const { sessionId, projectId, ...query } = c.req.query();
    if (sessionId && projectId || Object.keys(query).some(key => !["refresh", "previousContextWindow"].includes(key)))
      return errorResponse(400, "An ordinary workspace is selected by project or session ID");
    const currentCwd = () => {
      if (sessionId) return access.checkTarget(request, sessionId) ? undefined : context.getSession(sessionId)?.cwd;
      if (projectId) return access.creationProject(request, projectId)?.path;
      if (!access.canCreateOutsideProject(request)) return;
      return context.outsideRoot;
    };
    const cwd = currentCwd();
    if (!cwd) return errorResponse(403, "Workspace is outside the credential scope");
    try {
      const result = await read(cwd, sessionId);
      return requireScoped(request) ?? (currentCwd() === cwd ? jsonResponse(result)
        : errorResponse(403, "Workspace is outside the credential scope"));
    } catch (error) { return fail(error); }
  }

  function checkTree(request: Request, id: string, authorizedSideChats: ReadonlySet<string>): Response | undefined {
    const filter = access.sessionFilter(request)!;
    const visit = (session: SessionRecord): boolean => context.children(session.id).every(child => {
      if (child.parentId !== session.id) return false;
      const sameProject = child.projectId === session.projectId;
      // Agent children can inherit the project solely through
      // the backing parent task. A conflicting explicit project is still denied.
      const agent = access.ownsAgentChild(session.id, child);
      const sideChat = child.storage === "memory" && authorizedSideChats.has(child.id) &&
        (child.metadata.fork as { sourceSessionId?: unknown } | undefined)?.sourceSessionId === session.id;
      return (agent || sameProject && (filter(child) || sideChat)) && visit(child);
    });
    const root = context.getSession(id);
    if (!root || !isOrdinarySessionReadTarget(root) || !visit(root))
      return errorResponse(403, "The session has descendants outside the credential scope");
  }

  function treeGuard(request: Request, id: string) {
    const visible = access.sessionFilter(request)!;
    const visibleIds = new Set<string>([id]);
    const sideChats = new Set<string>();
    const collect = (parent: string) => {
      for (const child of context.children(parent)) {
        if (visible(child)) visibleIds.add(child.id);
        if (child.storage === "memory" && access.temporaryOwner(request, child.id) && !access.checkTarget(request, child.id))
          sideChats.add(child.id);
        collect(child.id);
      }
    };
    collect(id);
    const check = () => {
      const denied = checkTree(request, id, sideChats);
      if (denied) throw new SessionAccessDenied(denied);
    };
    return { check, visibleIds };
  }

  async function readWorkflow(sessionId: string, id: string): Promise<JobReadResult | undefined> {
    if (!context.ownsWorkflow(sessionId, id)) return;
    const result = await context.jobs.read({ sessionId, target: { kind: "workflow", jobId: id }, maxChars: 1 });
    if (result.snapshot.ownerSession !== sessionId || result.snapshot.id !== id || result.snapshot.kind !== "workflow" ||
        !context.ownsWorkflow(sessionId, id)) return;
    return result;
  }

  return new Hono()
    .get("/session-sidebar/composer-catalog", c => workspace(c, async (cwd, sessionId) => {
      if (!context.contextService?.composerCatalog) return { commands: [], plugins: [], contextUsage: null };
      const lease = sessionId ? context.control.acquireComposerCatalogUsage(sessionId, cwd) : undefined;
      try {
        const projectSkillRoot = sessionId ? context.projectSkillRoot?.(sessionId, cwd) : undefined;
        const standaloneSkills = context.resolveStandaloneSkills?.(cwd, projectSkillRoot);
        const catalog = await context.contextService.composerCatalog({ cwd,
          ...(lease && sessionId ? { sessionId } : {}), ...(projectSkillRoot ? { projectSkillRoot } : {}),
          ...(standaloneSkills ? { standaloneSkills } : {}),
        });
        return sessionId && !lease ? { ...catalog, contextUsage: null } : catalog;
      } finally { lease?.release(); }
    }))
    .get("/session-sidebar/context-usage", c => workspace(c, async (cwd, sessionId) => {
      const previous = c.req.query("previousContextWindow");
      return context.contextService?.usage({
        cwd, sessionId, refresh: c.req.query("refresh") === "true",
        previousContextWindow: previous && Number.isFinite(Number(previous)) ? Number(previous) : undefined,
      }) ?? { snapshot: null };
    }))
    .post("/sessions/:sessionId/rename", c => mutation(c, ["title"], async ({ title }, id, guard) => {
      if (typeof title !== "string" || !title.trim() || title.length > 512)
        return errorResponse(400, "A valid session title is required");
      const session = await commands.updateSession(id, { title: title.trim() }, guard);
      return access.checkTarget(c.req.raw, id) ?? jsonResponse({ session: sessionSidebarRecord(session) });
    }))
    .post("/sessions/:sessionId/handoff-retry", c => mutation(c, ["partId"], async ({ partId }, id, guard) => {
      if (typeof partId !== "string" || !partId || partId.length > 256)
        return errorResponse(400, "A valid handoff tool part ID is required");
      const project = () => access.handoffProjects(c.req.raw, id);
      if (!project().length) return errorResponse(403, "Session credential does not allow this handoff");
      if (!context.sessionHandoff) return errorResponse(503, "Session handoff is unavailable");
      try {
        const handoff = await context.sessionHandoff.retry(id, partId, project, guard);
        return access.checkTarget(c.req.raw, id) ?? access.checkTarget(c.req.raw, handoff.sessionId) ?? jsonResponse({ handoff });
      } catch (error) {
        if (error instanceof SessionHandoffDeleted) return jsonResponse({ code: "session_handoff_deleted", error: error.message }, 410);
        throw error;
      }
    }))
    .post("/sessions/:sessionId/pin", c => mutation(c, ["pinned"], async ({ pinned }, id, guard) => {
      if (typeof pinned !== "boolean") return errorResponse(400, "pinned must be a boolean");
      const session = await commands.updateSession(id, { pinned }, guard);
      return access.checkTarget(c.req.raw, id) ?? jsonResponse({ session: sessionSidebarRecord(session) });
    }))
    .post("/sessions/:sessionId/configuration", c => mutation(c,
      ["model", "provider", "effort", "permissionMode", "workMode", "pluginAutoSelectionEnabled", "clearActivePlugin"],
      async (body, id, guard) => {
        const { model, provider, effort, permissionMode, workMode, pluginAutoSelectionEnabled, clearActivePlugin } = body;
        if (Object.keys(body).length < 2 ||
          [model, provider, effort].some(value => value !== undefined && (typeof value !== "string" || value.length > 256)) ||
          model !== undefined && !(model as string).trim() || provider !== undefined && model === undefined ||
          permissionMode !== undefined && normalizeApprovalMode(permissionMode) !== permissionMode ||
          workMode !== undefined && !isWorkMode(workMode) ||
          [pluginAutoSelectionEnabled, clearActivePlugin].some(value => value !== undefined && typeof value !== "boolean") ||
          clearActivePlugin === false && Object.keys(body).length === 2)
          return errorResponse(400, "Invalid ordinary session configuration");
        const desktopCanChooseApproval = access.isDesktopPlatformRequest(c.req.raw) &&
          !access.restrictsDesktopProjects(c.req.raw);
        const settings = permissionMode !== undefined && !desktopCanChooseApproval
          ? await context.resolveSettings(sessionSettingsRoot(context.getSession(id)!)) : undefined;
        const mode = (settings?.permission as { mode?: unknown } | undefined)?.mode;
        const approvalCeiling = desktopCanChooseApproval ? "full_access" : normalizeApprovalMode(mode) ?? "ask";
        if (permissionMode !== undefined &&
          approvalLevels.indexOf(permissionMode as string) > approvalLevels.indexOf(approvalCeiling))
          return errorResponse(403, "That configuration exceeds the current workspace policy");
        const runtime: Record<string, unknown> = {};
        if (typeof model === "string") {
          const matches = (await context.modelService?.list() ?? []).flatMap(group => group.models)
            .filter(item => item.id === model && (provider === undefined || provider === item.providerName));
          if (!matches.length) return errorResponse(400, "Model is unavailable");
          runtime.model = model;
          runtime.provider = matches[0]!.providerName;
        }
        if (typeof effort === "string") runtime.effort = effort.trim();
        if (permissionMode !== undefined) runtime.approvalMode = permissionMode;
        if (workMode !== undefined) runtime.workMode = workMode;
        if (pluginAutoSelectionEnabled !== undefined || clearActivePlugin === true)
          runtime.pluginAutoSelectionEnabled = pluginAutoSelectionEnabled ?? true;
        const input: UpdateSessionCommand = { metadata: {
          ...(clearActivePlugin === true ? { activePluginId: null } : {}), runtime,
        } };
        const updated = await commands.updateSession(id, input, guard);
        return access.checkTarget(c.req.raw, id) ?? jsonResponse({ session: sessionSidebarRecord(updated) });
      }))
    .post("/sessions/:sessionId/fork-persistent", c => mutation(c, ["forkID", "beforeMessageId", "afterMessageId", "copyHistory"],
      ({ forkID, beforeMessageId, afterMessageId, copyHistory }, id) => {
        const source = context.getSession(id);
        if (!source || !isOrdinarySessionReadTarget(source))
          return errorResponse(403, "Persistent forks require an ordinary source session");
        if (typeof forkID !== "string" || !/^fork-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(forkID) ||
          [beforeMessageId, afterMessageId].some(value => value !== undefined && (typeof value !== "string" || !value.trim())) ||
          beforeMessageId !== undefined && afterMessageId !== undefined || copyHistory !== undefined && typeof copyHistory !== "boolean")
          return errorResponse(400, "Invalid persistent fork point");
        const fingerprint = JSON.stringify([id, beforeMessageId ?? null, afterMessageId ?? null, copyHistory !== false]);
        const receipt = context.forkReceipt(forkID);
        const prior = context.getSession(forkID);
        if (receipt !== undefined || prior) {
          if (receipt !== fingerprint) return errorResponse(409, "This fork ID is already in use");
          if (!prior) return jsonResponse({ code: "ordinary_fork_deleted", error: "The original fork was removed" }, 410);
          if (access.checkTarget(c.req.raw, forkID) || !isOrdinarySessionReadTarget(prior) || prior.parentId !== id)
            return errorResponse(403, "The original fork is outside the credential scope");
          return jsonResponse({ session: sessionSidebarRecord(prior) });
        }
        if (source.status === "closing") return errorResponse(409, "The source session is closing");
        const session = commands.forkSession(id, {
          id: forkID,
          beforeMessageId: beforeMessageId as string | undefined, afterMessageId: afterMessageId as string | undefined,
          copyHistory: copyHistory as boolean | undefined, storage: "sqlite",
        }, created => context.recordForkReceipt(created, fingerprint));
        return jsonResponse({ session: sessionSidebarRecord(session) }, 201);
      }))
    .post("/sessions/:sessionId/archive", c => mutation(c, [], async (_body, id, guard) => {
      const { check } = treeGuard(c.req.raw, id);
      const session = await commands.archiveSessionTree(id, () => { guard(); check(); }, check);
      return access.checkTarget(c.req.raw, id) ?? jsonResponse({ session: sessionSidebarRecord(session) });
    }))
    .post("/sessions/:sessionId/remove", c => mutation(c, [], async (_body, id, guard) => {
      const { check, visibleIds } = treeGuard(c.req.raw, id);
      const ids = await commands.deleteSessionTree(id, () => { guard(); check(); });
      return access.checkLifetime(c.req.raw) ?? jsonResponse({ deletedSessionIds: ids.filter(child => visibleIds.has(child)) });
    }))
    .get("/sessions/:sessionId/workflows", async c => {
      const { sessionId } = c.req.param();
      const denied = requireScoped(c.req.raw) ?? access.checkTarget(c.req.raw, sessionId);
      if (denied) return denied;
      try {
        const listed = await context.jobs.list({ sessionId, kinds: ["workflow"], includeFinished: true, limit: 51 });
        const jobs = listed.jobs.filter(job => job.kind === "workflow" && job.ownerSession === sessionId &&
          context.ownsWorkflow(sessionId, job.id));
        return access.checkTarget(c.req.raw, sessionId) ?? jsonResponse({ jobs, errors: listed.errors });
      } catch (error) { return fail(error); }
    })
    .get("/sessions/:sessionId/workflows/:jobId", async c => {
      const { sessionId, jobId } = c.req.param();
      const denied = requireScoped(c.req.raw) ?? access.checkTarget(c.req.raw, sessionId);
      if (denied) return denied;
      try {
        const result = await readWorkflow(sessionId, jobId);
        return access.checkTarget(c.req.raw, sessionId) ?? (result ? jsonResponse(result)
          : errorResponse(404, "Workflow is unavailable in this session"));
      } catch (error) { return fail(error); }
    })
    .post("/sessions/:sessionId/workflows/:jobId/cancel", c => mutation(c, [], async (_body, sessionId, guard) => {
      const jobId = c.req.param("jobId");
      const result = await readWorkflow(sessionId, jobId);
      if (!result) return errorResponse(404, "Workflow is unavailable in this session");
      guard();
      const snapshot = await context.jobs.cancel({ sessionId, target: { kind: "workflow", jobId }, reason: "用户在编排面板中停止了执行" });
      return access.checkTarget(c.req.raw, sessionId) ?? jsonResponse({ snapshot });
    }));
}
