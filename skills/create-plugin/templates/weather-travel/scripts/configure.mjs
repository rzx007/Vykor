import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { definitions } from "../src/tools.mjs";
import { resourceUri } from "../src/identity.mjs";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const json = value => JSON.stringify(value, null, 2) + "\n";
const network = ["api.open-meteo.com", "geocoding-api.open-meteo.com"];
export async function configure(root = defaultRoot) {
  const config = JSON.parse(await readFile(resolve(root, "plugin.config.json"), "utf8"));
  const manifestPath = resolve(root, ".vykor-plugin/plugin.json");
  const previousManifest = await readFile(manifestPath, "utf8").then(JSON.parse, error => {
    if (error.code === "ENOENT") return { schemaVersion: 3 };
    throw error;
  });
  if (previousManifest.schemaVersion !== 3) throw new Error("Expected schemaVersion 3");
  const name = key => `${config.toolPrefix}${key}`;
  const serverName = "p" + createHash("sha256").update(config.id).digest("hex").slice(0, 8);
  if (definitions.some(tool => (config.backend === "mcp" ? `mcp__${serverName}__` : "").length + name(tool.key).length > 64)) throw new Error("Tool name exceeds provider limit");
  const writeTools = new Set(["SavePlanDraft", "SetFavorite"]);
  const { tools, mcpServers, ...components } = previousManifest.components ?? {};
  components.skills ??= ["./skills/weather/SKILL.md"];
  const manifest = {
    ...previousManifest,
    id: config.id, name: config.displayName, version: config.version,
    license: previousManifest.license ?? "MIT", icon: "./icon.png",
    description: previousManifest.description ?? "查询真实天气、比较城市、协作编辑出行备忘并确认导出。",
    introduction: previousManifest.introduction ?? "## 天气与出行\n\n搜索目的地，查看当前、七日与逐小时天气，并比较城市。出行备忘按版本自动保存；切换面板保留草稿，冲突时对照最新内容合并。\n\n选中天气日期或出行条目引用到聊天，助手读取最新版本后继续修改。导出到工作区需要单独确认。天气来自 Open-Meteo，免费端点仅供非商业评估；页面显示来源、时区及获取时间。",
    prompts: previousManifest.prompts ?? [
      { title: "看看目的地天气", prompt: `请用${config.displayName}查询杭州和苏州未来七天的天气，比较降雨情况并打开天气页面，说明天气来源和当地时间。` },
      { title: "整理出行备忘", prompt: `请先读取${config.displayName}当前出行备忘的最新版本，再根据我引用的条目整理安排，保留其他条目和原有 ID；不要直接导出文件。` },
    ],
    permissions: { ...previousManifest.permissions, pluginData: ["write"], network, filesystem: ["workspace:write"] },
    components,
  };
  delete manifest.runtime;
  const { entry, ...existing } = previousManifest.views?.[config.name] ?? {};
  const page = { slot: "tools.panel", title: config.displayName, ...existing };
  if (config.backend === "native") {
    manifest.runtime = { engine: "node", isolation: "process" };
    manifest.components.tools = [
      { entry: "./dist/native/network.mjs", runtime: "node", permissions: network.map(domain => `network:${domain}`) },
      { entry: "./dist/native/data.mjs", runtime: "node", permissions: [] },
      { entry: "./dist/native/export.mjs", runtime: "node", permissions: ["filesystem:workspace:write"] },
    ];
    page.entry = "./dist/ui/panel.html";
    page.mcpApp = {
      tools: definitions.map(tool => ({
        tool: name(tool.key),
        visibility: tool.visibility,
        ...(tool.visibility.includes("model") ? { showResult: true } : {}),
        ...(writeTools.has(tool.key) ? { authorization: "plugin-data-write" } : {}),
      })),
    };
  } else if (config.backend === "mcp") {
    manifest.components.mcpServers = ["./mcp.json"];
    page.mcpApp = {
      server: serverName,
      resourceUri,
      toolPolicies: [...writeTools].map(key => ({ tool: name(key), authorization: "plugin-data-write" })),
    };
    await writeFile(resolve(root, "mcp.json"), json({ servers: { [serverName]: {
      type: "stdio", command: "node", args: ["dist/server.mjs"], cwd: "${VYKOR_PLUGIN_ROOT}",
      env: { VYKOR_WEATHER_DATA_DIR: "${VYKOR_PLUGIN_DATA_DIR}", VYKOR_WEATHER_SESSION: "${VYKOR_SESSION_ID}", VYKOR_WEATHER_WORKSPACE: "${VYKOR_WORKSPACE_ROOT}" },
    } } }));
  } else throw new Error("Unsupported backend");
  await mkdir(resolve(root, ".vykor-plugin"), { recursive: true });
  manifest.views = { ...previousManifest.views, [config.name]: page };
  await writeFile(manifestPath, json(manifest));
  return manifest;
}
