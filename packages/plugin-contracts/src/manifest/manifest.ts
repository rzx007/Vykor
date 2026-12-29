export type { BackgroundService, PluginEntry, ServiceDeclaration, ServiceDependency, ServiceField, ServiceMethod } from "./services.js";
export { BUILTIN_PLUGIN_IDS, PLATFORM_SERVICE_CONTRACTS, platformAIService, type PlatformServiceContract } from "./platform-services.js";

/** Plugin packaging declarations. Runtime identities and execution authority are host-owned. */
/** Page-local packaging declaration. Runtime identities and execution authority are host-owned. */
export type PluginAppPlacement = "conversation.view" | "tools.panel";

export interface PluginAppNativeToolDeclaration extends PluginAppToolPolicyDefinition {
  visibility: Array<"model" | "app">;
  showResult?: boolean;
}

export interface PluginAppNativeDeclaration {
  tools: PluginAppNativeToolDeclaration[];
}

export interface PluginAppMcpDeclaration {
  server: string;
  resourceUri: string;
  toolPolicies?: PluginAppToolPolicyDefinition[];
}

export interface PluginAppResourceDefinition {
  uri: string;
  entry: string;
}

export interface PluginAppNativeToolDefinition {
  tool: string;
  visibility: Array<"model" | "app">;
  ui?: { resourceUri: string };
}

/** Exact installed declaration. It never grants authority on its own. */
export interface PluginAppToolPolicyDefinition {
  tool: string;
  authorization?: "plugin-data-write";
  maxArgumentsBytes?: number;
}

export interface PluginAppNativeBackendDefinition {
  id: string;
  kind: "native-tools";
  resources: PluginAppResourceDefinition[];
  tools: PluginAppNativeToolDefinition[];
  toolPolicies?: PluginAppToolPolicyDefinition[];
}

export interface PluginAppMcpBackendDefinition {
  id: string;
  kind: "mcp-server";
  server: string;
  toolPolicies?: PluginAppToolPolicyDefinition[];
}

export type PluginAppBackendDefinition = PluginAppNativeBackendDefinition | PluginAppMcpBackendDefinition;

export interface PluginAppSurfaceDefinition {
  id: string;
  title: string;
  backend: string;
  resourceUri: string;
  availability: "session";
  placement?: PluginAppPlacement;
}

/** Normalized by the host from desktop slots. */
export interface PluginAppManifest {
  schemaVersion: 1;
  backends: PluginAppBackendDefinition[];
  surfaces: PluginAppSurfaceDefinition[];
}


export type PluginAppBackendKind = "native-tools" | "mcp-server";
