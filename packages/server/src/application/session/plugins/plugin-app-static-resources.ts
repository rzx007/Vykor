import { selectPluginInstallationWinners, type PluginAppBackendPort } from "@vykor/agent-runtime";
import { discoverInstalledNativePlugins, loadNativeAppMetadata,
  readPluginAppResource, verifyInstalledPluginSnapshot } from "@vykor/plugins";
import { MCP_APP_HTML_MIME_TYPE as PLUGIN_APP_HTML_MIME_TYPE } from "@vykor/agent-contracts/tool-data";
import type { PluginAppRecord } from "@vykor/domain-contracts/plugin-apps";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import { PluginAppValidationError } from "@vykor/plugin-contracts/runtime-data";

/** Offline Native HTML is independently readable with render approval; this never constructs tool authority. */
export async function verifiedStaticAppResources(session: SessionRecord, app: PluginAppRecord) {
  if (app.backendKind !== "native-tools" || app.origin.kind !== "surface") return undefined;
  const { winners } = selectPluginInstallationWinners(await discoverInstalledNativePlugins({ cwd: session.cwd }));
  const record = winners.find(item => item.id === app.pluginId);
  if (!record || !record.enabled || !record.approvedPermissions.includes("ui:render")
    || record.currentVersion !== app.pluginVersion || !app.pluginDigest) return undefined;
  const verified = await verifyInstalledPluginSnapshot(record, app.pluginDigest);
  if (verified.status === "invalid") return undefined;
  const loaded = await loadNativeAppMetadata(verified.plugin);
  const metadata = loaded.value?.find(item => item.definitionDigest === app.definitionDigest);
  const backend = metadata?.definition.backends.find(item => item.id === app.backendId && item.kind === "native-tools");
  const { surfaceId } = app.origin;
  const surface = metadata?.definition.surfaces.find(item =>
    item.id === surfaceId && item.backend === app.backendId && item.resourceUri === app.resourceUri);
  if (loaded.status !== "loaded" || !metadata || !surface || backend?.kind !== "native-tools"
    || !backend.resources.some(resource => resource.uri === app.resourceUri)) return undefined;
  const resources = metadata.resources.filter(resource => backend.resources.some(mapping => mapping.uri === resource.definition.uri));
  return {
    surface,
    async readResource(uri: string, signal?: AbortSignal): ReturnType<PluginAppBackendPort["readResource"]> {
      signal?.throwIfAborted();
      const resource = resources.find(item => item.definition.uri === uri);
      if (!resource) throw new Error("plugin_app_resource_unavailable");
      const result = await readPluginAppResource(verified.plugin.root, resource);
      signal?.throwIfAborted(); return result;
    },
    async listResources(cursor?: string) {
      if (cursor) throw new PluginAppValidationError("plugin_app_invalid_cursor");
      return { resources: resources.map(resource => ({ uri: resource.definition.uri, name: resource.definition.uri, mimeType: PLUGIN_APP_HTML_MIME_TYPE })) };
    },
    async listResourceTemplates(cursor?: string) {
      if (cursor) throw new PluginAppValidationError("plugin_app_invalid_cursor");
      return { resourceTemplates: [] };
    },
  };
}
