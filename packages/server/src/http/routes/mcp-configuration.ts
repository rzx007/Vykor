import { SettingsConflictError } from "@vykor/host-config";
import { Hono, type Context } from "hono";
import {
  McpConfigApplicationError,
  type McpConfigApplicationErrorCode,
  type McpConfigApplicationService,
} from "../../application/mcp/mcp-config-application-service.js";
import { errorResponse, isRecord, jsonResponse, readJson } from "../support.js";

type ConfigurationService = Pick<McpConfigApplicationService, "list" | "exportConfig" | "getConfig" | "add" | "update" | "remove" | "setEnabled">;

const statusByCode: Record<McpConfigApplicationErrorCode, number> = {
  "mcp-not-found": 404,
  "mcp-name-conflict": 409,
  "mcp-config-conflict": 409,
  "mcp-invalid-config": 400,
  "mcp-credential-removal-failed": 500,
  "mcp-settings-write-failed": 500,
};

export function createMcpConfigurationRoutes(configuration: ConfigurationService): Hono {
  return new Hono()
    .get("/", handle(() => configuration.list()))
    .get("/export", handle(() => configuration.exportConfig()))
    .get("/servers/:name", handle(async (c) => ({ config: await configuration.getConfig(serverName(c)) })))
    .post("/servers", handle(async (c) => {
      const { name, config } = await readConfigurationBody(c, ["name", "config"]);
      if (typeof name !== "string") throw invalid("MCP 服务名称必须是文本。", "name");
      return configuration.add({ name, config });
    }, 201))
    .patch("/servers/:name", handle(async (c) => {
      const { config, expectedConfig } = await readConfigurationBody(c, ["config", "expectedConfig"]);
      if (!isRecord(expectedConfig)) throw invalid("请提供编辑前的 MCP 服务配置。", "expectedConfig");
      return configuration.update({ name: serverName(c), config, expectedConfig });
    }))
    .delete("/servers/:name", handle((c) => configuration.remove(serverName(c))))
    .put("/servers/:name/enabled", handle(async (c) => {
      const { enabled } = await readConfigurationBody(c, ["enabled"]);
      if (typeof enabled !== "boolean") throw invalid("MCP 服务的启用状态必须是布尔值。", "enabled");
      return configuration.setEnabled({ name: serverName(c), enabled });
    }));
}

function serverName(c: Context): string {
  return c.req.param("name") ?? "";
}

async function readConfigurationBody(c: Context, fields: readonly string[]) {
  const body = await readJson(c).catch(() => { throw invalid("MCP 配置请求必须是有效的 JSON 对象。"); });
  if (Object.keys(body).some((key) => !fields.includes(key))) throw invalid("MCP 配置请求包含不支持的字段。");
  return body;
}

function invalid(message: string, field?: string): McpConfigApplicationError {
  return new McpConfigApplicationError("mcp-invalid-config", message, field);
}

function handle(operation: (c: Context) => unknown, status = 200) {
  return async (c: Context): Promise<Response> => {
    try {
      return jsonResponse(await operation(c), status);
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        return jsonResponse({ error: "MCP 配置已被其他入口修改，请刷新后重试。", code: "mcp-config-conflict" }, 409);
      }
      if (error instanceof McpConfigApplicationError) {
        return jsonResponse({ error: error.message, code: error.code, ...(error.field ? { field: error.field } : {}) }, statusByCode[error.code]);
      }
      return errorResponse(500, "MCP configuration request failed");
    }
  };
}
