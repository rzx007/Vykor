import { getSkillsDir, type Settings } from "@vykor/host-config";
import type { ToolDefinition } from "@vykor/agent-contracts";
import { PermissionChecker } from "@vykor/permissions";
import { fault } from "@vykor/plugins";
import { loadUserProfile } from "@vykor/prompts";
import { loadFacts } from "@vykor/personalization";
import { detectCredentialValue } from "@vykor/memory";
import { createSkillRegistrySnapshot } from "@vykor/skills";
import { McpClientManager } from "@vykor/mcp";
import { openMemoryManager } from "../default-services/memory/memory-service.js";
import { fingerprint, type AIPolicy } from "./policy.js";

export type ProjectLookup = (id: string) => { path: string } | undefined;

// Host grants can narrow the user's tool policy, never override a denial.
async function allowed(settings: Settings, name: string) {
  const { mode, allowedTools, deniedTools } = settings.permission;
  const checker = new PermissionChecker({ mode, allowedTools, deniedTools, autoApproveTools: [name] });
  return (await checker.checkTool(name, {})).action === "allow";
}

function serverConfig(settings: Settings, server: string) {
  const config = settings.mcpServers?.[server];
  if (!config || config.enabled === false || config.type === "stdio" || config.oauth ||
      server.includes("__") || !/^https?:\/\//i.test(config.url)) return;
  return config;
}

export function mcpEndpoints(settings: Settings) {
  return Object.fromEntries(Object.keys(settings.mcpServers ?? {}).flatMap(server => {
    const config = serverConfig(settings, server);
    return config ? [[server, fingerprint(config.url)]] : [];
  }));
}

async function readOnlyMethods(manager: McpClientManager, settings: Settings, server: string,
  endpoint: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  const config = serverConfig(settings, server);
  if (!config || fingerprint(config.url) !== endpoint) throw fault("forbidden");
  const discovery = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const connection = await manager.connect(server, config, { signal: discovery, protectCredentials: true });
  discovery.throwIfAborted();
  if (connection.status !== "connected" || connection.toolError) throw fault("unavailable");
  const methods = new Map<string, ToolDefinition>();
  const prefix = "mcp__" + server + "__";
  for (const tool of manager.getAsToolDefinitions()) {
    if (!tool.name.startsWith(prefix) || !tool.annotations?.readOnlyHint || tool.annotations.destructiveHint ||
        (tool.ui?.visibility && !tool.ui.visibility.includes("model")) || !(await allowed(settings, tool.name))) continue;
    methods.set(tool.name.slice(prefix.length), tool);
  }
  return methods;
}

export async function discoverMethods(settings: Settings, server: string, endpoint: string | undefined, signal: AbortSignal) {
  const manager = new McpClientManager();
  try {
    return [...(await readOnlyMethods(manager, settings, server, endpoint, signal)).keys()];
  } finally { await manager.disconnectAll(); }
}

export async function assistantChoices(settings: Settings) {
  const skills = await allowed(settings, "Skill")
    ? (await createSkillRegistrySnapshot({ userDir: getSkillsDir() })).getAll()
        .filter(skill => !skill.disableModelInvocation).map(skill => skill.name) : [];
  const tools: "CurrentTime"[] = await allowed(settings, "CurrentTime") ? ["CurrentTime"] : [];
  return { skills, tools };
}

export async function assistantResources(policy: AIPolicy, settings: Settings, project: ProjectLookup,
  query: string, signal: AbortSignal) {
  const notes: string[] = [];
  const tools: ToolDefinition[] = [];
  const include = (text: string) => {
    if (text && !detectCredentialValue(text)) notes.push(text);
  };
  if (policy.profile) include(await loadUserProfile(4000) ?? "");
  for (const source of policy.projects ?? []) {
    const selected = project(source.projectId);
    if (!selected) throw fault("forbidden");
    if (source.facts) {
      for (const fact of loadFacts(selected.path).facts)
        if (!fact.status) include(fact.label + " = " + fact.value);
    }
    if (source.memory && settings.memory?.enabled !== false) {
      const { manager } = await openMemoryManager(selected.path);
      for (const { entry } of await manager.search({ query, limit: 5 })) include(entry.content);
    }
  }
  if (policy.skills?.length) {
    if (!(await allowed(settings, "Skill"))) throw fault("forbidden");
    const registry = await createSkillRegistrySnapshot({ userDir: getSkillsDir() });
    for (const name of policy.skills) {
      const skill = registry.get(name);
      if (!skill || skill.disableModelInvocation) throw fault("forbidden");
      include(skill.content);
    }
  }
  if (policy.tools?.includes("CurrentTime") && (await allowed(settings, "CurrentTime"))) {
    tools.push({
      name: "CurrentTime", description: "Read the current UTC time.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({ content: [{ type: "text", text: new Date().toISOString() }] }),
    });
  }
  let manager: McpClientManager | undefined;
  const close = async () => { await manager?.disconnectAll(); };
  try {
    for (const item of policy.mcp ?? []) {
      manager ??= new McpClientManager();
      const available = await readOnlyMethods(manager, settings, item.server, policy.endpoints[item.server], signal);
      for (const method of item.methods) {
        const tool = available.get(method);
        if (!tool) throw fault("forbidden");
        tools.push(tool);
      }
    }
    signal.throwIfAborted();
    return { system: notes.join("\n\n").slice(0, 16000), tools, close };
  } catch (error) {
    await close();
    throw error;
  }
}
