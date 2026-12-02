import { Hono, type Context } from "hono";
import { cleanupPreviewDto, cleanupResultDto, storageReportDto, usageReportDto } from "../mappers/maintenance.js";
import type { MaintenanceApplicationService } from "../../application/maintenance/maintenance-application-service.js";
import { ApplicationError } from "../../shared/application-error.js";
import { errorResponse, jsonResponse, readJson } from "../support.js";

export function createMaintenanceRoutes(context: {
  maintenance?: MaintenanceApplicationService;
  usageScope?: (request: Request) => ((sessionId: string) => boolean) | undefined;
  desktopScoped?: (request: Request) => boolean;
  checkLifetime?: (request: Request) => Response | undefined;
  requestSignal?: (request: Request) => AbortSignal;
}) {
  const service = context.maintenance;
  if (!service)
    return new Hono().all("/maintenance/*", () =>
      errorResponse(501, "当前后台未提供持久存储维护。"),
    );
  const reply =
    (action: (c: Context) => unknown | Promise<unknown>) =>
    async (c: Context) => {
      try {
        const result = await action(c);
        return context.checkLifetime?.(c.req.raw) ?? jsonResponse(result);
      } catch (error) {
        return context.checkLifetime?.(c.req.raw) ?? failure(error);
      }
    };
  const readSignal = (c: Context) => context.requestSignal?.(c.req.raw) ?? c.req.raw.signal;
  return new Hono()
    .use("/maintenance/*", async (c, next) => {
      try {
        if (c.req.method !== "GET" && c.req.path !== "/maintenance/usage")
          service.requireWriteReady();
      } catch (error) {
        return failure(error);
      }
      await next();
    })
    .get(
      "/maintenance/readiness",
      reply((c) => service.getReadiness(undefined, readSignal(c))),
    )
    .get(
      "/maintenance/storage/health",
      reply(async (c) => {
        const health = await service.getStorageHealth(undefined, readSignal(c));
        if (!context.desktopScoped?.(c.req.raw)) return health;
        const { writable, availableBytes } = health;
        return { writable, availableBytes };
      }),
    )
    .get(
      "/maintenance/restart-preview",
      reply((c) => service.getRestartPreview(undefined, readSignal(c))),
    )
    .post(
      "/maintenance/prepare-restart",
      reply((c) => service.prepareRestart(undefined, c.req.raw.signal)),
    )
    .post("/maintenance/prepare-root-migration", reply(() => service.prepareDataRootMigration()))
    .get(
      "/maintenance/cleanup/policy",
      reply((c) => service.readPolicy(undefined, c.req.raw.signal)),
    )
    .post(
      "/maintenance/cleanup/policy",
      reply(async (c) =>
        service.updatePolicy(await readJson(c), c.req.raw.signal),
      ),
    )
    .post(
      "/maintenance/cleanup/policy/run",
      reply((c) => service.runPolicyCleanup(undefined, c.req.raw.signal)),
    )
    .get(
      "/maintenance/errors",
      reply((c) => service.readErrors(undefined, readSignal(c))),
    )
    .get(
      "/maintenance/environment",
      reply((c) => service.inspectEnvironment(undefined, readSignal(c))),
    )
    .post(
      "/maintenance/cleanup/preview",
      reply(async (c) =>
        cleanupPreviewDto(await service.previewCleanup(await readJson(c), c.req.raw.signal)),
      ),
    )
    .post(
      "/maintenance/cleanup/execute",
      reply(async (c) =>
        cleanupResultDto(await service.runCleanup(await readJson(c), c.req.raw.signal)),
      ),
    )
    .get(
      "/maintenance/cleanup/audits",
      reply((c) => service.readCleanupAudits(undefined, c.req.raw.signal)),
    )
    .get(
      "/maintenance/diagnostics/details",
      reply((c) => service.readDiagnosticDetails(undefined, c.req.raw.signal)),
    )
    .post(
      "/maintenance/diagnostics/details",
      reply(async (c) =>
        service.updateDiagnosticDetails(await readJson(c), c.req.raw.signal),
      ),
    )
    .get(
      "/maintenance/logs",
      reply((c) => service.readLogs(undefined, readSignal(c))),
    )
    .post(
      "/maintenance/usage",
      reply(async c => usageReportDto(await service.readUsage(
        await readJson(c), c.req.raw.signal, context.usageScope?.(c.req.raw),
      ))),
    )
    .get(
      "/maintenance/usage/settings",
      reply((c) => service.readUsageSettings(undefined, c.req.raw.signal)),
    )
    .post(
      "/maintenance/usage/price",
      reply(async (c) =>
        service.addUsagePrice(await readJson(c), c.req.raw.signal),
      ),
    )
    .post(
      "/maintenance/usage/budget",
      reply(async (c) =>
        service.updateUsageSettings(await readJson(c), c.req.raw.signal),
      ),
    )
    .get(
      "/maintenance/storage",
      reply(async (c) => storageReportDto(await service.readStorage(undefined, c.req.raw.signal))),
    )
    .post(
      "/maintenance/backup",
      reply(async (c) =>
        service.createBackup(await readJson(c), c.req.raw.signal),
      ),
    )
    .post(
      "/maintenance/backup/verify",
      reply(async (c) =>
        service.verifyBackup(await readJson(c), c.req.raw.signal),
      ),
    )
    .post(
      "/maintenance/backup/restore",
      reply(async (c) =>
        service.restoreBackup(await readJson(c), c.req.raw.signal),
      ),
    );
}
function failure(error: unknown) {
  return errorResponse(
    error instanceof ApplicationError ? error.status : 400,
    error instanceof Error ? error.message : String(error),
  );
}
