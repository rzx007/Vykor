import { createHash } from "node:crypto";
import { PLUGIN_APP_MANIFEST_LIMITS } from "@vykor/plugin-contracts/limits";
import type { PluginAppBackendDefinition, PluginAppManifest, PluginAppNativeToolDefinition, PluginAppToolPolicyDefinition } from "@vykor/plugin-contracts/manifest";
import { stringifyCanonicalJson } from "@vykor/json-data/json";
import type { PluginComponentResult, ValidatedNativePlugin } from "../shared/types.js";
import type { PluginAppResourceMetadata } from "./app-resources.js";
import { loadDesktopContributions } from "./desktop.js";
import { loadNativeMcpServers } from "./mcp.js";

/** Definitions/files only. Actual tool ownership is checked against registration by agent-runtime. */
export interface NativeAppMetadata {
  readonly definition: PluginAppManifest;
  readonly declaredManifest: string;
  readonly definitionDigest: string;
  readonly resources: readonly PluginAppResourceMetadata[];
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function validatePolicies(policies: readonly PluginAppToolPolicyDefinition[], writeDeclared: boolean) {
  const names = new Set<string>();
  for (const { tool, authorization } of policies) {
    if (names.has(tool) || (authorization && !writeDeclared)) throw new Error("invalid tool policy");
    names.add(tool);
  }
}

export async function loadNativeAppMetadata(plugin: ValidatedNativePlugin): Promise<PluginComponentResult<NativeAppMetadata[]>> {
  const declaredManifest = plugin.manifest.views && ".vykor-plugin/plugin.json";
  if (!declaredManifest) return { status: "loaded", value: [], diagnostics: [] };
  const desktop = plugin.desktop ?? await loadDesktopContributions(plugin);
  const writeDeclared = plugin.manifest.permissions?.pluginData?.includes("write") === true;
  try {
    if (desktop.diagnostics.some(issue => issue.code === "plugin_app_invalid_definition") ||
        desktop.appPages.length > PLUGIN_APP_MANIFEST_LIMITS.surfaceCount) throw new Error("invalid app page");
    const mcp = desktop.appPages.some(page => "server" in page.mcpApp) ? await loadNativeMcpServers(plugin) : undefined;
    const mcpPages = new Set<string>();
    const nativeTools = new Map<string, PluginAppNativeToolDefinition>();
    const value: NativeAppMetadata[] = [];
    for (const page of desktop.appPages) {
      const { id, title, placement, mcpApp, resource } = page;
      let backend: PluginAppBackendDefinition;
      let resourceUri: string;
      if ("server" in mcpApp) {
        const { server, toolPolicies = [] } = mcpApp;
        resourceUri = mcpApp.resourceUri;
        const key = JSON.stringify([server, resourceUri]);
        if (mcp?.status !== "loaded" || !Object.hasOwn(mcp.value ?? {}, server) || mcpPages.has(key)) {
          throw new Error("invalid app server or duplicate page resource");
        }
        mcpPages.add(key);
        validatePolicies(toolPolicies, writeDeclared);
        backend = { id, kind: "mcp-server", server, ...(toolPolicies.length ? { toolPolicies } : {}) };
      } else {
        if (!resource || (mcpApp.tools.length && !plugin.manifest.components.tools?.length)) throw new Error("native app unavailable");
        resourceUri = resource.definition.uri;
        const names = new Set<string>();
        const tools: PluginAppNativeToolDefinition[] = [];
        const toolPolicies: PluginAppToolPolicyDefinition[] = [];
        for (const { tool, visibility, showResult, authorization, maxArgumentsBytes } of mcpApp.tools) {
          const prior = nativeTools.get(tool);
          if (names.has(tool) || (prior && (prior.visibility.length !== visibility.length ||
              !visibility.every(source => prior.visibility.includes(source)) || (prior.ui && showResult)))) {
            throw new Error("conflicting app tool mapping");
          }
          names.add(tool);
          const declaration = { tool, visibility, ...(showResult ? { ui: { resourceUri } } : {}) };
          if (!prior?.ui) nativeTools.set(tool, declaration);
          tools.push(declaration);
          if (authorization || maxArgumentsBytes !== undefined) toolPolicies.push({ tool,
            ...(authorization ? { authorization } : {}),
            ...(maxArgumentsBytes !== undefined ? { maxArgumentsBytes } : {}),
          });
        }
        validatePolicies(toolPolicies, writeDeclared);
        backend = { id, kind: "native-tools", resources: [resource.definition], tools, ...(toolPolicies.length ? { toolPolicies } : {}) };
      }
      const definition: PluginAppManifest = {
        schemaVersion: 1,
        backends: [backend],
        surfaces: [{ id, title, placement, backend: id, resourceUri, availability: "session" }],
      };
      const digest = createHash("sha256").update(stringifyCanonicalJson(definition)).update("\0");
      if (resource) digest.update(resource.definition.uri).update("\0").update(resource.sha256).update("\0");
      value.push(freeze({ definition, declaredManifest, definitionDigest: digest.digest("hex"), resources: resource ? [resource] : [] }));
    }
    return { status: "loaded", value, diagnostics: [] };
  } catch {
    return { status: "invalid", diagnostics: [{ severity: "error", phase: "load", component: "desktop", pluginId: plugin.manifest.id,
      code: "plugin_app_invalid_definition", message: "MCP App 页面、资源或工具映射无效，请检查桌面插槽声明。", path: declaredManifest }] };
  }
}
