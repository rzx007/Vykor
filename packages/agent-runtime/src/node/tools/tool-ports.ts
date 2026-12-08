import { ChannelConfigStore } from "@vykor/auth";
import { getSkillsDir, loadSettings, updateSettings } from "@vykor/host-config";
import type { RunMcpServerBinding } from "../runtime/node-runtime-resources.js";
import type { NodeMcpAuthHost } from "../mcp/mcp-auth.js";
import {
  SkillRegistry,
  createSkillRegistrySnapshot,
  findProjectSkillDirs,
  standardUserSkillDirs,
} from "@vykor/skills";
import {
  createCapturedSkillCatalog,
  type ConfigToolPort,
  type FeishuChannelPort,
  type McpToolPort,
  type SkillCatalogPort,
} from "@vykor/tools";

export function createNodeSkillCatalog(
  shared?: SkillRegistry,
  discovery: { userDirs?: readonly string[]; userDir?: string; projectSkillRoot?: string } = {},
): SkillCatalogPort {
  return {
    async resolve(context) {
      const registry = shared;
      const snapshot = await createSkillRegistrySnapshot({
        baseline:
          registry
            ?.getAll()
            .filter((skill) => skill.source === "plugin" || !skill.path) ?? [],
        userDirs: [...(discovery.userDirs ?? standardUserSkillDirs())],
        userDir: discovery.userDir ?? getSkillsDir(),
        projectDirs: await findProjectSkillDirs(
          context.environment?.workspace?.hostRoot ?? context.cwd,
          discovery.projectSkillRoot,
        ),
      });
      return snapshot;
    },
  };
}

export function createNodeConfigPort(): ConfigToolPort {
  return {
    read: () => loadSettings(),
    set: (key, value) =>
      updateSettings((current) => ({ ...current, [key]: value })).then(
        () => undefined,
      ),
  };
}

export function createNodeMcpPort({
  servers = [],
  auth,
  authServers,
}: {
  servers?: Iterable<RunMcpServerBinding>;
  auth?: NodeMcpAuthHost;
  authServers?: Iterable<RunMcpServerBinding>;
} = {}): McpToolPort {
  const selected = [...servers];
  const resources = new Map(selected.flatMap(server =>
    server.resources ? [[server.serverName, server.resources] as const] : [],
  ));
  const authConfigs = new Map([...(authServers ?? selected)].map(server => [server.serverName, server.definition]));
  return {
    listResources() {
      if (resources.size > 0) return [...resources.values()].flatMap(access => access.list());
    },
    async readResource(serverName, uri, context) {
      const access = resources.get(serverName);
      if (!access) throw new Error("MCP server not available in this Run");
      return access.read(uri, context.abortSignal);
    },
    async configureAuth(input) {
      const config = authConfigs.get(input.serverName);
      if (!auth || !config)
        throw new Error(
          "MCP auth is not available in this Run. No auth was saved and no MCP server was reconnected.",
        );
      return auth.configure(input, config);
    },
  };
}

export function createNodeFeishuChannelPort(): FeishuChannelPort {
  return new ChannelConfigStore();
}

/** Validate captured ownership and the exact Skill path before exposing its content. */
export function createRunSkillCatalog(
  view: import("../runtime/node-runtime-resources.js").RunCapabilityView,
): SkillCatalogPort {
  const owners =
    view.pluginIds ?? new Set(view.pluginId ? [view.pluginId] : []);
  const definitions = [...view.skills.values()]
    .filter((binding) => {
      if (binding.definition.path !== binding.path) return false;
      if (binding.ownerPluginId !== undefined)
        return (
          owners.has(binding.ownerPluginId) &&
          binding.definition.source === "plugin"
        );
      return binding.definition.source !== "plugin";
    })
    .map((binding) => ({
      ...binding.definition,
      ownerPluginId: binding.ownerPluginId,
    }));
  return createCapturedSkillCatalog(definitions);
}
