import { readFile, mkdir, unlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { McpServerConfig, Settings } from "./settings-types.js";
import {
  getConfigDir,
  getConfigFilePath,
  getProjectConfigDir,
  getProjectSettingsFilePath,
} from "../storage/paths.js";
import { writeJsonFileAtomically } from "../storage/atomic-json-write.js";
import { SettingsConflictError, withSettingsFileLock } from "./settings-mutation.js";
import { parsePermissionSettings } from "../permissions/permission-settings.js";
import {
  parseAgentEnvironmentSettings,
  mergeAgentEnvironmentSettings,
} from "./agent-environment-settings.js";

export const DEFAULT_OUTPUT_TOKEN_MAX = 32_000;

export const OUTPUT_TOKEN_CAP_RATIO = 0.5;

export function resolveOutputTokenCap(catalogOutput: number | undefined, fallback: number): number {
  if (catalogOutput === undefined) return fallback;
  if (catalogOutput <= fallback) return catalogOutput;
  return Math.max(fallback, Math.round(catalogOutput * OUTPUT_TOKEN_CAP_RATIO));
}

const DEFAULT_SETTINGS: Settings = {
  model: "minimax/minimax-m2.5",
  apiFormat: "openai",
  provider: "openrouter",
  outputTokenMax: DEFAULT_OUTPUT_TOKEN_MAX,
  maxTurns: 0,
  permission: { mode: "default" },
  plugins: { enabled: true, uiEnabled: true },
  memory: {
    enabled: true,
    maxFiles: 5,
    maxEntrypointLines: 200,
    sessionMemoryEnabled: true,
    autoExtractEnabled: true,
    autoDreamEnabled: false,
    autoDreamMinHours: 24,
    autoDreamMinSessions: 5,
  },
  sandbox: {
    enabled: false,
    failIfUnavailable: false,
    filesystem: {
      allowRead: ["."],
      denyRead: [],
      allowWrite: ["."],
      denyWrite: [],
      extraAllowedRoots: [],
    },
    network: {
      mode: "none",
      allowedDomains: [],
      deniedDomains: [],
      strictDomainPolicy: false,
    },
    srt: {
      runtimeCommand: "srt",
    },
  },
  agentEnvironment: { kind: "native" },
  terminal: {},
  daemon: {
    autoStart: false,
  },
  autoReview: { mode: "off" },
  effort: "medium",
  passes: 1,
  outputStyle: "default",
};

type SettingsPatch = Partial<Omit<Settings, "sandbox" | "terminal" | "daemon" | "plugins">> & {
  sandbox?: Partial<NonNullable<Settings["sandbox"]>>;
  terminal?: Partial<NonNullable<Settings["terminal"]>>;
  daemon?: Partial<NonNullable<Settings["daemon"]>>;
  plugins?: Partial<NonNullable<Settings["plugins"]>>;
};

/**
 * 加载并合并配置设置。
 *
 * 按照以下优先级顺序合并配置（后者覆盖前者）：
 * 1. 默认设置 (DEFAULT_SETTINGS)
 * 2. 文件配置 (loadFromFile)
 * 3. 环境变量配置 (loadFromEnv)
 * 4. CLI 覆盖参数 (cliOverrides)
 *
 * @param cliOverrides - 可选的命令行参数覆盖项，用于部分覆盖最终生成的设置
 * @returns 合并后的完整 Settings 对象
 */
export async function loadSettings(
  cliOverrides?: Partial<Settings>,
  options: { projectRoot?: string; includeProject?: boolean; includeEnvironment?: boolean } = {},
): Promise<Settings> {
  assertNoRetiredStyles(cliOverrides);
  assertPluginAppsEnabled(cliOverrides?.plugins?.uiEnabled, "CLI overrides");
  assertAgentEnvironment(cliOverrides?.agentEnvironment, "CLI overrides");
  // 从环境变量加载配置
  const envSettings = options.includeEnvironment === false ? {} : loadFromEnv();
  // 从配置文件异步加载配置
  const fileSettings = await loadFromFile();
  const projectSettings = options.includeProject
    ? await loadProjectSettings(options.projectRoot)
    : null;

  // 按优先级合并所有配置源
  const merged = {
    ...DEFAULT_SETTINGS,
    ...fileSettings,
    ...projectSettings,
    ...envSettings,
    ...cliOverrides,
  } as Settings;
  merged.agentEnvironment = mergeAgentEnvironmentSettings(DEFAULT_SETTINGS.agentEnvironment,
    fileSettings?.agentEnvironment, projectSettings?.agentEnvironment, envSettings.agentEnvironment, cliOverrides?.agentEnvironment);
  merged.memory = {
    ...DEFAULT_SETTINGS.memory,
    ...fileSettings?.memory,
    ...projectSettings?.memory,
    ...envSettings.memory,
    ...cliOverrides?.memory,
    enabled: cliOverrides?.memory?.enabled
      ?? envSettings.memory?.enabled
      ?? projectSettings?.memory?.enabled
      ?? fileSettings?.memory?.enabled
      ?? DEFAULT_SETTINGS.memory?.enabled
      ?? true,
  };
  merged.sandbox = mergeSandboxConfig(
    DEFAULT_SETTINGS.sandbox,
    fileSettings?.sandbox,
    projectSettings?.sandbox,
    envSettings.sandbox,
    cliOverrides?.sandbox,
  );
  assertAgentEnvironmentKind(merged.agentEnvironment.kind, "CLI/effective settings");
  merged.terminal = {
    ...DEFAULT_SETTINGS.terminal,
    ...fileSettings?.terminal,
    ...projectSettings?.terminal,
    ...envSettings.terminal,
    ...cliOverrides?.terminal,
  };
  merged.daemon = {
    ...DEFAULT_SETTINGS.daemon,
    ...fileSettings?.daemon,
    ...envSettings.daemon,
    ...cliOverrides?.daemon,
  } as NonNullable<Settings["daemon"]>;
  merged.plugins = {
    ...DEFAULT_SETTINGS.plugins,
    ...fileSettings?.plugins,
    ...projectSettings?.plugins,
    ...envSettings.plugins,
    ...cliOverrides?.plugins,
  } as NonNullable<Settings["plugins"]>;
  merged.autoReview = {
    ...DEFAULT_SETTINGS.autoReview,
    ...fileSettings?.autoReview,
    ...projectSettings?.autoReview,
    ...envSettings.autoReview,
    ...cliOverrides?.autoReview,
  } as NonNullable<Settings["autoReview"]>;
  merged.customProviders = fileSettings?.customProviders;
  const fileMcpServers = projectSettings?.mcpServers ?? fileSettings?.mcpServers;
  if (fileMcpServers && merged.mcpServers === fileMcpServers) {
    const scope = projectSettings?.mcpServers ? "project" : "global";
    const projectRoot = options.includeProject ? options.projectRoot ?? process.cwd() : undefined;
    for (const config of Object.values(fileMcpServers)) {
      if (config && typeof config === "object" && !Array.isArray(config)) {
        markMcpSettingsSource(config, { scope, projectRoot });
      }
    }
  }
  return merged;
}

/**
 * 将设置对象保存为 JSON 文件到用户主目录下的 .vykor 配置文件夹中。
 *
 * @param settings - 要保存的设置对象，将被序列化为格式化的 JSON 字符串。
 * @returns 无返回值（Promise<void>），表示保存操作完成。
 */
export async function saveSettings(settings: Settings): Promise<void> {
  assertNoRetiredStyles(settings);
  // 构建配置目录和文件路径
  const configDir = getConfigDir();
  const configPath = getConfigFilePath();

  // 确保配置目录存在，若不存在则递归创建
  await mkdir(configDir, { recursive: true });

  await writeSettingsFile(configPath, settings);
}

/**
 * Return a copy of settings with only the named HTTP MCP server's non-secret
 * `oauth.scopes` replaced. Other servers and unrelated fields keep their
 * identity. Unknown or stdio/SSE servers return the original settings.
 */
export function withMcpServerOAuthScopes(
  settings: Settings,
  serverName: string,
  scopes: readonly string[],
): Settings {
  const existing = settings.mcpServers?.[serverName];
  if (!existing || existing.type !== "http") return settings;
  return {
    ...settings,
    mcpServers: {
      ...(settings.mcpServers ?? {}),
      [serverName]: {
        ...existing,
        oauth: { ...(existing.oauth ?? {}), scopes: [...scopes] },
      },
    },
  };
}

export async function loadProjectSettings(projectRoot?: string): Promise<Partial<Settings> | null> {
  return loadSettingsFile(getProjectSettingsFilePath(projectRoot));
}

export async function saveProjectSettings(
  settings: Partial<Settings>,
  projectRoot?: string,
): Promise<void> {
  assertNoRetiredStyles(settings);
  const configDir = getProjectConfigDir(projectRoot);
  const configPath = getProjectSettingsFilePath(projectRoot);
  await mkdir(configDir, { recursive: true });
  await writeSettingsFile(configPath, settings);
}

async function writeSettingsFile(configPath: string, settings: Partial<Settings>): Promise<void> {
  const { apiKey: _apiKey, ...persisted } = settings;
  if (persisted.permission?.mode === "plan") persisted.permission = parsePermissionSettings(persisted.permission);
  await writeJsonFileAtomically(configPath, persisted);
}

export interface McpServerConfigSnapshot {
  scope: "project" | "global";
  config?: McpServerConfig;
}

interface McpSettingsSource {
  scope: McpServerConfigSnapshot["scope"];
  projectRoot?: string;
}

// Host config and the Node Agent may each have a bundled copy of this module.
const mcpSettingsSourceKey = Symbol.for("@vykor/mcp-settings-source");

export function readMcpSettingsSource(config: McpServerConfig | undefined): McpSettingsSource | undefined {
  return (config as (McpServerConfig & { [mcpSettingsSourceKey]?: McpSettingsSource }) | undefined)?.[mcpSettingsSourceKey];
}

/** Record the durable origin on a newly loaded or staged definition. */
export function markMcpSettingsSource(config: McpServerConfig, source: McpSettingsSource): void {
  Object.defineProperty(config, mcpSettingsSourceKey, { value: Object.freeze(source) });
}

/** Capture the original durable source and target before preparing authentication. */
export async function loadMcpServerConfigSnapshot(
  serverName: string,
  options: { projectRoot?: string; includeProject?: boolean } = {},
): Promise<McpServerConfigSnapshot> {
  const project = options.includeProject === false ? undefined : await loadProjectSettings(options.projectRoot);
  if (project && Object.hasOwn(project, "mcpServers")) {
    return { scope: "project", config: project.mcpServers?.[serverName] };
  }
  return { scope: "global", config: (await loadFromFile())?.mcpServers?.[serverName] };
}

/** Patch only the server's original settings file, preserving other durable fields. */
export async function saveMcpServerConfig(
  serverName: string,
  config: McpServerConfig,
  options: { projectRoot?: string; includeProject?: boolean; expected?: McpServerConfigSnapshot; commit?: () => void } = {},
): Promise<"project" | "global"> {
  const saveGlobal = () => withSettingsFileLock<"global">(async () => {
    const global = await loadFromFile();
    assertMcpServerConfigUnchanged(serverName, { scope: "global", config: global?.mcpServers?.[serverName] }, options.expected);
    await saveSettings({ ...global, mcpServers: { ...global?.mcpServers, [serverName]: config } } as Settings);
    await commitSavedMcpConfig(getConfigFilePath(), global, options.commit);
    return "global";
  });
  if (options.includeProject === false) return saveGlobal();

  const projectPath = getProjectSettingsFilePath(options.projectRoot);
  await mkdir(getProjectConfigDir(options.projectRoot), { recursive: true });
  return withSettingsFileLock<"project" | "global">(async () => {
    const project = await loadProjectSettings(options.projectRoot);
    if (options.expected?.scope === "project" && (!project || !Object.hasOwn(project, "mcpServers"))) {
      throw new SettingsConflictError(`mcpServers.${serverName}`);
    }
    if (project && Object.hasOwn(project, "mcpServers")) {
      assertMcpServerConfigUnchanged(serverName, { scope: "project", config: project.mcpServers?.[serverName] }, options.expected);
      await saveProjectSettings({ ...project, mcpServers: { ...project.mcpServers, [serverName]: config } }, options.projectRoot);
      await commitSavedMcpConfig(projectPath, project, options.commit);
      return "project";
    }
    return saveGlobal();
  }, { lockPath: `${projectPath}.lock` });
}

function assertMcpServerConfigUnchanged(
  serverName: string,
  current: McpServerConfigSnapshot,
  expected?: McpServerConfigSnapshot,
): void {
  if (expected && !isDeepStrictEqual(current, expected)) {
    throw new SettingsConflictError(`mcpServers.${serverName}`);
  }
}

async function commitSavedMcpConfig(
  path: string,
  previous: Partial<Settings> | null,
  commit?: () => void,
): Promise<void> {
  try {
    commit?.();
  } catch (error) {
    try {
      if (previous) await writeJsonFileAtomically(path, previous);
      else await unlink(path);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "MCP activation failed and its saved config could not be restored.");
    }
    throw error;
  }
}

function loadFromEnv(): SettingsPatch {
  const result: SettingsPatch = {};
  const apiKey = process.env.ANTHROPIC_API_KEY ?? process.env.OPENAI_API_KEY;
  if (apiKey !== undefined) result.apiKey = apiKey;
  if (process.env.ANTHROPIC_MODEL !== undefined) result.model = process.env.ANTHROPIC_MODEL;
  if (process.env.VYKOR_MODEL !== undefined) result.model = process.env.VYKOR_MODEL;
  if (process.env.VYKOR_API_FORMAT !== undefined) result.apiFormat = process.env.VYKOR_API_FORMAT as Settings["apiFormat"];
  // 通用 baseUrl 只认 VYKOR_BASE_URL。不要用 ANTHROPIC_BASE_URL ——
  // 它是 Anthropic 专属（很多人为 Claude Code 设了 ANTHROPIC_BASE_URL=api.anthropic.com），
  // 灌进通用 baseUrl 会污染非 Anthropic provider（如 deepseek 的请求被发到 anthropic 端点）。
  // anthropic provider 的 baseURL 由 Anthropic SDK 自行读取 ANTHROPIC_BASE_URL。
  if (process.env.VYKOR_BASE_URL !== undefined) {
    result.baseUrl = process.env.VYKOR_BASE_URL;
  }
  if (process.env.VYKOR_OUTPUT_TOKEN_MAX !== undefined) {
    const parsed = parseInt(process.env.VYKOR_OUTPUT_TOKEN_MAX, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) result.outputTokenMax = parsed;
  }
  if (process.env.VYKOR_MAX_TURNS !== undefined) result.maxTurns = parseInt(process.env.VYKOR_MAX_TURNS, 10);
  const sandbox = buildSandboxEnvOverrides();
  if (sandbox !== undefined) result.sandbox = sandbox;
  if (process.env.VYKOR_AGENT_ENVIRONMENT !== undefined) {
    assertAgentEnvironmentKind(process.env.VYKOR_AGENT_ENVIRONMENT, "VYKOR_AGENT_ENVIRONMENT");
    result.agentEnvironment = { kind: process.env.VYKOR_AGENT_ENVIRONMENT };
  }

  return result;
}

function buildSandboxEnvOverrides(): Partial<NonNullable<Settings["sandbox"]>> | undefined {
  const sandbox: Partial<NonNullable<Settings["sandbox"]>> = {};
  if (process.env.VYKOR_SANDBOX_ENABLED !== undefined) {
    sandbox.enabled = parseBooleanEnv(process.env.VYKOR_SANDBOX_ENABLED);
  }
  if (process.env.VYKOR_SANDBOX_FAIL_IF_UNAVAILABLE !== undefined) {
    sandbox.failIfUnavailable = parseBooleanEnv(
      process.env.VYKOR_SANDBOX_FAIL_IF_UNAVAILABLE,
    );
  }
  if (process.env.VYKOR_SANDBOX_NETWORK_MODE !== undefined) {
    const mode = process.env.VYKOR_SANDBOX_NETWORK_MODE;
    if (mode === "none" || mode === "bridge" || mode === "host" || mode === "proxy") {
      sandbox.network = { mode };
    }
  }
  return Object.keys(sandbox).length > 0 ? sandbox : undefined;
}

function parseBooleanEnv(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function mergeSandboxConfig(
  ...configs: Array<Partial<NonNullable<Settings["sandbox"]>> | undefined | null>
): Settings["sandbox"] {
  const result: NonNullable<Settings["sandbox"]> = { enabled: false };
  for (const config of configs) {
    if (!config) continue;
    const filesystem = result.filesystem;
    const network = result.network;
    const srt = result.srt;
    Object.assign(result, config);
    result.filesystem = { ...filesystem, ...config.filesystem };
    result.network = { ...network, ...config.network };
    result.srt = { ...srt, ...config.srt };
  }
  return result;
}

/**
 * 从用户主目录下的配置文件中加载设置信息。
 * 
 * 该函数尝试读取位于 `~/.vykor/settings.json` 的配置文件。
 * 如果文件存在且内容合法，则解析并返回部分设置对象；
 * 如果文件不存在、无法访问或解析失败，则返回 null。
 * 
 * @returns {Promise<Partial<Settings> | null>} 解析后的部分设置对象，若加载失败则返回 null
 */
async function loadFromFile(): Promise<Partial<Settings> | null> {
  // 构建配置文件的完整路径
  const configPath = getConfigFilePath();
  return loadSettingsFile(configPath);
}

export async function loadSettingsFile(configPath: string): Promise<Partial<Settings> | null> {
  try {
    const raw = await readFile(configPath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Settings file must contain a JSON object: ${configPath}`);
    }
    const settings = parsed as Record<string, unknown>;
    delete settings.blockOnUnknownToolOutcome;
    delete settings.workStyle;
    delete settings.replyStyle;
    validateSettingsFields(settings, configPath);
    return settings as Partial<Settings>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertNoRetiredStyles(value: object | undefined): void {
  for (const field of ["workStyle", "replyStyle"]) {
    if (value && Object.hasOwn(value, field)) throw new Error(`Unknown config key: ${field}`);
  }
}

export class SettingsFileError extends Error {
  readonly code = "invalid_settings_field";

  constructor(
    readonly field: string,
    readonly path: string,
  ) {
    super(`Unknown or deprecated settings field ${field} in ${path}`);
    this.name = "SettingsFileError";
  }
}

const TOP_LEVEL_SETTINGS_FIELDS = new Set([
  "apiKey",
  "model",
  "modelDisabled",
  "apiFormat",
  "outputTokenMax",
  "baseUrl",
  "provider",
  "customProviders",
  "maxTurns",
  "systemPrompt",
  "permission",
  "hooks",
  "memory",
  "sandbox",
  "agentEnvironment",
  "terminal",
  "mcpServers",
  "plugins",
  "daemon",
  "autoReview",
  "theme",
  "outputStyle",
  "fastMode",
  "effort",
  "passes",
  "childBudget",
  "showReasoning",
  "verbose",
]);

/** Validate the durable settings shape and normalize its permission field. */
export function validateSettingsFields(
  settings: Record<string, unknown>,
  configPath: string = getConfigFilePath(),
): void {
  assertKnownFields(settings, TOP_LEVEL_SETTINGS_FIELDS, "settings", configPath);
  if (settings.modelDisabled !== undefined && typeof settings.modelDisabled !== "boolean") throw new SettingsFileError("settings.modelDisabled", configPath);
  assertNestedFields(settings, "permission", [
    "mode",
    "allowedTools",
    "deniedTools",
    "pathRules",
    "deniedCommands",
    "autoApproveTools",
  ], configPath);
  if (settings.permission !== undefined) settings.permission = parsePermissionSettings(settings.permission);
  assertNestedFields(settings, "memory", [
    "enabled",
    "maxFiles",
    "maxEntrypointLines",
    "sessionMemoryEnabled",
    "autoExtractEnabled",
    "autoDreamEnabled",
    "autoDreamMinHours",
    "autoDreamMinSessions",
  ], configPath);
  assertNestedFields(settings, "sandbox", [
    "enabled",
    "failIfUnavailable",
    "enabledPlatforms",
    "filesystem",
    "network",
    "srt",
  ], configPath);
  assertNestedFields(settings, "agentEnvironment", ["kind", "distribution", "shell", "env", "secretEnv"], configPath);
  assertAgentEnvironment(settings.agentEnvironment, configPath);
  const sandbox = recordValue(settings.sandbox);
  if (sandbox) {
    assertNestedFields(sandbox, "filesystem", [
      "allowRead",
      "denyRead",
      "allowWrite",
      "denyWrite",
      "extraAllowedRoots",
    ], configPath, "settings.sandbox");
    assertNestedFields(sandbox, "network", [
      "mode",
      "allowedDomains",
      "deniedDomains",
      "strictDomainPolicy",
    ], configPath, "settings.sandbox");
    assertNestedFields(sandbox, "srt", ["runtimeCommand"], configPath, "settings.sandbox");
  }
  assertNestedFields(settings, "terminal", ["localShell"], configPath);
  assertNestedFields(settings, "plugins", ["enabled", "uiEnabled"], configPath);
  assertPluginAppsEnabled(recordValue(settings.plugins)?.uiEnabled, configPath);
  assertNestedFields(settings, "daemon", ["autoStart"], configPath);
  assertNestedFields(settings, "autoReview", ["mode"], configPath);
  const autoReview = recordValue(settings.autoReview);
  if (
    autoReview &&
    autoReview.mode !== undefined &&
    autoReview.mode !== "off" &&
    autoReview.mode !== "risk_based"
  ) {
    throw new SettingsFileError("settings.autoReview.mode", configPath);
  }
  assertNestedFields(settings, "childBudget", [
    "maxDepth",
    "maxActiveChildren",
    "maxTotalChildren",
  ], configPath);
  const mcpServers = recordValue(settings.mcpServers);
  if (mcpServers) {
    for (const [name, rawServer] of Object.entries(mcpServers)) {
      const server = recordValue(rawServer);
      if (!server) continue;
      assertKnownFields(
        server,
        new Set(["type", "command", "args", "env", "cwd", "url", "headers", "oauth", "enabled"]),
        `settings.mcpServers.${name}`,
        configPath,
      );
      if (server.enabled !== undefined && typeof server.enabled !== "boolean") {
        throw new SettingsFileError(`settings.mcpServers.${name}.enabled`, configPath);
      }
      assertNestedFields(
        server,
        "oauth",
        ["scopes", "clientId", "callbackPort", "resourceUrl", "callbackUrl"],
        configPath,
        `settings.mcpServers.${name}`,
      );
      const oauth = recordValue(server.oauth);
      if (oauth) {
        for (const field of ["resourceUrl", "callbackUrl"] as const) {
          if (oauth[field] !== undefined && typeof oauth[field] !== "string") {
            throw new SettingsFileError(`settings.mcpServers.${name}.oauth.${field}`, configPath);
          }
        }
      }
    }
  }
}


function assertAgentEnvironmentKind(kind: unknown, source: string): asserts kind is "native" | "wsl" | undefined {
  if (kind !== undefined && kind !== "native" && kind !== "wsl") {
    throw new SettingsFileError("settings.agentEnvironment.kind", source);
  }
}

function assertAgentEnvironment(value: unknown, source: string): void {
  if (value === undefined) return;
  const environment = recordValue(value);
  if (!environment) throw new SettingsFileError("settings.agentEnvironment", source);
  if (environment.kind === undefined) throw new SettingsFileError("settings.agentEnvironment.kind", source);
  assertAgentEnvironmentKind(environment.kind, source);
  parseAgentEnvironmentSettings(environment);
}

function assertPluginAppsEnabled(value: unknown, configPath: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new SettingsFileError("settings.plugins.uiEnabled", configPath);
  }
}

function assertNestedFields(
  owner: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
  configPath: string,
  prefix = "settings",
): void {
  const value = owner[field];
  if (value === undefined) return;
  const record = recordValue(value);
  if (!record) return;
  assertKnownFields(record, new Set(allowed), `${prefix}.${field}`, configPath);
}

function assertKnownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  configPath: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new SettingsFileError(`${prefix}.${key}`, configPath);
    }
  }
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
