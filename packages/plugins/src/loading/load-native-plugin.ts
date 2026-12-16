import { loadNativeAppMetadata } from "../components/apps.js";
import { loadDesktopContributions } from "../components/desktop.js";
import { loadNativeAgents } from "../components/agents.js";
import { loadNativeHooks } from "../components/hooks.js";
import { loadNativeMcpServers } from "../components/mcp.js";
import { loadNativeSkills } from "../components/skills.js";
import { loadNativeToolMetadata } from "../components/tools.js";
import type {
  LoadedNativePlugin,
  NativePluginComponentKind,
  PluginComponentResult,
  ValidatedNativePlugin,
} from "../shared/types.js";

const deferredKinds: NativePluginComponentKind[] = [
  "lspServers",
  "workflows",
  "channels",
  "providers",
  "outputStyles",
  "themes",
  "monitors",
  "binaries",
];

function unsupported(
  plugin: ValidatedNativePlugin,
  kind: NativePluginComponentKind,
): PluginComponentResult<never> {
  return {
    status: "unsupported",
    diagnostics: [
      {
        severity: "warning",
        phase: "load",
        code: `native_${kind}_not_supported`,
        message: `Native component ${kind} is recognized but not supported in v1 activation yet`,
        pluginId: plugin.manifest.id,
        component: kind,
      },
    ],
  };
}

export function isDesktopOnlyPlugin(plugin: LoadedNativePlugin): boolean {
  return plugin.components.desktop?.status === "loaded" &&
    !plugin.components.apps && Object.keys(plugin.manifest.components).length === 1;
}

export async function loadNativePlugin(
  plugin: ValidatedNativePlugin,
): Promise<LoadedNativePlugin> {
  const components: LoadedNativePlugin["components"] = {};
  if (plugin.manifest.components.skills)
    components.skills = await loadNativeSkills(plugin);
  if (plugin.manifest.components.agents)
    components.agents = await loadNativeAgents(plugin);
  if (plugin.manifest.components.hooks)
    components.hooks = await loadNativeHooks(plugin);
  if (plugin.manifest.components.mcpServers)
    components.mcpServers = await loadNativeMcpServers(plugin);
  if (plugin.manifest.components.tools) {
    components.tools = await loadNativeToolMetadata(plugin);
  }
  if (plugin.manifest.components.desktop) {
    const value = plugin.desktop ?? (await loadDesktopContributions(plugin));
    if (value.appPages.length || value.diagnostics.some(issue => issue.code === "plugin_app_invalid_definition")) {
      components.apps = await loadNativeAppMetadata({ ...plugin, desktop: value });
    }
    components.desktop = {
      status: "loaded",
      value,
      diagnostics: value.diagnostics.map((issue) => ({
        ...issue,
        component: issue.placement ?? "desktop",
        severity: "warning",
        phase: "load",
      })),
    };
  }
  for (const kind of deferredKinds) {
    if (plugin.manifest.components[kind]) {
      components.unsupported ??= {};
      components.unsupported[kind] = unsupported(plugin, kind);
    }
  }
  const results = [
    components.skills,
    components.agents,
    components.hooks,
    components.mcpServers,
    components.tools,
    components.apps,
    components.desktop,
    ...Object.values(components.unsupported ?? {}),
  ].filter((value) => value !== undefined);
  const diagnostics = results.flatMap((result) => result.diagnostics);
  return {
    manifest: plugin.manifest,
    root: plugin.root,
    status: results.some(
      (result) => result.status !== "loaded" || result.diagnostics.length > 0,
    )
      ? "degraded"
      : "loaded",
    components,
    diagnostics,
  };
}
