import type { MutableToolRegistry, ToolDefinition } from "@vykor/agent-contracts";
import type { CapturedMcpAppResources } from "@vykor/mcp";
import { loadNativeAppMetadata } from "@vykor/plugins";
import { join } from "node:path";
import type { NativeToolHost } from "../plugins/native-tools/tool-host.js";
import type { VykorExtensionDiscovery } from "../plugins/plugin-discovery.js";
import type { PluginSelectionCatalog } from "../plugins/plugin-selection.js";
import { captureMcpPluginAppBackend } from "./mcp-plugin-app-backend.js";
import {
  captureNativePluginAppBackend,
  createNativePluginAppResourceSnapshot,
  type NativePluginAppResourceSnapshot,
} from "./native-plugin-app-backend.js";
import type { PluginAppBackendCatalogue } from "./plugin-app-backends.js";

interface PluginAppBackendCatalogueOptions {
  uiEnabled(): boolean;
  getDiscovery(): Pick<VykorExtensionDiscovery, "plugins" | "pluginCapabilityInventory">;
  pluginSelection: Pick<PluginSelectionCatalog, "validate">;
  retiringPlugins: ReadonlySet<string>;
  getTrustedTools(): MutableToolRegistry;
  getNativeHost(pluginId: string): NativeToolHost | undefined;
  getPluginMcpBackend(pluginId: string, serverName: string): {
    serverId: string;
    starting?: Promise<void>;
    installed?: {
      resources: CapturedMcpAppResources;
      tools: readonly ToolDefinition[];
    };
  } | undefined;
}

export function createPluginAppBackendCatalogue(options: PluginAppBackendCatalogueOptions) {
  const staticAppSnapshots = new Map<string, Map<string, NativePluginAppResourceSnapshot>>();
  let active = true;

  const revokeStaticResources = (pluginId: string): void => {
    for (const snapshot of staticAppSnapshots.get(pluginId)?.values() ?? []) snapshot.revoke();
    staticAppSnapshots.delete(pluginId);
  };

  const catalogue: PluginAppBackendCatalogue = Object.freeze({
    list() {
      if (!options.uiEnabled()) return Object.freeze([]);
      const { plugins, pluginCapabilityInventory } = options.getDiscovery();
      return Object.freeze(plugins.flatMap((plugin) => {
        if (options.retiringPlugins.has(plugin.manifest.id)) return [];
        const pluginDigest = pluginCapabilityInventory.plugins.get(plugin.manifest.id)?.behaviorDigest;
        if (!pluginDigest || plugin.components.apps?.status !== "loaded") return [];
        return (plugin.components.apps.value ?? []).flatMap((metadata) =>
          metadata.definition.backends.map((backend) => Object.freeze({
            pluginId: plugin.manifest.id,
            pluginVersion: plugin.manifest.version,
            pluginDigest,
            definitionDigest: metadata.definitionDigest,
            backend,
            surfaces: Object.freeze(
              metadata.definition.surfaces.filter((surface) => surface.backend === backend.id),
            ),
          })),
        );
      }));
    },

    async capture(pluginId: string, backendId: string) {
      if (!active || options.retiringPlugins.has(pluginId) || !options.uiEnabled())
        return undefined;
      const { plugins, pluginCapabilityInventory } = options.getDiscovery();
      const plugin = plugins.find((item) => item.manifest.id === pluginId);
      if (!plugin || plugin.components.apps?.status !== "loaded") return undefined;
      const isInstallationCurrent = () => active && !options.retiringPlugins.has(pluginId) && options.getDiscovery().plugins.includes(plugin);
      const metadata = plugin.components.apps.value?.find((app) =>
        app.definition.backends.some((backend) => backend.id === backendId),
      );
      const definition = metadata?.definition.backends.find((backend) => backend.id === backendId);
      const pluginDigest = pluginCapabilityInventory.plugins.get(pluginId)?.behaviorDigest;
      if (!metadata || !definition || !pluginDigest) return undefined;

      if (definition.kind === "mcp-server") {
        const server = options.getPluginMcpBackend(pluginId, definition.server);
        if (server) await server.starting;
      }

      // Re-verify this installed plugin and definition without selecting it for a model Run.
      try {
        await options.pluginSelection.validate({
          pluginId,
          displayName: plugin.manifest.displayName ?? plugin.manifest.name,
          description: plugin.manifest.description ?? "",
          version: plugin.manifest.version,
          behaviorDigest: pluginDigest,
        });
        const checked = await loadNativeAppMetadata({
          root: plugin.root,
          manifest: plugin.manifest,
          manifestPath: join(plugin.root, ".vykor-plugin", "plugin.json"),
        });
        if (
          checked.status !== "loaded" ||
          !checked.value?.some((app) =>
            app.declaredManifest === metadata.declaredManifest &&
            app.definitionDigest === metadata.definitionDigest,
          )
        ) throw new Error("plugin_app_definition_changed");
      } catch (error) {
        if (isInstallationCurrent()) {
          const snapshots = staticAppSnapshots.get(pluginId);
          snapshots?.get(backendId)?.revoke();
          snapshots?.delete(backendId);
        }
        throw error;
      }

      if (!isInstallationCurrent()) return undefined;
      const common = {
        pluginId,
        pluginVersion: plugin.manifest.version,
        pluginDigest,
        metadata,
        definition,
        pluginDataWriteApproved: plugin.manifest.permissions?.pluginData?.includes("write") === true,
        isInstallationCurrent,
        toolRegistry: options.getTrustedTools(),
      };
      if (definition.kind === "native-tools") {
        if (definition.tools.length === 0) {
          let snapshots = staticAppSnapshots.get(pluginId);
          if (!snapshots) staticAppSnapshots.set(pluginId, snapshots = new Map());
          let resourceSnapshot = snapshots.get(backendId);
          if (!resourceSnapshot) {
            resourceSnapshot = createNativePluginAppResourceSnapshot();
            snapshots.set(backendId, resourceSnapshot);
          }
          return captureNativePluginAppBackend({ ...common, root: plugin.root, resourceSnapshot });
        }
        const host = options.getNativeHost(pluginId);
        if (!host || host.state !== "active") return undefined;
        return captureNativePluginAppBackend({ ...common, root: plugin.root, host });
      }

      const server = options.getPluginMcpBackend(pluginId, definition.server);
      if (!server?.installed?.resources.isCurrent()) return undefined;
      return captureMcpPluginAppBackend({
        ...common,
        serverId: server.serverId,
        resources: server.installed.resources,
        installedTools: server.installed.tools,
      });
    },
  });

  return {
    catalogue,
    revokeStaticResources,
    close() {
      active = false;
      for (const pluginId of staticAppSnapshots.keys()) revokeStaticResources(pluginId);
    },
  };
}
