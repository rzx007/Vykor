import { createHash } from "node:crypto";
import { join } from "node:path";
import { ORDINARY_PROMPT_ID_PATTERN, stringifyCanonicalJson, type SessionRecord } from "@vykor/protocol";
import { isWorkMode, normalizeApprovalMode } from "@vykor/host-config";
import type { ModelService } from "../../application/settings-api.js";
import type { SessionCommandService } from "../../application/session/session-command-service.js";
import { inspectOrdinaryWorktreeBase, ordinaryWorktreePath, prepareOrdinaryWorkspace, verifyOrdinaryDirectory } from "../../application/projects/ordinary-workspace.js";
import { sessionSettingsRoot } from "../../runtime/session-settings-root.js";
import { sessionSidebarRecord, type SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse } from "../support.js";

const allowedFields = new Set(["id", "libraryID", "projectId", "location", "model", "provider"]);
type CreationPlan = {
  id: string; fingerprint: string; cwd: string; projectPath?: string | null; settingsJson: string;
};
type CreationSettings = {
  model: string; provider?: string; approvalMode?: string; workMode?: string; baseCommit?: string;
  environment: Parameters<typeof prepareOrdinaryWorkspace>[0]["environment"];
};
class CreationStopped extends Error {
  constructor(readonly response: Response) { super(); }
}

export function ordinarySessionCreation(options: {
  access: SessionAccess; libraryId: string; commands: Pick<SessionCommandService, "createSession">;
  session(id: string): SessionRecord | undefined;
  plan(id: string): CreationPlan & { completed: boolean } | undefined;
  reserve(plan: CreationPlan): void;
  dataRoot: string; outsideRoot: string; modelService?: ModelService;
  resolveSettings(cwd?: string): Promise<Record<string, unknown>>;
}) {
  const { access } = options;
  const preparing = new Map<string, Promise<void>>();

  async function catalog(cwd?: string) {
    const [settings, providers] = await Promise.all([options.resolveSettings(cwd), options.modelService?.list()]);
    const model = typeof settings.model === "string" && settings.modelDisabled !== true ? settings.model : undefined;
    const provider = typeof settings.provider === "string" ? settings.provider : undefined;
    const models = (providers ?? []).flatMap(group => group.models.map(item => ({
      id: item.id, label: item.label, provider: item.provider,
    })));
    return { settings, defaults: { model, provider, models } };
  }

  return {
    async models(request: Request, projectId?: string, sessionId?: string): Promise<Response> {
      if (!access.isScoped(request)) return errorResponse(403, "An ordinary session credential is required");
      const project = projectId ? access.creationProject(request, projectId) : undefined;
      if (sessionId && projectId) return errorResponse(400, "Choose a project or a session");
      const verify = () => {
        const denied = access.checkLifetime(request);
        if (denied) return denied;
        if (sessionId) return access.checkTarget(request, sessionId);
        const allowed = projectId
          ? project && access.creationProject(request, projectId)?.path === project.path
          : access.canCreateOutsideProject(request);
        if (!allowed) return errorResponse(403, "Workspace is outside the credential scope");
      };
      const denied = verify();
      if (denied) return denied;
      const session = sessionId ? options.session(sessionId) : undefined;
      if (project) await verifyOrdinaryDirectory(project.path);
      const result = await catalog(session ? sessionSettingsRoot(session) : project?.path ?? options.outsideRoot);
      return verify() ?? jsonResponse(result.defaults);
    },

    async handle(request: Request, body: Record<string, unknown>, reconcileId?: string): Promise<Response> {
      const { id, projectId, location = "current", model, provider } = body;
      if (body.libraryID !== options.libraryId) return errorResponse(409, "Session library has changed");
      if (Object.keys(body).some(field => !allowedFields.has(field)) ||
        typeof id !== "string" || !ORDINARY_PROMPT_ID_PATTERN.test(id) ||
        (reconcileId !== undefined && reconcileId !== id) ||
        (location !== "current" && location !== "worktree") || (!projectId && location === "worktree") ||
        [projectId, model, provider].some(value => value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 256)))
        return errorResponse(400, "Invalid ordinary session creation parameters");
      const project = typeof projectId === "string" ? access.creationProject(request, projectId) : undefined;
      const assertCurrent = () => {
        const expired = access.checkLifetime(request);
        if (expired) throw new CreationStopped(expired);
        if (projectId ? !project || access.creationProject(request, project.id)?.path !== project.path
          : !access.canCreateOutsideProject(request))
          throw new CreationStopped(errorResponse(403, "Workspace is outside the credential scope"));
      };
      const fingerprint = createHash("sha256").update(stringifyCanonicalJson({
        id, projectId: projectId ?? null, location, model: model ?? null, provider: provider ?? null,
      })).digest("hex");
      const reconcile = reconcileId !== undefined;
      const perform = async () => {
        assertCurrent();
        let plan = options.plan(id);
        const existing = options.session(id);
        if (plan && plan.fingerprint !== fingerprint)
          return errorResponse(409, "This session ID is already in use with different creation parameters");
        if (existing && plan?.completed)
          return access.checkTarget(request, id) ?? jsonResponse({ status: "created", session: sessionSidebarRecord(existing) }, reconcile ? 200 : 201);
        if (plan && (plan.projectPath !== (project?.path ?? null) || !project && plan.cwd !== join(options.outsideRoot, id)))
          return errorResponse(409, "The authorized workspace changed before preparation finished");
        const storedSettings = plan ? JSON.parse(plan.settingsJson) as CreationSettings : undefined;
        if (storedSettings && (!isWorkMode(storedSettings.workMode) || !storedSettings.approvalMode ||
            normalizeApprovalMode(storedSettings.approvalMode) !== storedSettings.approvalMode))
          return errorResponse(409, "The original creation plan has no verified permission defaults; creation remains pending for review");
        if (storedSettings && location === "worktree" && !/^[0-9a-f]{40,64}$/.test(storedSettings.baseCommit ?? ""))
          return errorResponse(409, "The original creation plan has no verified Git base; creation remains pending for review");
        if (reconcile) return jsonResponse({ status: existing || plan?.completed ? "unknown" : plan ? "preparing" : "not_created" });
        if (existing || plan?.completed) return errorResponse(409, "The original session is no longer available");
        if (!plan) {
          if (project) await verifyOrdinaryDirectory(project.path);
          assertCurrent();
          const { settings, defaults } = await catalog(project?.path ?? options.outsideRoot);
          const desired = model ?? defaults.model;
          if (!desired || settings.modelDisabled === true) return errorResponse(409, "No enabled model is configured");
          const requestedProvider = provider ?? (desired === defaults.model ? defaults.provider : undefined);
          const selected = defaults.models.find(candidate => candidate.id === desired &&
            (!requestedProvider || candidate.provider === requestedProvider));
          if (!selected && (desired !== defaults.model || provider !== undefined && provider !== defaults.provider))
            return errorResponse(400, "Model is unavailable");
          const agent = settings.agentEnvironment as { kind?: unknown; distribution?: unknown } | undefined;
          const environment = agent?.kind === "wsl"
            ? { kind: "wsl" as const, distribution: typeof agent.distribution === "string" ? agent.distribution : undefined }
            : { kind: "native" as const };
          const cwd = project ? location === "worktree" ? ordinaryWorktreePath(project.path, options.dataRoot, id) : project.path
            : join(options.outsideRoot, id);
          const baseCommit = await inspectOrdinaryWorktreeBase({
            id, cwd, settingsRoot: project?.path, dataRoot: options.dataRoot, location, environment, assertCurrent,
          });
          const permission = settings.permission as { mode?: unknown } | undefined;
          const approvalMode = normalizeApprovalMode(permission?.mode) ?? "ask";
          const workMode = permission?.mode === "plan" ? "plan" : "execute";
          assertCurrent();
          options.reserve({ id, fingerprint, cwd, projectPath: project?.path,
            settingsJson: JSON.stringify({ model: desired, provider: selected?.provider ?? defaults.provider,
              approvalMode, workMode, environment, baseCommit }) });
          plan = options.plan(id)!;
        }
        const settings = storedSettings ?? JSON.parse(plan.settingsJson) as CreationSettings;
        const worktree = await prepareOrdinaryWorkspace({
          id, cwd: plan.cwd, settingsRoot: project?.path, dataRoot: options.dataRoot, location,
          environment: settings.environment, baseCommit: settings.baseCommit, assertCurrent,
        });
        assertCurrent();
        const session = options.commands.createSession({
          id, ordinaryCreation: true, projectId: project?.id, cwd: plan.cwd, model: settings.model,
          metadata: {
            ...(!project ? { desktop: { workspaceMode: "outside_project" } } : {}),
            ...(worktree ? { desktop: { settingsRoot: project!.path, worktree } } : {}),
            runtime: { ...(settings.provider ? { provider: settings.provider } : {}),
              ...(settings.approvalMode ? { approvalMode: settings.approvalMode } : {}),
              ...(settings.workMode ? { workMode: settings.workMode } : {}) },
          },
        });
        return jsonResponse({ status: "created", session: sessionSidebarRecord(session) }, 201);
      };

      let release: (() => void) | undefined;
      let lane: Promise<void> | undefined;
      try {
        if (!reconcile) {
          while (preparing.has(id)) await preparing.get(id);
          lane = new Promise<void>(resolve => { release = resolve; });
          preparing.set(id, lane);
        }
        return await perform();
      } catch (error) {
        if (error instanceof CreationStopped) return error.response;
        return applicationErrorResponse(error, 409);
      } finally {
        if (lane && preparing.get(id) === lane) preparing.delete(id);
        release?.();
      }
    },
  };
}
