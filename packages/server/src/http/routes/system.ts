import { Hono } from "hono";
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
  ProviderService,
  SettingsService,
} from "../../application/index.js";
import type { DaemonControlService } from "../../application/control/index.js";
import type { ApplicationRetentionService } from "../../application/retention/application-retention-service.js";
import { DEFAULT_ATTACHMENT_LIMITS } from "@vykor/services";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_EXTENSION_READ_FEATURE, parseExecutionObservationFilter } from "@vykor/protocol";
import type { AttachmentLimits, RuntimeDefaults, ServerCapabilities } from "@vykor/protocol";
import { settingsPatchRuntimeImpact } from "../../application/default-services/configuration/settings-service.js";
import type { PluginLifecycle } from "../../application/session/plugins/plugin-lifecycle.js";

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
  return new Hono()
    .use("/providers/*", async (c, next) => {
      if (c.req.method === "GET") return next();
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
              gitWorktreeBindings: 1,
              safeRestart: 1,
              attachments: 1,
              pluginCapabilities: 1,
              ...(context.pluginAppsReady ? { pluginApps: 1 } : {}),
              ...(context.browserBridgeReady?.() ? { browserBridge: 1 } : {}),
              mcpOAuth: 1,
              executionObservability: 1,
              structuredDelivery: 1,
              ...(context.scopedSessionReadsReady ? {
                scopedSessionReads: 2, ordinarySessionPrompt: 2, ordinarySessionCreate: 2, ordinarySessionControl: 1,
                auxiliarySessions: 1,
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
    .get("/debug/runtime", () =>
      jsonResponse(context.control.runtimeSnapshot()),
    )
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
    .patch("/settings", async (c) => {
      if (!context.settingsService)
        return errorResponse(501, "Settings service is not configured");
      const body = await readJson(c);
      const impact = settingsPatchRuntimeImpact(
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {},
      );
      const lease = context.control.acquireGlobalMutation();
      if (!lease && impact === "restart")
        return errorResponse(409, "Cannot update daemon settings while session runs are active");
      try {
        const result = await context.settingsService.patch(body);
        if (result.restartRuntimes) {
          if (!lease)
            return errorResponse(409, "Cannot update daemon settings while session runs are active");
          await context.control.closeAllRuntimes();
        } else if (result.invalidateRuntimes) {
          await context.control.invalidateRuntimes();
        }
        return jsonResponse({ settings: result.settings });
      } catch (error) {
        return errorResponse(
          error instanceof Error && "code" in error && error.code === "settings_conflict" ? 409 : 400,
          error instanceof Error && "code" in error && error.code === "settings_conflict" ? "权限或访问边界已被其他入口修改。请重新读取后保存。" : error instanceof Error ? error.message : String(error),
        );
      } finally {
        lease?.release();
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
    .delete("/providers/catalog/:id/connect", async (c) => {
      if (!context.providerService?.disconnectCatalog) {
        return errorResponse(
          501,
          "Catalog provider connections are not configured",
        );
      }
      const lease = context.control.acquireGlobalMutation();
      if (!lease)
        return errorResponse(
          409,
          "Cannot update providers while session runs are active",
        );
      try {
        await context.providerService.disconnectCatalog(c.req.param("id"));
        await context.control.closeAllRuntimes();
        return jsonResponse({ ok: true });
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
    .delete("/providers/custom/:id", async (c) => {
      if (!context.providerService?.remove)
        return errorResponse(501, "Custom provider removal is not configured");
      const lease = context.control.acquireGlobalMutation();
      if (!lease)
        return errorResponse(
          409,
          "Cannot update providers while session runs are active",
        );
      try {
        await context.providerService.remove(c.req.param("id"));
        await context.control.closeAllRuntimes();
        return jsonResponse({ ok: true });
      } catch (error) {
        return providerMutationErrorResponse(error);
      } finally {
        lease.release();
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
