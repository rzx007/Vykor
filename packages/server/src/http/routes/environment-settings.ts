import { isAbsolute } from "node:path";

import { parseAgentEnvironmentSettings, SettingsConflictError } from "@vykor/host-config";
import type { RuntimeEnvironmentConfig, RuntimeEnvironmentSettingsSnapshot } from "@vykor/protocol";
import { Hono } from "hono";

import { checkPermissionConfiguration, inspectPermissionConfiguration } from "../../permissions/settings-management.js";
import { isDaemonDirectory } from "../../application/projects/project-application-service.js";
import {
  checkRuntimeEnvironment,
  inspectRuntimeEnvironment,
  listRuntimeDistributions,
  saveRuntimeEnvironment,
} from "../../runtime/runtime-settings.js";
import { errorResponse, jsonResponse, readJson } from "../support.js";

async function daemonDirectory(cwd: unknown): Promise<string> {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("请选择后台可用的完整项目目录。");
  if (!await isDaemonDirectory(cwd)) throw new Error("项目目录在后台不可用。");
  return cwd;
}

async function optionalDaemonDirectory(cwd: unknown): Promise<string | undefined> {
  return cwd === undefined ? undefined : daemonDirectory(cwd);
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  throw new Error(`${name} 必须是字符串。`);
}

function readSecrets(value: unknown): Record<string, string | null> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.values(value).some(secret => secret !== null && typeof secret !== "string")) {
    throw new Error("机密变量必须是名称与字符串或空值的对应关系。");
  }
  return value as Record<string, string | null>;
}

function settingsError(error: unknown): Response {
  return errorResponse(error instanceof SettingsConflictError ? 409 : 400,
    error instanceof Error ? error.message : String(error));
}

export function createEnvironmentSettingsRoutes(context: {
  resolveSettings(cwd?: string): Promise<Record<string, unknown>>;
  invalidateRuntimes(): Promise<unknown>;
  nativeOnly: boolean;
}): Hono {
  const readEnvironment = (settings: Record<string, unknown>, active: boolean) => {
    const config = (active ? settings.runtimeEnvironmentActive ?? settings.agentEnvironment : settings.agentEnvironment) as RuntimeEnvironmentConfig | undefined;
    const override = active ? settings.runtimeEnvironmentKindOverride : undefined;
    const kind = context.nativeOnly ? "native" : override === "native" || override === "wsl" ? override : config?.kind ?? "native";
    return { ...config, kind };
  };
  const snapshot = async (cwd?: string): Promise<RuntimeEnvironmentSettingsSnapshot> => {
    const settings = await context.resolveSettings();
    const activeDefault = readEnvironment(settings, true);
    const override = settings.runtimeEnvironmentKindOverride;
    const kindOverride = context.nativeOnly ? "native" : override === "native" || override === "wsl" ? override : undefined;
    const inspected = await inspectRuntimeEnvironment({ cwd, activeDefault, kindOverride });
    return { ...inspected, wslSupported: !context.nativeOnly && inspected.wslSupported,
      distributions: context.nativeOnly ? [] : await listRuntimeDistributions() };
  };

  return new Hono()
    .get("/runtime-environment", async c => {
      try { return jsonResponse(await snapshot(await optionalDaemonDirectory(c.req.query("cwd")))); }
      catch (error) { return settingsError(error); }
    })
    .patch("/runtime-environment", async c => {
      let cwd: string | undefined;
      try {
        const body = await readJson(c);
        cwd = await optionalDaemonDirectory(body.cwd);
        const config = body.config === null ? null : parseAgentEnvironmentSettings(body.config);
        if (context.nativeOnly && config?.kind === "wsl") return errorResponse(400, "此后台使用本机运行环境。");
        await saveRuntimeEnvironment({ cwd, config,
          expected: body.expected === null ? null : parseAgentEnvironmentSettings(body.expected),
          secrets: readSecrets(body.secrets), expectedSecretRevision: optionalString(body.expectedSecretRevision, "机密变量版本") });
      } catch (error) { return settingsError(error); }
      try {
        await context.invalidateRuntimes();
        return jsonResponse(await snapshot(cwd));
      } catch {
        return jsonResponse({ code: "runtime_environment_saved", error: "运行环境已保存，但后台刷新失败。请重新读取；用户默认需要后台重启后采用。" }, 500);
      }
    })
    .post("/runtime-environment/check", async c => {
      try {
        const body = await readJson(c);
        const config = parseAgentEnvironmentSettings(body.config);
        if (context.nativeOnly && config.kind === "wsl") return errorResponse(400, "此后台使用本机运行环境。");
        return jsonResponse(await checkRuntimeEnvironment({ cwd: await daemonDirectory(body.cwd), config, signal: c.req.raw.signal }));
      } catch (error) { return settingsError(error); }
    })
    .get("/permissions", async c => {
      try {
        const cwd = await optionalDaemonDirectory(c.req.query("cwd"));
        const settings = await context.resolveSettings(cwd);
        return jsonResponse(inspectPermissionConfiguration({ ...settings, agentEnvironment: readEnvironment(settings, cwd === undefined) }));
      } catch (error) { return settingsError(error); }
    })
    .post("/permissions/check", async c => {
      try {
        const body = await readJson(c);
        const cwd = await daemonDirectory(body.cwd);
        const settings = await context.resolveSettings(cwd);
        const environment = readEnvironment(settings, false);
        return jsonResponse(await checkPermissionConfiguration({
          permission: body.permission, cwd, environment: environment.kind,
          shell: environment.shell?.executable, toolName: optionalString(body.toolName, "工具名称") ?? "",
          path: optionalString(body.path, "路径"), command: optionalString(body.command, "命令"),
        }));
      } catch (error) { return settingsError(error); }
    });
}
