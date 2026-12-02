import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { normalizeApprovalMode } from "@vykor/host-config";
import { executionObservationDto } from "../mappers/execution-observability.js";
import { withProviderConfigurationUpdate } from "../provider-configuration-update.js";

import {
  mergeCommandCatalog,
  type CommandCatalogProvider,
} from "../../commands/index.js";
import {
  applicationErrorResponse,
  errorResponse,
  jsonResponse,
  readJson,
  type VykorServerHealth,
} from "../support.js";
import type {
  ModelService,
  RemoveProviderConnectionInput,
  ProviderService,
  SettingsService,
} from "../../application/index.js";
import type { DaemonControlService } from "../../application/control/index.js";
import type { ApplicationRetentionService } from "../../application/retention/application-retention-service.js";
import { DEFAULT_ATTACHMENT_LIMITS } from "@vykor/services";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_EXTENSION_READ_FEATURE, parseExecutionObservationFilter } from "@vykor/protocol";
import type { AttachmentLimits, RuntimeDefaults, ServerCapabilities } from "@vykor/protocol";
import { settingsPatchRuntimeImpact } from "../../application/default-services/configuration/settings-service.js";
import { readProviderDefaultModel, updateProviderDefaultModel } from "../../application/default-services/configuration/default-model-selection.js";
import type { PluginLifecycle } from "../../application/session/plugins/plugin-lifecycle.js";
import { exportPortableSettings, parsePortableSettings, portableSettingsFrom } from "../../application/settings/settings-transfer.js";
import { isSettingsPreferencesPatch, providerConfiguration, settingsPreferences } from "./settings-projections.js";

export interface SystemRoutesContext {
  restartPreparedHealth?: () => (VykorServerHealth & { ready: false; accepting: false; restartPrepared: true }) | undefined;
  memoryManagementReady?: boolean;
  pluginAppsReady?: boolean;
  sessionFilesReady?: boolean;
  browserBridgeReady?: () => boolean;
  pluginLifecycle?: PluginLifecycle;
  version?: string;
  commandCatalog?: CommandCatalogProvider;
  resolveRuntimeSettings?: (cwd?: string) => Promise<Record<string, unknown>>;
  settingsService?: SettingsService;
  settingsLibraryID?: string;
  settingsTransferAccess?: (request: Request) => Response | undefined;
  desktopScoped?: (request: Request) => boolean;
  providerService?: ProviderService;
  modelService?: ModelService;
  control: Pick<
    DaemonControlService,
    | "acquireGlobalMutation"
    | "closeAllRuntimes"
    | "invalidateRuntimes"
    | "healthSnapshot"
    | "runtimeSnapshot"
    | "inspectRun"
    | "listProjectionDiagnostics"
    | "queryExecutionObservations"
  >;
  capabilities?: ServerCapabilities;
  scopedSessionReadsReady?: boolean;
  desktopExtensionReadsReady?: boolean;
  /** Random per-daemon-boot MCP OAuth instance id advertised in capabilities. */
  mcpOAuthInstanceId?: string;
  attachmentLimits?: AttachmentLimits;
  retention?: Pick<
    ApplicationRetentionService,
    "scanAttachments" | "repairAttachments" | "gcAttachments"
  >;
}

function withSessionFiles(capabilities: ServerCapabilities, ready = false): ServerCapabilities {
  const { sessionFiles: _sessionFiles, ...features } = capabilities.features;
  return { ...capabilities, features: { ...features, ...(ready ? { sessionFiles: 1 } : {}) } };
}

export function createSystemRoutes(context: SystemRoutesContext): Hono {
  const defaultModelBootId = randomUUID();
  const patchSettings = async (c: Context, kind?: "preferences" | "portable") => {
    if (!context.settingsService)
      return errorResponse(501, "Settings service is not configured");
    let input;
    try { input = await readJson(c); }
    catch (error) {
      if (kind !== "portable") throw error;
      return errorResponse(400, error instanceof Error ? error.message : String(error));
    }
    if (kind === "portable") {
      const denied = context.settingsTransferAccess?.(c.req.raw);
      if (denied) return denied;
    }
    if (kind === "preferences" && !isSettingsPreferencesPatch(input))
      return errorResponse(400, "设置请求不属于可编辑偏好，或缺少原值。");
    if (kind !== "portable" && Object.hasOwn(input, "importConfiguration"))
      return errorResponse(400, "请通过配置迁移入口导入设置。");
    if (kind === "portable" && (!context.settingsLibraryID || input.libraryID !== context.settingsLibraryID))
      return errorResponse(409, "导入预览所属的后台数据库已变化，请重新选择文件。");
    const body = kind === "portable" ? { importConfiguration: input } : input;
    const impact = settingsPatchRuntimeImpact(body);
    const lease = context.control.acquireGlobalMutation();
    if (!lease && impact === "restart")
      return errorResponse(409, "Cannot update daemon settings while session runs are active");
    let saved = false;
    try {
      const result = await context.settingsService.patch(body);
      saved = true;
      if (result.restartRuntimes) {
        if (!lease)
          return errorResponse(409, "Cannot update daemon settings while session runs are active");
        await context.control.closeAllRuntimes();
      } else if (result.invalidateRuntimes) {
        await context.control.invalidateRuntimes();
      }
      if (kind === "portable") {
        const portable = portableSettingsFrom(result.settings);
        return jsonResponse({ settings: Object.assign({}, ...Object.values(portable.groups)) });
      }
      if (kind !== "preferences") return jsonResponse({ settings: result.settings });
      try {
        return jsonResponse(settingsPreferences(await context.settingsService.get()));
      } catch {
        return jsonResponse({ code: "settings_preferences_saved", error: "设置已保存，但读取最新状态失败。请重新读取。" }, 500);
      }
    } catch (error) {
      if (kind === "portable" && (saved ||
        error instanceof Error && "code" in error && error.code === "portable_settings_saved"))
        return jsonResponse({ code: "portable_settings_saved", error: "配置已保存，请重新读取后核对运行状态。" }, 500);
      return errorResponse(
        error instanceof Error && "code" in error && error.code === "settings_conflict" ? 409 : 400,
        error instanceof Error && "code" in error && error.code === "settings_conflict" ? "权限或访问边界已被其他入口修改。请重新读取后保存。" : error instanceof Error ? error.message : String(error),
      );
    } finally {
      lease?.release();
    }
  };
  return new Hono()
    .use("/providers/*", async (c, next) => {
      if (c.req.method === "GET" || c.req.path === "/providers/connection-test") return next();
      await withProviderConfigurationUpdate(context.control, next);
    })
    .use("/settings", async (c, next) => {
      if (c.req.method !== "PATCH" || !context.pluginLifecycle) return next();
      let body: Record<string, unknown>;
      try { body = await readJson(c); } catch { return next(); }
      if (!Object.hasOwn(body, "plugins") && !(typeof body.path === "string" && body.path.startsWith("plugins."))) return next();
      await context.pluginLifecycle.withMutation({ kind: "global" }, async () => { await next(); });
    })
    .get("/capabilities", async () =>
      jsonResponse(
        withSessionFiles(context.capabilities ??
          ({
            serverVersion: context.version ?? "0.1.0",
            protocol: { version: CURRENT_PROTOCOL_VERSION },
            features: {
              steer: 2,
              runAttempts: 1,
              toolAttempts: 1,
              jobs: 3,
              schedules: 1,
              workflow: 2,
              durableChannels: 1,
              backup: 1,
              retention: 1,
              permissionApprovals: 1,
              maintenanceSettings: 1,
              safeRestart: 1,
              attachments: 1,
              pluginCapabilities: 1,
              ...(context.pluginAppsReady ? { pluginApps: 1 } : {}),
              ...(context.browserBridgeReady?.() ? { browserBridge: 1 } : {}),
              mcpOAuth: 1,
              executionObservability: 1,
              structuredDelivery: 1,
              ...(context.scopedSessionReadsReady ? {
                scopedSessionReads: 3, ordinarySessionPrompt: 3, ordinarySessionCreate: 2, ordinarySessionControl: 1,
                auxiliarySessions: 2,
                scopedSessionActivity: 1,
                ordinarySessionOperations: 1,
              } : {}),
              ...(context.desktopExtensionReadsReady ? { [DESKTOP_EXTENSION_READ_FEATURE]: 1 } : {}),
              ...(context.memoryManagementReady ? { memoryManagement: 1 } : {}),
            },
            attachments: {
              limits: context.attachmentLimits ?? DEFAULT_ATTACHMENT_LIMITS,
              uploadModes: ["single"],
            },
            ...(context.mcpOAuthInstanceId
              ? { mcpOAuth: { instanceId: context.mcpOAuthInstanceId } }
              : {}),
            ...(context.settingsService?.agentEnvironmentCapabilities
              ? {
                  agentEnvironments:
                    await context.settingsService.agentEnvironmentCapabilities(),
                }
              : {}),
          } satisfies ServerCapabilities), context.sessionFilesReady),
      ),
    )
    .get("/health", () => {
      const prepared = context.restartPreparedHealth?.();
      if (prepared) return jsonResponse(prepared);
      return jsonResponse({
        ok: true,
        ...(context.version ? { version: context.version } : {}),
        ...context.control.healthSnapshot(),
      } satisfies VykorServerHealth);
    })
    .get("/debug/process", () => jsonResponse({ pid: process.pid }))
    .get("/debug/runtime", (c) => {
      const snapshot = context.control.runtimeSnapshot();
      if (!context.desktopScoped?.(c.req.raw)) return jsonResponse(snapshot);
      return jsonResponse({
        coordinator: snapshot.coordinator,
        permissions: { byStatus: { pending: snapshot.permissions.byStatus.pending ?? 0 } },
      });
    })
    .get("/debug/runs/:runId", (c) => {
      const inspection = context.control.inspectRun(c.req.param("runId"), {
        includeContent: c.req.query("includeContent") === "true",
      });
      return inspection
        ? jsonResponse(inspection)
        : errorResponse(404, "Run not found");
    })
    .get("/debug/projection-settlements", (c) =>
      jsonResponse(
        context.control.listProjectionDiagnostics({
          includeContent: c.req.query("includeContent") === "true",
        }),
      ),
    )
    .get("/debug/executions", (c) => {
      try {
        const query = Object.fromEntries(new URL(c.req.url).searchParams.entries());
        return jsonResponse(
          executionObservationDto(context.control.queryExecutionObservations(parseExecutionObservationFilter(query))),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return message.startsWith("invalid_")
          ? errorResponse(400, message)
          : errorResponse(500, "execution_observation_query_failed");
      }
    })
    .get("/attachments/storage", async () => {
      if (!context.retention) {
        return errorResponse(
          501,
          "Attachment storage diagnostics are not configured",
        );
      }
      try {
        return jsonResponse(await context.retention.scanAttachments());
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/attachments/storage/actions", async (c) => {
      if (!context.retention) {
        return errorResponse(
          501,
          "Attachment storage diagnostics are not configured",
        );
      }
      const body = (await readJson(c)) as { action?: unknown };
      if (!["repair-safe", "gc"].includes(String(body.action))) {
        return errorResponse(400, "action must be repair-safe or gc");
      }
      const lease = context.control.acquireGlobalMutation();
      if (!lease)
        return errorResponse(
          409,
          "Cannot clean attachment storage while runs are active",
        );
      try {
        return jsonResponse(
          body.action === "repair-safe"
            ? await context.retention.repairAttachments()
            : await context.retention.gcAttachments(),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResponse(
          message.includes("attachment_gc_busy") ? 409 : 500,
          message,
        );
      } finally {
        lease.release();
      }
    })
    .get("/runtime/defaults", async (c) => {
      const cwd = c.req.query("cwd");
      if (cwd !== undefined && !isAbsolute(cwd)) return errorResponse(400, "cwd must be an absolute path");
      const settings = await (context.resolveRuntimeSettings?.(cwd) ?? context.settingsService?.get()) ?? {};
      const permission = settings.permission as { mode?: unknown } | undefined;
      const plugins = settings.plugins as { enabled?: unknown } | undefined;
      const { model, provider, maxTurns } = settings;
      return jsonResponse({
        ...(typeof model === "string" && model.trim() ? { model } : {}),
        ...(typeof provider === "string" && provider.trim() ? { provider } : {}),
        modelDisabled: settings.modelDisabled === true,
        approvalMode: normalizeApprovalMode(permission?.mode) ?? "ask",
        workMode: permission?.mode === "plan" ? "plan" : "execute",
        ...(typeof maxTurns === "number" && Number.isSafeInteger(maxTurns) && maxTurns >= 0 ? { maxTurns } : {}),
        showReasoning: settings.showReasoning === true,
        pluginsEnabled: plugins?.enabled !== false,
      } satisfies RuntimeDefaults);
    })
    .get("/commands", async (c) => {
      const cwd = c.req.query("cwd");
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        const extras = context.commandCatalog
          ? await context.commandCatalog.list({ cwd })
          : [];
        return jsonResponse({ commands: mergeCommandCatalog(extras) });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/settings", async () => {
      if (!context.settingsService)
        return errorResponse(501, "Settings service is not configured");
      try {
        return jsonResponse({ settings: await context.settingsService.get() });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .get("/settings/preferences", async () => {
      if (!context.settingsService)
        return errorResponse(501, "Settings service is not configured");
      try {
        return jsonResponse(settingsPreferences(await context.settingsService.get()));
      } catch (error) {
        return errorResponse(500, error instanceof Error ? error.message : String(error));
      }
    })
    .patch("/settings/preferences", (c) => patchSettings(c, "preferences"))
    .get("/settings/portable", async () => {
      if (!context.settingsService || !context.settingsLibraryID)
        return errorResponse(501, "Settings service is not configured");
      return jsonResponse(await exportPortableSettings());
    })
    .post("/settings/portable/preview", async (c) => {
      if (!context.settingsService || !context.settingsLibraryID)
        return errorResponse(501, "Settings service is not configured");
      try {
        const value = parsePortableSettings(await readJson(c));
        return jsonResponse({ libraryID: context.settingsLibraryID, value, baseline: await exportPortableSettings() });
      } catch (error) {
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      }
    })
    .patch("/settings/portable", (c) => patchSettings(c, "portable"))
    .patch("/settings", (c) => patchSettings(c))
    .get("/providers/configuration", async () => {
      if (!context.settingsService)
        return errorResponse(501, "Settings service is not configured");
      try {
        return jsonResponse(providerConfiguration(await context.settingsService.get()));
      } catch (error) {
        return errorResponse(500, error instanceof Error ? error.message : String(error));
      }
    })
    .get("/providers", async () => {
      if (!context.providerService)
        return errorResponse(501, "Provider service is not configured");
      try {
        return jsonResponse({
          providers: await context.providerService.list(),
        });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    })
    .post("/providers/custom", async (c) => {
      if (!context.providerService?.create)
        return errorResponse(501, "Custom provider creation is not configured");
      try {
        const provider = await context.providerService.create(
          (await readJson(c)) as never,
        );
        await context.control.invalidateRuntimes();
        return jsonResponse({ provider }, 201);
      } catch (error) {
        return providerMutationErrorResponse(error);
      }
    })
    .post("/providers/catalog/:id/connect", async (c) => {
      if (!context.providerService?.connectCatalog) {
        return errorResponse(
          501,
          "Catalog provider connections are not configured",
        );
      }
      try {
        const body = (await readJson(c)) as {
          apiKey?: unknown;
          headers?: unknown;
          secretHeaders?: unknown;
        };
        const input = {
          apiKey: typeof body.apiKey === "string" ? body.apiKey : "",
          ...("headers" in body
            ? { headers: body.headers as Record<string, string> }
            : {}),
          ...("secretHeaders" in body ? { secretHeaders: body.secretHeaders as Record<string, string | null> } : {}),
        };
        const provider = await context.providerService.connectCatalog(
          c.req.param("id"),
          input,
        );
        await context.control.invalidateRuntimes();
        return jsonResponse({ provider });
      } catch (error) {
        return providerMutationErrorResponse(error);
      }
    })
    .patch("/providers/catalog/:id", async (c) => {
      if (!context.providerService?.updateCatalogHeaders) {
        return errorResponse(
          501,
          "Catalog provider header updates are not configured",
        );
      }
      try {
        const body = (await readJson(c)) as { headers?: unknown; secretHeaders?: unknown };
        if (!("headers" in body)) {
          return errorResponse(400, "Request body must include headers");
        }
        const provider = await context.providerService.updateCatalogHeaders(
          c.req.param("id"),
          (body.headers ?? {}) as Record<string, string>,
          ...((body.secretHeaders !== undefined ? [body.secretHeaders as Record<string, string | null>] : []) as [Record<string, string | null>?]),
        );
        await context.control.invalidateRuntimes();
        return jsonResponse({ provider });
      } catch (error) {
        return providerMutationErrorResponse(error);
      }
    })
    .get("/providers/connection-test", async (c) => {
      if (!context.providerService?.listVerifiedConnections)
        return errorResponse(501, "Provider connection tests are not configured");
      return jsonResponse({ verified: await context.providerService.listVerifiedConnections() });
    })
    .post("/providers/connection-test", async (c) => {
      if (!context.providerService?.testConnection || !context.modelService)
        return errorResponse(501, "Provider connection tests are not configured");
      const input = await readJson(c).catch(() => null) as { provider?: unknown; model?: unknown } | null;
      const provider = input?.provider;
      const model = input?.model;
      if (typeof provider !== "string" || !provider.trim() || typeof model !== "string" || !model.trim())
        return errorResponse(400, "Provider and model are required");
      const models = await context.modelService.list();
      if (!models.some((group) => group.name === provider && group.models.some((candidate) => candidate.id === model)))
        return errorResponse(400, "请选择供应商实际列出的模型。");
      return jsonResponse(await context.providerService.testConnection({ provider, model }, c.req.raw.signal));
    })
    .get("/providers/default-model", async () => {
      if (!context.settingsService || !context.modelService)
        return errorResponse(501, "Default model management is not configured");
      const { snapshot } = await readProviderDefaultModel(context.settingsService, context.modelService, defaultModelBootId);
      return jsonResponse(snapshot);
    })
    .patch("/providers/default-model", async (c) => {
      if (!context.settingsService || !context.modelService)
        return errorResponse(501, "Default model management is not configured");
      const body = await readJson(c).catch(() => null);
      if (!body || typeof body.expectedRevision !== "string" || (body.effort !== null && typeof body.effort !== "string"))
        return errorResponse(400, "expectedRevision and effort are required");
      let selection: { provider: string; model: string } | undefined;
      if (body.provider !== undefined || body.model !== undefined) {
        if (typeof body.provider !== "string" || !body.provider.trim() || typeof body.model !== "string" || !body.model.trim())
          return errorResponse(400, "Provider and model must be selected together");
        selection = { provider: body.provider.trim(), model: body.model.trim() };
      }
      const lease = selection ? context.control.acquireGlobalMutation() : undefined;
      if (selection && !lease) return errorResponse(409, "当前有任务正在运行，请稍后重试。");
      try {
        const result = await updateProviderDefaultModel(context.settingsService, context.modelService, defaultModelBootId, {
          expectedRevision: body.expectedRevision, effort: body.effort, selection,
        });
        try {
          if (result.restartRuntimes) await context.control.closeAllRuntimes();
          else if (result.invalidateRuntimes) await context.control.invalidateRuntimes();
        } catch {
          return errorResponse(503, "默认模型已保存，但运行时刷新失败。请重新读取默认模型状态。");
        }
        return jsonResponse(result.snapshot);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "settings_conflict")
          return errorResponse(409, "默认模型设置已变化，请重新读取后比较并重试。");
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      } finally {
        lease?.release();
      }
    })
    .post("/providers/:id/removal", async (c) => {
      if (!context.providerService?.removeConnection || !context.modelService)
        return errorResponse(501, "Provider removal is not configured");
      const body = await readJson(c).catch(() => null);
      if (!body || (body.kind !== "disconnect" && body.kind !== "remove") ||
        typeof body.expectedRevision !== "string" || !body.expectedRevision ||
        (body.disableDefault !== undefined && typeof body.disableDefault !== "boolean")) {
        return errorResponse(400, "Invalid provider removal request");
      }
      const input: RemoveProviderConnectionInput = { kind: body.kind, expectedRevision: body.expectedRevision, disableDefault: body.disableDefault };
      if (body.replacement !== undefined) {
        const replacement = body.replacement as { provider?: unknown; model?: unknown } | null;
        if (!replacement || typeof replacement.provider !== "string" || !replacement.provider.trim() ||
          typeof replacement.model !== "string" || !replacement.model.trim() || input.disableDefault)
          return errorResponse(400, "请选择替代模型或关闭默认模型。");
        input.replacement = { provider: replacement.provider.trim(), model: replacement.model.trim() };
      }
      const lease = context.control.acquireGlobalMutation();
      if (!lease) return errorResponse(409, "当前有任务正在运行，请稍后重试。");
      try {
        const provider = await context.providerService.removeConnection(c.req.param("id"), input, {
          catalog: context.modelService, bootId: defaultModelBootId, closeRuntimes: () => context.control.closeAllRuntimes(),
        });
        return jsonResponse({ provider });
      } catch (error) {
        return providerMutationErrorResponse(error);
      } finally {
        lease.release();
      }
    })
    .patch("/providers/custom/:id", async (c) => {
      if (!context.providerService?.update)
        return errorResponse(501, "Custom provider updates are not configured");
      try {
        const provider = await context.providerService.update(
          c.req.param("id"),
          (await readJson(c)) as never,
        );
        await context.control.invalidateRuntimes();
        return jsonResponse({ provider });
      } catch (error) {
        return providerMutationErrorResponse(error);
      }
    })
    .get("/models", async (c) => {
      if (!context.modelService)
        return errorResponse(501, "Model service is not configured");
      try {
        const providers = c.req.query("refresh") === "true"
          ? await context.modelService.list({ refresh: true })
          : await context.modelService.list();
        if (c.req.query("refresh") === "true") await context.control.invalidateRuntimes();
        return jsonResponse({ providers });
      } catch (error) {
        return errorResponse(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
}

function providerMutationErrorResponse(error: unknown): Response {
  return applicationErrorResponse(error, 400);
}
