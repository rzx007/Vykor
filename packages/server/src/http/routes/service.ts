import { Hono } from "hono";
import { DESKTOP_ID } from "@vykor/plugin-contracts/desktop";
import { MAX_PLUGIN_ARCHIVE_BYTES, pluginArchiveExtension } from "@vykor/plugin-sources";
import { DESKTOP_CATALOG_VERSION, parseSkillMarketplaceInstall } from "@vykor/protocol";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { readInstalledPluginStore, subscribeInstalledPluginChanges, type InstallLocalNativePluginInput, type PreparePluginPublication } from "@vykor/plugins";
import { createMarketplaceRoutes } from "./marketplace.js";
import { openDesktopHostStream } from "./desktop-host-stream.js";

import { errorResponse, isRecord, jsonResponse, MAX_JSON_BODY_BYTES, readJson } from "../support.js";
import type {
  AgentPersonaService,
  ContextService,
  DreamService,
  HooksService,
  OutputStyleService,
  PluginService,
  ProfileService,
  ProjectInitService,
  SkillService,
} from "../../application/index.js";
import type { DaemonControlService } from "../../application/control/index.js";
import type { DaemonOperationLease } from "../../application/control/daemon-operation-gate.js";
import { withStagedPluginArchive } from "../../application/default-services/extensions/plugin-archive-upload.js";
import { PluginInUseError, publishPluginMutation, type PluginInstallLifecycle } from "../../application/plugins/plugin-publication.js";
import type { PluginLifecycle, PluginLifecycleScope } from "../../application/session/plugins/plugin-lifecycle.js";
import type { SessionAccess } from "../control/session-access.js";

export interface ServiceRoutesContext {
  sessionAccess?: SessionAccess;
  desktopChangeRevision?(): number;
  pluginInstallLifecycle?: PluginInstallLifecycle;
  pluginLifecycle?: PluginLifecycle;
  contextService?: ContextService;
  projectSkillRoot?(sessionId: string, cwd: string): string | undefined;
  dreamService?: DreamService;
  profileService?: ProfileService;
  outputStyleService?: OutputStyleService;
  projectInitService?: ProjectInitService;
  pluginService?: PluginService;
  pluginKernel?: import("../../application/plugin-kernel/catalog.js").DaemonPluginKernel;
  skillService?: SkillService;
  resolveStandaloneSkills?(cwd: string, projectRoot?: string): readonly import("@vykor/skills").SkillDefinition[] | undefined;
  agentPersonaService?: AgentPersonaService;
  hooksService?: HooksService;
  control: Pick<
    DaemonControlService,
    | "closeAllRuntimes"
    | "closeRuntimesForCwd"
    | "acquireGlobalMutation"
    | "inspectRuntimeHooks"
    | "runtimeInspectionAvailable"
    | "sessionExists"
  > & Partial<Pick<DaemonControlService, "acquireComposerCatalogUsage">>;
}

export function createServiceRoutes(context: ServiceRoutesContext): Hono {
  return new Hono()
    .route("/plugins/marketplace", createMarketplaceRoutes(
      context.pluginService?.marketplace,
      context.pluginInstallLifecycle,
    ))
    .get("/context/composer-catalog", async (c) => {
      if (!context.contextService?.composerCatalog)
        return errorResponse(501, "Composer catalog is not configured");
      const cwd = c.req.query("cwd");
      if (!cwd?.trim()) return errorResponse(400, "cwd is required");
      const sessionId = c.req.query("sessionId");
      if (sessionId !== undefined && !sessionId.trim()) return errorResponse(400, "sessionId must not be blank");
      let lease: DaemonOperationLease | undefined;
      try {
        // Initial usage can start an agent using the same discovery. Do not interleave it with revocation.
        if (sessionId) lease = context.control.acquireComposerCatalogUsage?.(sessionId, cwd);
        const projectSkillRoot = sessionId ? context.projectSkillRoot?.(sessionId, cwd) : undefined;
        const standaloneSkills = context.resolveStandaloneSkills?.(cwd, projectSkillRoot);
        const catalog = await context.contextService.composerCatalog({ cwd,
          ...(lease && sessionId ? { sessionId } : {}), ...(projectSkillRoot ? { projectSkillRoot } : {}),
          ...(standaloneSkills ? { standaloneSkills } : {}),
        });
        return jsonResponse(sessionId && !lease ? { ...catalog, contextUsage: null } : catalog);
      } catch {
        return errorResponse(500, "Composer catalog could not be loaded");
      } finally {
        lease?.release();
      }
    })
    .get("/context/plugins", async (c) => {
      if (!context.contextService?.plugins)
        return errorResponse(501, "Plugin catalog is not configured");
      const cwd = c.req.query("cwd");
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.contextService.plugins({ cwd }));
      } catch {
        return errorResponse(500, "Plugin catalog could not be loaded");
      }
    })
    .get("/context", async (c) => {
      if (!context.contextService)
        return errorResponse(501, "Context service is not configured");
      const cwd = c.req.query("cwd");
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.contextService.preview({ cwd }));
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/context/status", async (c) => {
      if (!context.contextService)
        return errorResponse(501, "Context service is not configured");
      const cwd = c.req.query("cwd");
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.contextService.status({ cwd }));
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/context/usage", async (c) => {
      if (!context.contextService)
        return errorResponse(501, "Context service is not configured");
      const cwd = c.req.query("cwd");
      if (!cwd) return errorResponse(400, "cwd is required");
      const sessionId = c.req.query("sessionId") || undefined;
      const refreshRaw = c.req.query("refresh");
      const refresh =
        refreshRaw === "true" || refreshRaw === "1"
          ? true
          : refreshRaw === "false" || refreshRaw === "0"
            ? false
            : undefined;
      const previousRaw = c.req.query("previousContextWindow");
      const previousContextWindow =
        previousRaw != null &&
        previousRaw !== "" &&
        Number.isFinite(Number(previousRaw))
          ? Number(previousRaw)
          : undefined;
      try {
        return jsonResponse(
          await context.contextService.usage({
            cwd,
            ...(sessionId ? { sessionId } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(previousContextWindow !== undefined
              ? { previousContextWindow }
              : {}),
          }),
        );
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/dream", async (c) => {
      if (!context.dreamService)
        return errorResponse(501, "Dream service is not configured");
      const body = await readJson(c);
      if (typeof body.cwd !== "string" || !body.cwd.trim()) {
        return errorResponse(400, "cwd is required");
      }
      try {
        const result = await context.dreamService.start({
          cwd: body.cwd,
          sessionId:
            typeof body.sessionId === "string" ? body.sessionId : undefined,
          preview: body.preview === true,
        });
        if (!result.started) {
          return errorResponse(409, result.reason ?? "Dream was not started");
        }
        return jsonResponse({ taskId: result.taskId }, 201);
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/profile", async () => {
      if (!context.profileService)
        return errorResponse(501, "Profile service is not configured");
      try {
        return jsonResponse(await context.profileService.status());
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/profile/init", async () => {
      if (!context.profileService)
        return errorResponse(501, "Profile service is not configured");
      const lease = context.control.acquireGlobalMutation();
      if (!lease) {
        return errorResponse(
          409,
          "Cannot initialize profile while session runs are active",
        );
      }
      try {
        const result = await context.profileService.init();
        await context.control.closeAllRuntimes();
        return jsonResponse(result);
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        lease.release();
      }
    })
    .get("/output-styles", async () => {
      if (!context.outputStyleService)
        return errorResponse(501, "Output style service is not configured");
      try {
        return jsonResponse({
          styles: await context.outputStyleService.list(),
        });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/project/init", async (c) => {
      if (!context.projectInitService)
        return errorResponse(501, "Project init service is not configured");
      const body = await readJson(c);
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.projectInitService.init({ cwd }));
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/plugins/desktop", async c => {
      const received = c.req.query("catalogVersion");
      if (received !== String(DESKTOP_CATALOG_VERSION)) {
        return jsonResponse({ error: "desktop_catalog_version_mismatch", expected: DESKTOP_CATALOG_VERSION, received: received ?? null }, 426);
      }
      if (!context.pluginService?.desktopCatalog) return errorResponse(501, "Desktop contributions are not configured");
      const scoped = context.sessionAccess?.isScoped(c.req.raw);
      const initial = context.desktopChangeRevision?.();
      try {
        const catalog = await context.pluginService.desktopCatalog(context.pluginKernel?.pageAI);
        if (!scoped) return jsonResponse({ ...catalog, catalogVersion: DESKTOP_CATALOG_VERSION });
        const denied = context.sessionAccess?.checkLifetime(c.req.raw);
        if (denied) return denied;
        if (initial !== context.desktopChangeRevision?.()) return errorResponse(409, "Desktop catalog changed");
        const { revision, contributions, settingsByPlugin } = catalog;
        return jsonResponse({ revision, contributions, settingsByPlugin, catalogVersion: DESKTOP_CATALOG_VERSION });
      }
      catch { return errorResponse(409, "Desktop catalog changed or is unavailable"); }
    })
    .get("/plugins/desktop/revisions", c => {
      const request = c.req.raw;
      const access = context.sessionAccess;
      if (!access?.isScoped(request)) return errorResponse(403, "An ordinary extension credential is required");
      if (!context.pluginService?.desktopCatalog) return errorResponse(501, "Desktop contributions are not configured");
      const denied = access.checkLifetime(request);
      if (denied) return denied;
      const path = getInstalledPluginStorePath();
      let detach: (() => void) | undefined;
      const response = openDesktopHostStream<{ revision: number }>({
        attach(send, close) {
          let latest = -1;
          const publish = (revision: number) => {
            if (!detach || revision <= latest) return;
            latest = revision;
            if (access.checkLifetime(request) || !send({ revision })) detach();
          };
          const unsubscribe = subscribeInstalledPluginChanges(path, publish);
          detach = () => {
            detach = undefined;
            unsubscribe();
            close();
          };
          // Subscribe first so a commit racing the initial read is still delivered.
          void readInstalledPluginStore(path).then(store => publish(store.revision), () => detach?.());
          return "desktop-catalog";
        },
        detach: () => detach?.(),
      }, access.streamSignal(request));
      return response ?? errorResponse(503, "Desktop catalog change stream is unavailable");
    })
    .get("/plugins/:id/desktop/resources/:resourceId", async c => {
      if (!context.pluginService?.desktopResource) return errorResponse(501, "Desktop resources are not configured");
      const scope = c.req.query("scope");
      const expectedPackageDigest = c.req.query("expectedPackageDigest");
      if ((scope !== "user" && scope !== "managed") || !expectedPackageDigest || !/^[a-f0-9]{64}$/.test(expectedPackageDigest)) {
        return errorResponse(400, "Valid scope and expectedPackageDigest are required");
      }
      const scoped = context.sessionAccess?.isScoped(c.req.raw);
      const initial = context.desktopChangeRevision?.();
      const pluginId = c.req.param("id"), resourceId = c.req.param("resourceId");
      const rawRevision = c.req.query("revision");
      const revision = Number(rawRevision);
      if (scoped) {
        const [id, role, extra] = resourceId.split(":");
        const params = new URL(c.req.url).searchParams;
        if (!rawRevision || !/^\d+$/.test(rawRevision) || !Number.isSafeInteger(revision) ||
          params.size !== 3 || !/^[a-z0-9.-]+$/.test(pluginId) ||
          !DESKTOP_ID.test(id ?? "") || extra !== undefined || !["html", "image", "cover", "component"].includes(role ?? ""))
          return errorResponse(400, "Invalid desktop resource reference");
      }
      try {
        const resource = await context.pluginService.desktopResource({
          pluginId, resourceId, scope, expectedPackageDigest, ...(scoped ? { revision } : {}),
        });
        if (scoped) {
          const denied = context.sessionAccess?.checkLifetime(c.req.raw);
          if (denied) return denied;
          if (initial !== context.desktopChangeRevision?.()) return errorResponse(409, "Desktop catalog changed");
        }
        return jsonResponse(resource);
      } catch { return errorResponse(409, "Desktop resource is unavailable or changed"); }
    })
    .get("/plugins", async (c) => {
      if (!context.pluginService)
        return errorResponse(501, "Plugin service is not configured");
      const cwd = c.req.query("cwd") ?? undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.pluginService.list({ cwd, installationState: context.pluginKernel?.installationState }));
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/plugins/preview-local", async c => {
      if (!context.pluginService?.previewLocal) return errorResponse(501, "Local preview is not configured");
      const { cwd, sourcePath } = await readJson(c);
      if (typeof cwd !== "string" || typeof sourcePath !== "string" || !sourcePath)
        return errorResponse(400, "cwd and sourcePath are required");
      try { return jsonResponse(await context.pluginService.previewLocal({ cwd, sourcePath })); }
      catch (error) { return errorResponse(400, error instanceof Error ? error.message : String(error)); }
    })
    .post("/plugins/install-local", (c) =>
      installLocalPlugin(context, c, false),
    )
    .post("/plugins/link-local", (c) => installLocalPlugin(context, c, true))
    .post("/plugins/archive/preview", c => handlePluginArchiveUpload(context, c.req.raw, "preview"))
    .post("/plugins/archive/install", c => handlePluginArchiveUpload(context, c.req.raw, "install"))
    .post("/plugins/git/preview", async (c) => {
      if (!context.pluginService?.previewGit) return pluginArchiveErrorResponse(501, "plugin_git_not_configured", "Plugin Git preview is not configured");
      let body: Record<string, unknown>;
      try {
        body = await readJson(c);
      } catch (error) {
        return pluginArchiveErrorResponse(400, "plugin_git_invalid_request", error instanceof Error ? error.message : String(error));
      }
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      const url = typeof body.url === "string" ? body.url : undefined;
      const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref : undefined;
      if (!cwd || !url) return pluginArchiveErrorResponse(400, "plugin_git_invalid_request", "cwd and url are required");
      const admissionDenied = () => pluginSourceAdmissionDenied(context, c.req.raw, cwd);
      try {
        const denied = admissionDenied();
        if (denied) return denied;
        const preview = await context.pluginService.previewGit({ cwd, url, ref });
        const scoped = context.sessionAccess?.isScoped(c.req.raw);
        return admissionDenied() ?? jsonResponse(scoped ? redactPluginSourceDiagnostics(preview) : preview);
      } catch (error) {
        return admissionDenied() ?? pluginArchiveFailureResponse(error, context.sessionAccess?.isScoped(c.req.raw), "git");
      }
    })
    .post("/plugins/git/install", async (c) => {
      if (!context.pluginService?.installGit) return pluginArchiveErrorResponse(501, "plugin_git_not_configured", "Plugin Git installation is not configured");
      let body: Record<string, unknown>;
      try {
        body = await readJson(c);
      } catch (error) {
        return pluginArchiveErrorResponse(400, "plugin_git_invalid_request", error instanceof Error ? error.message : String(error));
      }
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      const url = typeof body.url === "string" ? body.url : undefined;
      const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref : undefined;
      const expectedSourceDigest = typeof body.expectedSourceDigest === "string" ? body.expectedSourceDigest : undefined;
      const approvedPermissions = Array.isArray(body.approvedPermissions) && body.approvedPermissions.every((item) => typeof item === "string")
        ? body.approvedPermissions as string[]
        : undefined;
      if (!cwd || !url || !expectedSourceDigest || !approvedPermissions) {
        return pluginArchiveErrorResponse(400, "plugin_git_invalid_request", "cwd, url, expectedSourceDigest and approvedPermissions are required");
      }
      const admissionDenied = () => pluginSourceAdmissionDenied(context, c.req.raw, cwd);
      const scoped = context.sessionAccess?.isScoped(c.req.raw);
      try {
        const denied = admissionDenied();
        if (denied) return denied;
        return await installPlugin(context, checks => context.pluginService!.installGit!({
          cwd, url, ref, expectedSourceDigest, approvedPermissions,
          ...(body.allowSourceChange === true && { allowSourceChange: true }),
          ...checks,
        }), scoped ? admissionDenied : undefined);
      } catch (error) {
        return admissionDenied() ?? pluginArchiveFailureResponse(error, scoped, "git");
      }
    })
    .post("/plugins/:id/enable", async (c) =>
      setPluginEnabled(context, c.req.param("id"), true, await readJson(c)),
    )
    .post("/plugins/:id/disable", async (c) =>
      setPluginEnabled(context, c.req.param("id"), false, await readJson(c)),
    )
    .delete("/plugins/:id", async (c) => {
      const service = context.pluginService;
      if (!service?.uninstall)
        return errorResponse(501, "Plugin uninstall is not configured");
      const body = await readJson(c);
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      const id = c.req.param("id");
      return changePlugin(context, "uninstall", beforePublish => service.uninstall!({ cwd, id, beforePublish }));
    })
    .post("/plugins/reload", async (c) => {
      const service = context.pluginService;
      if (!service)
        return errorResponse(501, "Plugin service is not configured");
      const body = await readJson(c);
      const cwd =
        typeof body.cwd === "string"
          ? body.cwd
          : (c.req.query("cwd") ?? undefined);
      if (!cwd) return errorResponse(400, "cwd is required");
      return runPluginMutation(
        context,
        { kind: "cwd", cwd },
        "Cannot reload plugins while session runs are active for this cwd",
        500,
        async () => {
          await context.control.closeRuntimesForCwd(cwd);
          const listed = await service.list({ cwd });
          return jsonResponse({
            ...listed,
            message:
              "Plugins rediscovered; session runtimes will reload on next use.",
          });
        },
      );
    })
    .get("/skills", async () => {
      if (!context.skillService)
        return errorResponse(501, "Skill service is not configured");
      try {
        return jsonResponse(await context.skillService.list());
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/skills/marketplace", async () => {
      if (!context.skillService?.listMarketplace)
        return errorResponse(501, "Skill marketplace is not configured");
      try {
        return jsonResponse(await context.skillService.listMarketplace());
      } catch (error) {
        return errorResponse(502, error instanceof Error ? error.message : String(error));
      }
    })
    .post("/skills/marketplace/install", async (c) => {
      const skillService = context.skillService;
      if (!skillService?.prepareMarketplaceInstall)
        return errorResponse(501, "Skill marketplace is not configured");
      try {
        const input = parseSkillMarketplaceInstall(await readJson(c));
        const prepared = await skillService.prepareMarketplaceInstall(input);
        try {
          const lease = context.control.acquireGlobalMutation();
          if (!lease) return errorResponse(409, "请等当前对话运行结束后再安装技能。");
          try {
            await prepared.commit();
          } finally {
            lease.release();
          }
        } finally {
          await prepared.cleanup();
        }
        return jsonResponse(await skillService.list());
      } catch (error) {
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      }
    })
    .delete("/skills/:id", async (c) => {
      if (!context.skillService)
        return errorResponse(501, "Skill service is not configured");
      const lease = context.control.acquireGlobalMutation();
      if (!lease)
        return errorResponse(
          409,
          "Cannot remove skills while session runs are active",
        );
      try {
        const body = await readJson(c);
        if (typeof body.expectedContent !== "string") {
          return errorResponse(400, "expectedContent is required");
        }
        const result = await context.skillService.remove({
          id: c.req.param("id"),
          expectedContent: body.expectedContent,
        });
        return jsonResponse(result);
      } catch (error) {
        return errorResponse(
          400,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        lease.release();
      }
    })
    .get("/agent-personas", async () => {
      if (!context.agentPersonaService)
        return errorResponse(501, "Agent persona service is not configured");
      try {
        return jsonResponse(await context.agentPersonaService.list());
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/hooks", async (c) => {
      if (!context.hooksService)
        return errorResponse(501, "Hooks service is not configured");
      const cwd = c.req.query("cwd") ?? undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      const sessionId = c.req.query("sessionId") ?? undefined;
      try {
        const listed = await context.hooksService.list({
          cwd,
          ...(sessionId ? { sessionId } : {}),
        });
        const hooks = [...listed.hooks];
        if (sessionId && context.control.runtimeInspectionAvailable) {
          if (!context.control.sessionExists(sessionId)) {
            return errorResponse(404, "Session not found");
          }
          for (const hook of await context.control.inspectRuntimeHooks(
            sessionId,
          )) {
            if (
              !hooks.some(
                (row) => row.id === hook.id && row.origin === hook.origin,
              )
            ) {
              hooks.push(hook);
            }
          }
        }
        return jsonResponse({ hooks });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
}

async function handlePluginArchiveUpload(context: ServiceRoutesContext, request: Request, action: "preview" | "install"): Promise<Response> {
  const service = context.pluginService;
  if (!(action === "preview" ? service?.previewArchive : service?.installArchive))
    return pluginArchiveErrorResponse(501, "plugin_archive_not_configured", "Plugin archive operation is not configured");
  const contentType = request.headers.get("content-type");
  if (!request.body || !contentType || !/^multipart\/form-data\s*;/i.test(contentType))
    return pluginArchiveErrorResponse(400, "plugin_archive_invalid_request", "Expected a multipart plugin archive upload");
  const access = context.sessionAccess;
  const scope = access?.scopeSignal(request);
  const signal = scope ? AbortSignal.any([scope, request.signal]) : request.signal;
  const uploadLimit = MAX_PLUGIN_ARCHIVE_BYTES + MAX_JSON_BODY_BYTES;
  const tooLarge = () => pluginArchiveErrorResponse(413, "plugin_archive_too_large", "The plugin archive exceeds the upload size limit");
  if (Number(request.headers.get("content-length")) > uploadLimit) return tooLarge();

  let received = 0;
  let form: Awaited<ReturnType<Response["formData"]>>;
  try {
    const boundedBody = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > uploadLimit) throw new Error("Plugin archive upload too large");
        controller.enqueue(chunk);
      },
    }), { signal });
    form = await new Response(boundedBody, { headers: { "content-type": contentType } }).formData();
  } catch {
    return access?.checkLifetime(request) ?? access?.checkAdmission(request) ??
      (received > uploadLimit ? tooLarge() : pluginArchiveErrorResponse(400, "plugin_archive_invalid_request", "Invalid multipart plugin archive upload"));
  }

  const metadata = form.get("metadata");
  const archive = form.get("archive");
  let body: unknown;
  try {
    if (typeof metadata === "string" && Buffer.byteLength(metadata) <= MAX_JSON_BODY_BYTES) body = JSON.parse(metadata);
  } catch { /* Invalid metadata is handled below. */ }
  if (!isRecord(body) || typeof body.cwd !== "string" || !body.cwd.trim() ||
    !archive || typeof archive === "string" || form.getAll("archive").length !== 1 ||
    form.getAll("metadata").length !== 1 || "archivePath" in body)
    return pluginArchiveErrorResponse(400, "plugin_archive_invalid_request", "A file and valid plugin archive metadata are required");
  if (archive.size > MAX_PLUGIN_ARCHIVE_BYTES) return tooLarge();
  const extension = pluginArchiveExtension(archive.name);
  if (!extension)
    return pluginArchiveErrorResponse(400, "plugin_archive_invalid_extension", "The plugin archive must be ZIP, TAR, TAR.GZ or TGZ");

  const { cwd, expectedArchiveDigest, approvedPermissions, allowSourceChange } = body;
  if (action === "install" && (typeof expectedArchiveDigest !== "string" || !expectedArchiveDigest ||
    !Array.isArray(approvedPermissions) || !approvedPermissions.every(item => typeof item === "string") ||
    (allowSourceChange !== undefined && typeof allowSourceChange !== "boolean")))
    return pluginArchiveErrorResponse(400, "plugin_archive_invalid_request", "Valid expectedArchiveDigest and approvedPermissions are required");
  const admissionDenied = () => pluginSourceAdmissionDenied(context, request, cwd);

  try {
    const beforeWriting = admissionDenied();
    if (beforeWriting) return beforeWriting;
    return await withStagedPluginArchive(archive, extension, signal, async archivePath => {
      const beforeDispatch = admissionDenied();
      if (beforeDispatch) return beforeDispatch;
      if (action === "preview") {
        const preview = await service!.previewArchive!({ cwd, archivePath });
        return admissionDenied() ?? jsonResponse(scope ? redactPluginSourceDiagnostics(preview) : preview);
      }
      return await installPlugin(context, checks => service!.installArchive!({
        cwd, archivePath, expectedArchiveDigest: expectedArchiveDigest as string, approvedPermissions: approvedPermissions as string[],
        ...(allowSourceChange === true && { allowSourceChange: true }),
        ...checks,
      }), scope ? admissionDenied : undefined);
    });
  } catch (error) {
    return admissionDenied() ?? pluginArchiveFailureResponse(error, Boolean(scope));
  }
}

function pluginSourceAdmissionDenied(context: ServiceRoutesContext, request: Request, cwd: string): Response | undefined {
  const access = context.sessionAccess;
  const denied = access?.checkLifetime(request) ?? access?.checkAdmission(request);
  if (denied) return denied;
  if (access?.restrictsDesktopProjects(request) && !access.permitsDesktopProjectPath(request, cwd))
    return errorResponse(403, "The Desktop credential does not allow this project directory");
}

async function installPlugin(
  context: ServiceRoutesContext,
  install: (checks: Pick<InstallLocalNativePluginInput, "beforePublish" | "validateBeforeCommit">) => Promise<{ message: string }>,
  admissionDenied?: () => Response | undefined,
): Promise<Response> {
  const { result, notification } = await publishPluginMutation("install", context.pluginInstallLifecycle, beforePublish => install({
    ...(beforePublish && { beforePublish }),
    ...(admissionDenied && { validateBeforeCommit: async () => {
      if (admissionDenied()) throw new Error("Plugin installation grant lost");
    } }),
  }));
  if (!notification)
    return jsonResponse({ message: `${result.message} 能力就绪后可在后续对话中使用。` });
  return jsonResponse({ message: `${result.message} 会话更新未能启动，可在任务结束后使用 /reload-plugins。` });
}

function redactPluginSourceDiagnostics<Preview extends { diagnostics: { code: string; severity: string; phase: string; message: string }[] }>(preview: Preview) {
  return { ...preview, diagnostics: preview.diagnostics.map(({ code, severity, phase }) =>
    ({ code, severity, phase, message: "The plugin source reported a diagnostic." })) };
}

function pluginArchiveErrorResponse(
  status: number,
  code: string,
  message: string,
  diagnostics?: unknown,
): Response {
  return jsonResponse({ code, message, ...(Array.isArray(diagnostics) ? { diagnostics } : {}) }, status);
}

function pluginArchiveFailureResponse(error: unknown, redactArchiveDetails = false, source: "archive" | "git" = "archive"): Response {
  if (error instanceof PluginInUseError) return pluginArchiveErrorResponse(409, "plugin_in_use", error.message);
  const fallback = source === "archive" ? "The plugin archive could not be processed." : "The plugin Git source could not be processed.";
  if (error && typeof error === "object" && "body" in error) {
    const body = (error as { body?: unknown }).body;
    if (body && typeof body === "object" && typeof (body as { code?: unknown }).code === "string" && typeof (body as { message?: unknown }).message === "string") {
      const archive = body as { code: string; message: string; diagnostics?: unknown };
      const status = archive.code === "plugin_archive_changed" || archive.code === "plugin_archive_managed_conflict" || archive.code === "plugin_archive_permissions_not_approved" ? 409 : 400;
      if (redactArchiveDetails) {
        const message = archive.code === "plugin_archive_changed" ? "The plugin archive changed after preview. Select it again."
          : archive.code === "plugin_git_changed" ? "The plugin Git source changed after preview. Preview it again." : fallback;
        const diagnostics = Array.isArray(archive.diagnostics)
          ? archive.diagnostics.filter(item => isRecord(item) && typeof item.code === "string").map(item => ({ code: item.code }))
          : undefined;
        return pluginArchiveErrorResponse(status, archive.code, message, diagnostics);
      }
      return pluginArchiveErrorResponse(status, archive.code, archive.message, archive.diagnostics);
    }
  }
  return pluginArchiveErrorResponse(400, `plugin_${source}_failed`, redactArchiveDetails ? fallback : error instanceof Error ? error.message : String(error));
}

async function setPluginEnabled(
  context: ServiceRoutesContext,
  id: string,
  enabled: boolean,
  body: Record<string, unknown>,
): Promise<Response> {
  const service = context.pluginService;
  if (!service)
    return errorResponse(501, "Plugin service is not configured");
  if (!id) return errorResponse(400, "plugin id is required");
  const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
  if (!cwd) return errorResponse(400, "cwd is required");
  return changePlugin(context, enabled ? "enable" : "disable", async beforePublish => service.setEnabled({ id, cwd, enabled, beforePublish }));
}

async function changePlugin(
  context: ServiceRoutesContext,
  action: "enable" | "disable" | "uninstall",
  commit: (beforePublish?: PreparePluginPublication) => Promise<{ message: string }>,
): Promise<Response> {
  if (!context.pluginInstallLifecycle?.beforePublish) return errorResponse(501, "Plugin maintenance is not configured");
  try {
    const { result } = await publishPluginMutation(action, context.pluginInstallLifecycle, commit);
    return jsonResponse({ message: result.message });
  } catch (error) {
    return errorResponse(error instanceof PluginInUseError ? 409 : 400, error instanceof Error ? error.message : String(error));
  }
}

async function runPluginMutation(
  context: ServiceRoutesContext,
  scope: PluginLifecycleScope,
  busyMessage: string,
  failureStatus: 400 | 500,
  work: () => Promise<Response>,
): Promise<Response> {
  if (!context.pluginLifecycle) return errorResponse(501, "Plugin maintenance is not configured");
  try {
    return await context.pluginLifecycle.tryWithMaintenance(scope, work) ?? errorResponse(409, busyMessage);
  } catch (error) {
    return errorResponse(failureStatus, error instanceof Error ? error.message : String(error));
  }
}

async function installLocalPlugin(
  context: ServiceRoutesContext,
  c: any,
  link: boolean,
): Promise<Response> {
  if (!context.pluginService?.installLocal)
    return errorResponse(501, "Plugin installation is not configured");
  const body = await readJson(c);
  const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
  const sourcePath =
    typeof body.sourcePath === "string" ? body.sourcePath : undefined;
  const scope = body.scope;
  const approvedPermissions = Array.isArray(body.approvedPermissions)
    ? body.approvedPermissions.filter(
        (item): item is string => typeof item === "string",
      )
    : [];
  if (!cwd || !sourcePath || scope !== "user") {
    return errorResponse(400, "cwd, sourcePath and user scope are required");
  }
  try {
    return await installPlugin(context, checks => context.pluginService!.installLocal!({
      cwd,
      sourcePath,
      ...(typeof body.expectedSourceDigest === "string" && { expectedSourceDigest: body.expectedSourceDigest }),
      ...(body.allowSourceChange === true && { allowSourceChange: true }),
      scope,
      approvedPermissions,
      link,
      ...checks,
    }));
  } catch (error) {
    return errorResponse(
      error instanceof PluginInUseError ? 409 : 400,
      error instanceof Error ? error.message : String(error),
    );
  }
}
